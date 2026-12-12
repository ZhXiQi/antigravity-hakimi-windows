'use strict';

/**
 * Local Windows file-path parsing, Open-With app discovery, Explorer reveal,
 * external editor/terminal launch (with :line:col / #L:C jump), and
 * clipboard file copy for 哈基米 (Windows).
 *
 * Security invariants:
 * - Strictly read-only / non-destructive local file interactions.
 * - Never spawns via shell (`shell: false` with explicit argv arrays).
 * - Blocks executable/script extensions on default system open to prevent accidental execution.
 * - Validates `appId` strictly against server-side discovered apps.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { fileURLToPath } = require('url');
const { spawn } = require('child_process');

const FORBIDDEN_PROTOCOL_RE =
  /^(?:https?|javascript|vbscript|data|mailto|tel|cmd|ms-msdt|powershell|file-exec|ftp|sftp|ssh|ws|wss):/i;

const WIN_DEFAULT_OPEN_BLOCKED_EXTS = new Set([
  '.exe',
  '.bat',
  '.cmd',
  '.com',
  '.msi',
  '.msp',
  '.ps1',
  '.psm1',
  '.psd1',
  '.vbs',
  '.vbe',
  '.js',
  '.jse',
  '.wsf',
  '.wsh',
  '.lnk',
  '.scr',
  '.pif',
  '.hta',
  '.reg',
  '.msc',
  '.cpl',
  '.inf',
]);

const STRIPPED_ELECTRON_ENV_KEYS = [
  'ELECTRON_RUN_AS_NODE',
  'ELECTRON_NO_ASAR',
  'ELECTRON_OZONE_PLATFORM_HINT',
  'NODE_OPTIONS',
  'DEV_URL',
];

function buildWindowsAppCatalog(env = process.env, homeDir = os.homedir()) {
  const local = env.LOCALAPPDATA || path.join(homeDir, 'AppData', 'Local');
  const pf = env.ProgramFiles || env.PROGRAMFILES || 'C:\\Program Files';
  const pf86 = env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';

  return [
    {
      id: 'vscode',
      label: 'VS Code',
      icon: 'vscode',
      kind: 'editor',
      style: 'vscode',
      paths: [
        path.join(local, 'Programs', 'Microsoft VS Code', 'Code.exe'),
        path.join(pf, 'Microsoft VS Code', 'Code.exe'),
      ],
    },
    {
      id: 'vscode-insiders',
      label: 'VS Code Insiders',
      icon: 'vscode',
      kind: 'editor',
      style: 'vscode',
      paths: [
        path.join(local, 'Programs', 'Microsoft VS Code Insiders', 'Code - Insiders.exe'),
        path.join(pf, 'Microsoft VS Code Insiders', 'Code - Insiders.exe'),
      ],
    },
    {
      id: 'cursor',
      label: 'Cursor',
      icon: 'cursor',
      kind: 'editor',
      style: 'vscode',
      paths: [
        path.join(local, 'Programs', 'cursor', 'Cursor.exe'),
        path.join(pf, 'cursor', 'Cursor.exe'),
      ],
    },
    {
      id: 'windsurf',
      label: 'Windsurf',
      icon: 'windsurf',
      kind: 'editor',
      style: 'vscode',
      paths: [
        path.join(local, 'Programs', 'Windsurf', 'Windsurf.exe'),
        path.join(pf, 'Windsurf', 'Windsurf.exe'),
      ],
    },
    {
      id: 'trae',
      label: 'Trae',
      icon: 'editor',
      kind: 'editor',
      style: 'vscode',
      paths: [
        path.join(local, 'Programs', 'Trae', 'Trae.exe'),
        path.join(pf, 'Trae', 'Trae.exe'),
      ],
    },
    {
      id: 'sublime',
      label: 'Sublime Text',
      icon: 'sublime',
      kind: 'editor',
      style: 'sublime',
      paths: [
        path.join(pf, 'Sublime Text', 'subl.exe'),
        path.join(pf, 'Sublime Text 3', 'subl.exe'),
        path.join(pf, 'Sublime Text', 'sublime_text.exe'),
      ],
    },
    {
      id: 'notepadpp',
      label: 'Notepad++',
      icon: 'editor',
      kind: 'editor',
      style: 'notepadpp',
      paths: [
        path.join(pf, 'Notepad++', 'notepad++.exe'),
        path.join(pf86, 'Notepad++', 'notepad++.exe'),
      ],
    },
    {
      id: 'wt',
      label: 'Windows Terminal',
      icon: 'terminal',
      kind: 'terminal',
      style: 'wt',
      paths: [
        path.join(local, 'Microsoft', 'WindowsApps', 'wt.exe'),
      ],
    },
    {
      id: 'pwsh',
      label: 'PowerShell 7',
      icon: 'terminal',
      kind: 'terminal',
      style: 'pwsh',
      paths: [
        path.join(pf, 'PowerShell', '7', 'pwsh.exe'),
      ],
    },
    {
      id: 'powershell',
      label: 'Windows PowerShell',
      icon: 'terminal',
      kind: 'terminal',
      style: 'powershell',
      paths: [
        path.join(env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ],
    },
    {
      id: 'cmd',
      label: 'Command Prompt',
      icon: 'terminal',
      kind: 'terminal',
      style: 'cmd',
      paths: [
        env.ComSpec || path.join(env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe'),
      ],
    },
  ];
}

function cleanGuiEnv(baseEnv = process.env) {
  const env = { ...baseEnv };
  for (const k of STRIPPED_ELECTRON_ENV_KEYS) delete env[k];
  return env;
}

function parseHashLineAnchor(hashStr) {
  const clean = String(hashStr || '').replace(/^#/, '').trim();
  if (!clean) return { line: null, column: null };
  let m = /^L(\d+)(?:C(\d+))?(?:-L?\d+(?:C\d+)?)?$/i.exec(clean);
  if (m) {
    return {
      line: Number.parseInt(m[1], 10),
      column: m[2] ? Number.parseInt(m[2], 10) : null,
    };
  }
  m = /^(\d+)(?::(\d+))?$/.exec(clean);
  if (m) {
    return {
      line: Number.parseInt(m[1], 10),
      column: m[2] ? Number.parseInt(m[2], 10) : null,
    };
  }
  return { line: null, column: null };
}

function splitColonLineSuffix(rawPath) {
  const s = String(rawPath || '');
  // Avoid splitting Windows drive letter `C:`
  const m = /^(.*?):(\d+)(?::(\d+))?$/.exec(s);
  if (!m) return { pathPart: s, line: null, column: null };
  if (/^[a-zA-Z]$/.test(m[1])) return { pathPart: s, line: null, column: null };
  return {
    pathPart: m[1],
    line: Number.parseInt(m[2], 10),
    column: m[3] ? Number.parseInt(m[3], 10) : null,
  };
}

function isWindowsDrivePath(s) {
  return /^[a-zA-Z]:[\\/]/.test(String(s || ''));
}

function isRelativeInput(rawInput) {
  const s = String(rawInput || '').trim();
  if (!s) return false;
  if (/^file:\/\//i.test(s)) return false;
  if (FORBIDDEN_PROTOCOL_RE.test(s)) return false;
  if (s.startsWith('~/') || s.startsWith('~\\') || s === '~') return false;
  if (isWindowsDrivePath(s) || s.startsWith('\\\\') || s.startsWith('/')) return false;
  return true;
}

function parseFileTarget(rawInput, options = {}) {
  const raw = String(rawInput || '').trim().replace(/^["'`]+|["'`]+$/g, '');
  if (!raw) return { ok: false, reason: 'empty' };

  const homeDir = options.homeDir || os.homedir();
  const cwd = options.cwd || '';

  let line = Number.isInteger(options.line) ? options.line : null;
  let column = Number.isInteger(options.column) ? options.column : null;

  if (/^file:\/\//i.test(raw)) {
    let urlObj;
    try {
      urlObj = new URL(raw);
    } catch {
      return { ok: false, reason: 'invalid_uri' };
    }
    if (urlObj.hash) {
      const anchor = parseHashLineAnchor(urlObj.hash);
      if (anchor.line !== null && line === null) line = anchor.line;
      if (anchor.column !== null && column === null) column = anchor.column;
    }
    let localPath;
    try {
      urlObj.hash = '';
      urlObj.search = '';
      localPath = fileURLToPath(urlObj.toString());
    } catch {
      localPath = decodeURIComponent(urlObj.pathname || '');
      if (/^\/[a-zA-Z]:\//.test(localPath)) localPath = localPath.slice(1);
    }
    return { ok: true, localPath: path.resolve(localPath), line, column };
  }

  if (FORBIDDEN_PROTOCOL_RE.test(raw) && !isWindowsDrivePath(raw)) {
    return { ok: false, reason: 'forbidden_protocol' };
  }

  let body = raw;
  const hashIdx = body.indexOf('#');
  if (hashIdx > 0) {
    const anchor = parseHashLineAnchor(body.slice(hashIdx));
    if (anchor.line !== null) {
      body = body.slice(0, hashIdx);
      if (line === null) line = anchor.line;
      if (column === null) column = anchor.column;
    }
  }

  const split = splitColonLineSuffix(body);
  body = split.pathPart;
  if (split.line !== null && line === null) line = split.line;
  if (split.column !== null && column === null) column = split.column;

  let resolved;
  if (body === '~' || body.startsWith('~/') || body.startsWith('~\\')) {
    resolved = path.resolve(path.join(homeDir, body.slice(1)));
  } else if (isWindowsDrivePath(body) || body.startsWith('\\\\') || path.isAbsolute(body)) {
    resolved = path.resolve(body);
  } else if (cwd) {
    resolved = path.resolve(cwd, body);
  } else {
    return { ok: false, reason: 'relative_without_cwd' };
  }

  return { ok: true, localPath: resolved, line, column };
}

function inspectFileTarget(localPath, fsImpl = fs) {
  const resolved = path.resolve(String(localPath || ''));
  try {
    const st = fsImpl.statSync(resolved);
    return {
      exists: true,
      isDirectory: st.isDirectory(),
      status: st.isDirectory() ? 'directory' : 'file',
      targetPath: resolved,
      parentDir: path.dirname(resolved),
    };
  } catch {
    const parent = path.dirname(resolved);
    let parentExists = false;
    try {
      parentExists = fsImpl.existsSync(parent) && fsImpl.statSync(parent).isDirectory();
    } catch {}
    return {
      exists: false,
      isDirectory: false,
      status: parentExists ? 'missing_with_parent' : 'missing',
      targetPath: resolved,
      parentDir: parentExists ? parent : null,
    };
  }
}

function discoverOpenWithApps(options = {}) {
  const fsImpl = options.fs || fs;
  const catalog = options.catalog || buildWindowsAppCatalog(options.env, options.homeDir);
  const discovered = [
    {
      id: 'default',
      label: '系统默认应用',
      icon: 'default',
      kind: 'system',
      style: 'default',
      execPath: '',
    },
    {
      id: 'finder',
      label: '文件资源管理器',
      icon: 'finder',
      kind: 'system',
      style: 'explorer',
      execPath: 'explorer.exe',
    },
  ];

  for (const item of catalog) {
    for (const candidate of item.paths || []) {
      try {
        if (fsImpl.existsSync(candidate) && fsImpl.statSync(candidate).isFile()) {
          discovered.push({
            id: item.id,
            label: item.label,
            icon: item.icon,
            kind: item.kind,
            style: item.style,
            execPath: candidate,
          });
          break;
        }
      } catch {}
    }
  }
  return discovered;
}

function toPublicAppList(apps) {
  return (Array.isArray(apps) ? apps : []).map((a) => ({
    id: a.id,
    label: a.label,
    icon: a.icon,
    kind: a.kind,
  }));
}

function revealLocalFile(rawInput, options = {}) {
  const parsed = parseFileTarget(rawInput, options);
  if (!parsed.ok) return { ok: false, reason: parsed.reason, error: '无效的本地文件路径' };

  const inspected = inspectFileTarget(parsed.localPath, options.fs);
  const spawnImpl = options.spawn || spawn;
  const env = cleanGuiEnv(options.env);

  if (inspected.exists) {
    if (options.electronShell && typeof options.electronShell.showItemInFolder === 'function') {
      options.electronShell.showItemInFolder(inspected.targetPath);
      return { ok: true, status: 'revealed', targetPath: inspected.targetPath };
    }
    const args = inspected.isDirectory
      ? [inspected.targetPath]
      : [`/select,${inspected.targetPath}`];
    const child = spawnImpl('explorer.exe', args, { env, detached: true, stdio: 'ignore' });
    child.unref?.();
    return { ok: true, status: 'revealed', targetPath: inspected.targetPath };
  }

  if (inspected.parentDir) {
    const child = spawnImpl('explorer.exe', [inspected.parentDir], { env, detached: true, stdio: 'ignore' });
    child.unref?.();
    return {
      ok: true,
      status: 'revealed_parent',
      targetPath: inspected.targetPath,
      openedPath: inspected.parentDir,
    };
  }

  return { ok: false, status: 'missing', error: '目标文件及父目录均不存在', targetPath: inspected.targetPath };
}

function openFileWithApp(rawInput, appId, options = {}) {
  const parsed = parseFileTarget(rawInput, options);
  if (!parsed.ok) return { ok: false, reason: parsed.reason, error: '无效的本地文件路径' };

  const inspected = inspectFileTarget(parsed.localPath, options.fs);
  if (!inspected.exists) {
    return { ok: false, status: 'missing', error: '目标文件不存在', targetPath: inspected.targetPath };
  }

  const apps = discoverOpenWithApps(options);
  const app = apps.find((a) => a.id === appId);
  if (!app) {
    return { ok: false, status: 'unknown_app', error: `未找到指定应用: ${appId}` };
  }

  const spawnImpl = options.spawn || spawn;
  const env = cleanGuiEnv(options.env);
  const target = inspected.targetPath;
  const line = parsed.line;
  const col = parsed.column;

  if (app.id === 'finder') {
    return revealLocalFile(rawInput, options);
  }

  if (app.id === 'default') {
    const ext = path.extname(target).toLowerCase();
    if (!inspected.isDirectory && WIN_DEFAULT_OPEN_BLOCKED_EXTS.has(ext)) {
      return {
        ok: false,
        status: 'blocked_executable',
        error: `为防止误执行，已拦截使用系统默认方式打开可执行/脚本文件 (${ext})`,
        targetPath: target,
      };
    }
    if (options.electronShell && typeof options.electronShell.openPath === 'function') {
      options.electronShell.openPath(target);
      return { ok: true, status: 'opened', appId: app.id, targetPath: target };
    }
    const child = spawnImpl('explorer.exe', [target], { env, detached: true, stdio: 'ignore' });
    child.unref?.();
    return { ok: true, status: 'opened', appId: app.id, targetPath: target };
  }

  const targetDir = inspected.isDirectory ? target : path.dirname(target);
  let argv = [target];
  if (app.style === 'vscode') {
    if (!inspected.isDirectory && line) {
      argv = ['--goto', `${target}:${line}${col ? `:${col}` : ''}`];
    } else {
      argv = [target];
    }
  } else if (app.style === 'sublime') {
    argv = !inspected.isDirectory && line ? [`${target}:${line}${col ? `:${col}` : ''}`] : [target];
  } else if (app.style === 'notepadpp') {
    argv = !inspected.isDirectory && line ? [`-n${line}`, ...(col ? [`-c${col}`] : []), target] : [target];
  } else if (app.style === 'wt') {
    argv = ['-d', targetDir];
  } else if (app.style === 'pwsh' || app.style === 'powershell') {
    argv = ['-NoExit', '-Command', `Set-Location -LiteralPath '${targetDir.replace(/'/g, "''")}'`];
  } else if (app.style === 'cmd') {
    argv = ['/k', 'cd', '/d', targetDir];
  }

  const child = spawnImpl(app.execPath, argv, {
    cwd: targetDir,
    env,
    detached: true,
    stdio: 'ignore',
    windowsHide: false,
  });
  child.unref?.();
  return { ok: true, status: 'opened', appId: app.id, targetPath: target, argv };
}

function runProcessAsync(spawnImpl, bin, args, opts, timeoutMs) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const child = spawnImpl(bin, args, { ...opts, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill(); } catch {}
      resolve({ status: -1, stdout, stderr, error: new Error('timeout') });
    }, timeoutMs);
    child.stdout?.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr?.on('data', (d) => { stderr += d.toString('utf8'); });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ status: -1, stdout, stderr, error: err });
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ status: code, stdout, stderr, error: null });
    });
  });
}

async function copyLocalFileToClipboard(rawInput, options = {}) {
  const parsed = parseFileTarget(rawInput, options);
  if (!parsed.ok) return { ok: false, reason: parsed.reason, error: '无效的本地文件路径' };

  const inspected = inspectFileTarget(parsed.localPath, options.fs);
  if (!inspected.exists) {
    return { ok: false, status: 'missing', error: '目标文件不存在', targetPath: inspected.targetPath };
  }

  const spawnImpl = options.spawn || spawn;
  const env = { ...cleanGuiEnv(options.env), HAKIMI_CLIPBOARD_PATH: inspected.targetPath };
  const psScript = [
    "$ErrorActionPreference = 'Stop'",
    "Add-Type -AssemblyName System.Windows.Forms",
    "$list = New-Object System.Collections.Specialized.StringCollection",
    "$null = $list.Add($env:HAKIMI_CLIPBOARD_PATH)",
    "[System.Windows.Forms.Clipboard]::SetFileDropList($list)",
  ].join('; ');

  const res = await runProcessAsync(
    spawnImpl,
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-STA', '-Command', psScript],
    { env },
    options.timeoutMs || 6000
  );
  if (res.error || res.status !== 0) {
    return {
      ok: false,
      status: 'copy_failed',
      reason: res.stderr?.trim() || res.error?.message || 'powershell_clipboard_failed',
      error: res.stderr?.trim() || res.error?.message || '复制文件失败',
      targetPath: inspected.targetPath,
    };
  }
  return { ok: true, status: 'copied', targetPath: inspected.targetPath };
}

module.exports = {
  WIN_DEFAULT_OPEN_BLOCKED_EXTS,
  MAC_DEFAULT_OPEN_BLOCKED_EXTS: WIN_DEFAULT_OPEN_BLOCKED_EXTS,
  buildWindowsAppCatalog,
  cleanGuiEnv,
  parseHashLineAnchor,
  splitColonLineSuffix,
  isRelativeInput,
  parseFileTarget,
  inspectFileTarget,
  discoverOpenWithApps,
  toPublicAppList,
  revealLocalFile,
  openFileWithApp,
  copyLocalFileToClipboard,
};
