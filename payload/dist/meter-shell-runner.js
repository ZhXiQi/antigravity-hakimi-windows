'use strict';

/**
 * Local Windows Shell code-block runner for 哈基米 (Windows) main process.
 *
 * Responsibilities:
 * - Resolves the active conversation's workspace directory (`cwd`) from
 *   `GetAllCascadeTrajectories` (handling Windows `file:///C:/...` URIs and `~/...`).
 * - Executes user-clicked shell/PowerShell/cmd code blocks inline with streaming
 *   stdout/stderr, process-tree termination (`taskkill /T /F`), and output cap.
 * - Routes commands that restart the running Hakimi host (or explicit external
 *   terminal requests) to a detached Windows Terminal (`wt.exe`) or PowerShell
 *   window so restarting the host never kills the script mid-flight.
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { fileURLToPath } = require('url');
const { spawn, spawnSync } = require('child_process');

const MAX_COMMAND_BYTES = 64 * 1024;
const MAX_OUTPUT_BYTES = 256 * 1024;
const MAX_CONCURRENT_PER_WINDOW = 8;
const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
const CWD_CACHE_TTL_MS = 15 * 1000;
const FLUSH_INTERVAL_MS = 40;
const UUID_RE = /^[a-f\d-]{36}$/i;

const ANSI_ESCAPE_RE = /\x1B(?:\][^\x07\x1B]*(?:\x07|\x1B\\)|\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])/g;

const STRIPPED_ELECTRON_ENV_KEYS = [
  'ELECTRON_RUN_AS_NODE',
  'ELECTRON_NO_ASAR',
  'ELECTRON_OZONE_PLATFORM_HINT',
  'NODE_OPTIONS',
  'DEV_URL',
];

const cwdCache = new Map();
const activeRuns = new Map();

function stripAnsi(text) {
  return String(text || '').replace(ANSI_ESCAPE_RE, '');
}

function shellQuotePosix(str) {
  return `'${String(str).replace(/'/g, `'\\''`)}'`;
}

function shellQuotePowerShell(str) {
  return `'${String(str).replace(/'/g, "''")}'`;
}

function uriOrPathToDirectory(raw, options = {}) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const homeDir = options.homeDir || os.homedir();
  const fsImpl = options.fs || fs;

  let candidate = trimmed;
  if (/^file:\/\//i.test(candidate)) {
    try {
      candidate = fileURLToPath(candidate);
    } catch {
      try {
        const u = new URL(candidate);
        candidate = decodeURIComponent(u.pathname || '');
        if (/^\/[a-zA-Z]:\//.test(candidate)) candidate = candidate.slice(1);
      } catch {
        return null;
      }
    }
  } else if (candidate === '~' || candidate.startsWith('~/') || candidate.startsWith('~\\')) {
    candidate = path.join(homeDir, candidate.slice(1));
  }

  if (!path.isAbsolute(candidate)) return null;
  const resolved = path.resolve(candidate);
  try {
    const stat = fsImpl.statSync(resolved);
    if (stat.isDirectory()) return resolved;
    const parent = path.dirname(resolved);
    if (fsImpl.statSync(parent).isDirectory()) return parent;
  } catch {
    return null;
  }
  return null;
}

function extractWorkspaceCandidatesFromSummary(summary) {
  if (!summary || typeof summary !== 'object') return [];
  const out = [];
  const push = (val) => {
    if (typeof val === 'string' && val.trim()) out.push(val.trim());
  };
  const collectWorkspaceList = (list) => {
    if (!Array.isArray(list)) return;
    for (const ws of list) {
      if (!ws || typeof ws !== 'object') continue;
      push(ws.workspaceFolderAbsoluteUri);
      push(ws.workspace_folder_absolute_uri);
      push(ws.gitRootAbsoluteUri);
      push(ws.git_root_absolute_uri);
      push(ws.uri);
      push(ws.path);
    }
  };

  collectWorkspaceList(summary.workspaces);
  collectWorkspaceList(summary.trajectoryMetadata?.workspaces);
  collectWorkspaceList(summary.trajectory_metadata?.workspaces);

  const uriLists = [
    summary.workspaceUris,
    summary.workspace_uris,
    summary.trajectoryMetadata?.workspaceUris,
    summary.trajectoryMetadata?.workspace_uris,
    summary.trajectory_metadata?.workspaceUris,
    summary.trajectory_metadata?.workspace_uris,
    summary.metadata?.workspaceUris,
  ];
  for (const list of uriLists) {
    if (Array.isArray(list)) {
      for (const item of list) push(item);
    }
  }
  return out;
}

async function resolveConversationCwd(options = {}) {
  const homeDir = options.homeDir || os.homedir();
  const fsImpl = options.fs || fs;
  const cascadeId = typeof options.cascadeId === 'string' ? options.cascadeId.trim() : '';
  const workspaceUriHint = typeof options.workspaceUriHint === 'string' ? options.workspaceUriHint.trim() : '';
  const explicitCwd = typeof options.cwd === 'string' ? options.cwd.trim() : '';

  if (explicitCwd) {
    const dir = uriOrPathToDirectory(explicitCwd, { homeDir, fs: fsImpl });
    if (dir) return { ok: true, cwd: dir, cwdSource: 'explicit' };
  }

  const now = Date.now();
  if (cascadeId && UUID_RE.test(cascadeId) && options.bypassCache !== true) {
    const cached = cwdCache.get(cascadeId);
    if (cached && now - cached.ts < CWD_CACHE_TTL_MS) {
      const stillValid = uriOrPathToDirectory(cached.cwd, { homeDir, fs: fsImpl });
      if (stillValid) {
        return { ok: true, cwd: stillValid, cwdSource: cached.cwdSource };
      }
      cwdCache.delete(cascadeId);
    }
  }

  if (cascadeId && UUID_RE.test(cascadeId) && typeof options.callRpc === 'function') {
    try {
      const allTraj = await options.callRpc('GetAllCascadeTrajectories', {});
      const summaries = allTraj?.trajectorySummaries || {};
      const summary = summaries[cascadeId];
      const candidates = extractWorkspaceCandidatesFromSummary(summary);
      for (const raw of candidates) {
        const dir = uriOrPathToDirectory(raw, { homeDir, fs: fsImpl });
        if (dir) {
          cwdCache.set(cascadeId, { cwd: dir, cwdSource: 'workspace', ts: now });
          return { ok: true, cwd: dir, cwdSource: 'workspace' };
        }
      }
    } catch {}
  }

  if (workspaceUriHint) {
    const dir = uriOrPathToDirectory(workspaceUriHint, { homeDir, fs: fsImpl });
    if (dir) {
      if (cascadeId && UUID_RE.test(cascadeId)) {
        cwdCache.set(cascadeId, { cwd: dir, cwdSource: 'hint', ts: now });
      }
      return { ok: true, cwd: dir, cwdSource: 'hint' };
    }
  }

  const fallbackHome = uriOrPathToDirectory(homeDir, { homeDir, fs: fsImpl }) || process.cwd();
  return { ok: true, cwd: fallbackHome, cwdSource: 'home' };
}

/**
 * Detect commands that would stop or restart the running Hakimi host on Windows.
 */
function detectHostRestartCommand(command) {
  const text = String(command || '');
  if (!text.trim()) return { shouldUseTerminal: false, reason: '' };

  if (/\bbuild-hakimi\.ps1\b/i.test(text) && !/-(?:StageOnly|NoRestart|CliOnly)\b/i.test(text)) {
    return {
      shouldUseTerminal: true,
      reason: '检测到构建并重启 哈基米 的命令，已自动在独立终端中运行以避免中断当前会话。',
    };
  }
  if (/\bset-hakimi-icon\.ps1\b/i.test(text) && /-Restart\b/i.test(text)) {
    return {
      shouldUseTerminal: true,
      reason: '检测到替换图标并重启 哈基米 的命令，已自动在独立终端中运行。',
    };
  }
  if (/\b(?:taskkill|Stop-Process|kill)\b[\s\S]{0,80}(?:Antigravity|AntigravityHakimi|language_server)/i.test(text)) {
    return {
      shouldUseTerminal: true,
      reason: '检测到可能终止当前宿主或语言服务的命令，已自动在独立终端中运行。',
    };
  }
  return { shouldUseTerminal: false, reason: '' };
}

function findExecutableOnPath(exeNames, env = process.env) {
  const pathDirs = String(env.PATH || env.Path || '').split(path.delimiter).filter(Boolean);
  for (const name of exeNames) {
    if (path.isAbsolute(name) && fs.existsSync(name)) return name;
    for (const dir of pathDirs) {
      const full = path.join(dir, name);
      try {
        if (fs.existsSync(full) && fs.statSync(full).isFile()) return full;
      } catch {}
    }
  }
  return null;
}

function resolveLoginShell(options = {}) {
  const env = options.env || process.env;
  const lang = String(options.language || '').trim().toLowerCase();

  if (lang === 'cmd' || lang === 'bat' || lang === 'batch') {
    return {
      shellPath: env.ComSpec || 'cmd.exe',
      kind: 'cmd',
      buildArgs: (cmd) => ['/d', '/s', '/c', cmd],
    };
  }

  if (lang === 'bash' || lang === 'sh' || lang === 'zsh') {
    const gitBash = findExecutableOnPath(
      [
        'C:\\Program Files\\Git\\bin\\bash.exe',
        'C:\\Program Files (x86)\\Git\\bin\\bash.exe',
        'bash.exe',
      ],
      env
    );
    if (gitBash) {
      return {
        shellPath: gitBash,
        kind: 'bash',
        buildArgs: (cmd) => ['-lc', cmd],
      };
    }
  }

  const pwsh = findExecutableOnPath(['pwsh.exe', 'powershell.exe'], env) || 'powershell.exe';
  return {
    shellPath: pwsh,
    kind: 'powershell',
    buildArgs: (cmd) => ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', cmd],
  };
}

function buildCleanChildEnv(baseEnv = process.env) {
  const env = { ...baseEnv };
  for (const key of STRIPPED_ELECTRON_ENV_KEYS) {
    delete env[key];
  }
  return env;
}

function launchInExternalTerminal(options = {}) {
  const command = String(options.command || '').trim();
  const cwd = options.cwd || os.homedir();
  const spawnImpl = options.spawn || spawn;
  const env = buildCleanChildEnv(options.env || process.env);
  if (!command) return { ok: false, error: '命令内容为空' };

  const tmpDir = path.join(os.tmpdir(), 'hakimi-win-runner');
  fs.mkdirSync(tmpDir, { recursive: true });
  const scriptPath = path.join(tmpDir, `run-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.ps1`);
  const scriptBody = [
    `$ErrorActionPreference = 'Continue'`,
    `Set-Location -LiteralPath ${shellQuotePowerShell(cwd)}`,
    `Write-Host "[Hakimi Runner] Directory: ${cwd.replace(/"/g, '`"')}" -ForegroundColor Cyan`,
    command,
    `Write-Host ""`,
    `Write-Host "[Hakimi Runner] Done. Press Enter to close..." -ForegroundColor Green`,
    `Read-Host | Out-Null`,
  ].join('\r\n');
  fs.writeFileSync(scriptPath, '\uFEFF' + scriptBody, 'utf8');

  const pwsh = findExecutableOnPath(['pwsh.exe', 'powershell.exe'], env) || 'powershell.exe';
  const wt = findExecutableOnPath(['wt.exe'], env);

  try {
    let child;
    if (wt) {
      child = spawnImpl(
        wt,
        ['new-tab', '-d', cwd, pwsh, '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath],
        { cwd, env, detached: true, stdio: 'ignore', windowsHide: false }
      );
    } else {
      child = spawnImpl(
        'cmd.exe',
        ['/c', 'start', '""', pwsh, '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath],
        { cwd, env, detached: true, stdio: 'ignore', windowsHide: true }
      );
    }
    child.unref?.();
    return {
      ok: true,
      mode: 'terminal',
      cwd,
      scriptPath,
      terminal: wt ? 'Windows Terminal' : 'PowerShell',
    };
  } catch (err) {
    return { ok: false, error: `启动独立终端失败: ${err.message}` };
  }
}

function killProcessTreeWindows(pid) {
  if (!pid || !Number.isInteger(pid)) return;
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        timeout: 5000,
      });
    } else {
      process.kill(pid, 'SIGKILL');
    }
  } catch {}
}

function startCodeBlockRun(options = {}) {
  const command = String(options.command || '');
  if (!command.trim()) {
    return { ok: false, error: '命令内容为空' };
  }
  if (Buffer.byteLength(command, 'utf8') > MAX_COMMAND_BYTES) {
    return { ok: false, error: `命令长度超出上限 (${MAX_COMMAND_BYTES} 字节)` };
  }

  const ownerKey = String(options.ownerKey || 'default');
  let ownerCount = 0;
  for (const entry of activeRuns.values()) {
    if (entry.ownerKey === ownerKey) ownerCount++;
  }
  if (ownerCount >= MAX_CONCURRENT_PER_WINDOW) {
    return { ok: false, error: `当前窗口同时运行的命令数量已达上限 (${MAX_CONCURRENT_PER_WINDOW})` };
  }

  const cwd = options.cwd || os.homedir();
  const requestedMode = options.mode === 'terminal' ? 'terminal' : 'auto';
  const hostRestart = detectHostRestartCommand(command);
  if (requestedMode === 'terminal' || hostRestart.shouldUseTerminal) {
    const ext = launchInExternalTerminal({
      command,
      cwd,
      env: options.env,
      spawn: options.spawn,
    });
    if (!ext.ok) return ext;
    return {
      ok: true,
      mode: 'terminal',
      cwd,
      cwdSource: options.cwdSource || 'workspace',
      autoTerminalReason: hostRestart.shouldUseTerminal ? hostRestart.reason : '',
    };
  }

  const runId = crypto.randomUUID();
  const shellInfo = resolveLoginShell({ env: options.env, language: options.language });
  const env = buildCleanChildEnv(options.env || process.env);
  const spawnImpl = options.spawn || spawn;
  const onEvent = typeof options.onEvent === 'function' ? options.onEvent : () => {};
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : DEFAULT_TIMEOUT_MS;

  const startedAt = Date.now();
  const child = spawnImpl(shellInfo.shellPath, shellInfo.buildArgs(command), {
    cwd,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });

  let totalBytes = 0;
  let truncated = false;
  let pendingChunks = [];
  let flushTimer = null;
  let settled = false;

  const flush = () => {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    if (pendingChunks.length === 0) return;
    const batch = pendingChunks;
    pendingChunks = [];
    for (const item of batch) {
      onEvent({ type: 'chunk', runId, stream: item.stream, text: item.text, truncated });
    }
  };

  const pushChunk = (stream, data) => {
    if (settled) return;
    const clean = stripAnsi(Buffer.isBuffer(data) ? data.toString('utf8') : String(data));
    if (!clean) return;
    const bytes = Buffer.byteLength(clean, 'utf8');
    if (totalBytes + bytes > MAX_OUTPUT_BYTES) {
      const remain = Math.max(0, MAX_OUTPUT_BYTES - totalBytes);
      if (remain > 0) {
        pendingChunks.push({ stream, text: clean.slice(0, remain) });
      }
      totalBytes = MAX_OUTPUT_BYTES;
      truncated = true;
    } else {
      totalBytes += bytes;
      pendingChunks.push({ stream, text: clean });
    }
    if (!flushTimer) {
      flushTimer = setTimeout(flush, FLUSH_INTERVAL_MS);
    }
  };

  child.stdout?.on('data', (d) => pushChunk('stdout', d));
  child.stderr?.on('data', (d) => pushChunk('stderr', d));

  const entry = {
    runId,
    ownerKey,
    child,
    cwd,
    startedAt,
    stoppedByUser: false,
    timedOut: false,
    timeoutTimer: null,
  };

  const finalize = (exitCode, signal, errorMsg) => {
    if (settled) return;
    settled = true;
    if (entry.timeoutTimer) {
      clearTimeout(entry.timeoutTimer);
      entry.timeoutTimer = null;
    }
    flush();
    activeRuns.delete(runId);
    onEvent({
      type: 'exit',
      runId,
      code: exitCode,
      signal: signal || null,
      stopped: entry.stoppedByUser,
      timedOut: entry.timedOut,
      truncated,
      durationMs: Date.now() - startedAt,
      error: errorMsg || null,
    });
  };

  if (timeoutMs > 0) {
    entry.timeoutTimer = setTimeout(() => {
      entry.timedOut = true;
      killProcessTreeWindows(child.pid);
    }, timeoutMs);
    entry.timeoutTimer.unref?.();
  }

  child.on('error', (err) => finalize(-1, null, err?.message || String(err)));
  child.on('close', (code, signal) => finalize(code, signal, null));

  activeRuns.set(runId, entry);

  return {
    ok: true,
    mode: 'inline',
    runId,
    cwd,
    cwdSource: options.cwdSource || 'workspace',
    shell: shellInfo.kind,
  };
}

function stopCodeBlockRun(runId) {
  const entry = activeRuns.get(runId);
  if (!entry) return { ok: false, error: '未找到正在运行的任务' };
  entry.stoppedByUser = true;
  killProcessTreeWindows(entry.child?.pid);
  return { ok: true, runId };
}

function stopAllRunsForOwner(ownerKey) {
  let stopped = 0;
  for (const [runId, entry] of activeRuns.entries()) {
    if (!ownerKey || entry.ownerKey === ownerKey) {
      stopCodeBlockRun(runId);
      stopped += 1;
    }
  }
  return stopped;
}

function clearCachesForTest() {
  cwdCache.clear();
}

function getActiveRunCountForTest() {
  return activeRuns.size;
}

module.exports = {
  MAX_COMMAND_BYTES,
  MAX_OUTPUT_BYTES,
  MAX_CONCURRENT_PER_WINDOW,
  stripAnsi,
  shellQuotePosix,
  shellQuotePowerShell,
  uriOrPathToDirectory,
  extractWorkspaceCandidatesFromSummary,
  resolveConversationCwd,
  detectHostRestartCommand,
  resolveLoginShell,
  buildCleanChildEnv,
  launchInExternalTerminal,
  startCodeBlockRun,
  stopCodeBlockRun,
  stopAllRunsForOwner,
  clearCachesForTest,
  getActiveRunCountForTest,
};
