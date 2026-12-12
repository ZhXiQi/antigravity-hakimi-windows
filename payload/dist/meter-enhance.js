'use strict';

/**
 * Windows `language_server` process discovery and safe restart helper
 * strictly scoped to the isolated Hakimi install directory.
 *
 * Security invariant:
 * - Never inspects or terminates processes belonging to official Antigravity.
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const {
  getHakimiAppPath,
  isOfficialAntigravityPath,
  assertNotOfficialAntigravityApp,
} = require('./asar-engine');
const { LANGUAGE_SERVER_FILENAMES, findLanguageServerInAppDir } = require('./meter-region-unlock');

function normalizeWinPath(p) {
  return String(p || '')
    .trim()
    .replace(/\//g, '\\')
    .replace(/\\+$/, '')
    .toLowerCase();
}

function resolveTargetBinaries(options = {}) {
  const appDir = options.appDir ? path.resolve(String(options.appDir)) : getHakimiAppPath();
  assertNotOfficialAntigravityApp(appDir, 'inspect language_server targets');

  const out = [];
  const seen = new Set();
  const pushIfValid = (p) => {
    if (!p) return;
    const resolved = path.resolve(p);
    if (isOfficialAntigravityPath(resolved)) return;
    const key = normalizeWinPath(resolved);
    if (seen.has(key)) return;
    if (fs.existsSync(resolved)) {
      seen.add(key);
      out.push({ path: resolved, name: path.basename(resolved) });
    }
  };

  const primary = findLanguageServerInAppDir(appDir);
  if (primary) pushIfValid(primary);

  for (const name of LANGUAGE_SERVER_FILENAMES) {
    pushIfValid(path.join(appDir, 'resources', 'bin', name));
    pushIfValid(path.join(appDir, 'resources', 'app.asar.unpacked', 'bin', name));
  }

  return out;
}

/**
 * Parse JSON output from PowerShell `Get-CimInstance Win32_Process` into `{ pid, name, executablePath, commandLine }[]`.
 */
function parseWindowsProcessListJson(stdout) {
  const raw = String(stdout || '').trim();
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    const arr = Array.isArray(parsed) ? parsed : [parsed];
    return arr
      .filter((item) => item && Number.isInteger(Number(item.ProcessId || item.pid)))
      .map((item) => ({
        pid: Number(item.ProcessId || item.pid),
        name: String(item.Name || item.name || ''),
        executablePath: String(item.ExecutablePath || item.executablePath || ''),
        commandLine: String(item.CommandLine || item.commandLine || ''),
      }));
  } catch {
    return [];
  }
}

function listWindowsProcesses(options = {}) {
  if (typeof options.listProcesses === 'function') {
    return options.listProcesses();
  }
  if (process.platform !== 'win32') return [];
  const psScript = [
    "$ErrorActionPreference = 'SilentlyContinue'",
    "$procs = Get-CimInstance Win32_Process | Where-Object { $_.Name -match 'language_server|antigravity|agy' } | Select-Object ProcessId, Name, ExecutablePath, CommandLine",
    "if ($null -eq $procs) { '[]' } else { @($procs) | ConvertTo-Json -Compress }",
  ].join('\n');

  const res = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', psScript],
    { encoding: 'utf8', timeout: 10000, windowsHide: true }
  );
  if (res.error || res.status !== 0) return [];
  return parseWindowsProcessListJson(res.stdout);
}

function findMatchingLanguageServerPids(targetPaths, options = {}) {
  const normalizedTargets = (Array.isArray(targetPaths) ? targetPaths : [])
    .filter((p) => p && !isOfficialAntigravityPath(p))
    .map((p) => ({ raw: p, norm: normalizeWinPath(p) }));
  if (normalizedTargets.length === 0) return [];

  const procs = listWindowsProcesses(options);
  const hits = [];
  for (const proc of procs) {
    if (!proc.pid || proc.pid === process.pid) continue;
    const exeNorm = normalizeWinPath(proc.executablePath);
    const cmdNorm = normalizeWinPath(proc.commandLine);
    if (isOfficialAntigravityPath(proc.executablePath)) continue;

    for (const t of normalizedTargets) {
      if ((exeNorm && exeNorm === t.norm) || (cmdNorm && cmdNorm.includes(t.norm))) {
        hits.push({ pid: proc.pid, target: t.raw, name: proc.name });
        break;
      }
    }
  }
  return hits;
}

function checkLanguageServerRunning(options = {}) {
  try {
    const targets = resolveTargetBinaries(options).map((t) => t.path);
    return findMatchingLanguageServerPids(targets, options).length > 0;
  } catch {
    return false;
  }
}

function restartLanguageServers(options = {}) {
  if (process.platform !== 'win32' && typeof options.listProcesses !== 'function') {
    return { ok: false, killed: [], error: '仅支持 Windows 平台重启 哈基米 后台语言服务' };
  }
  const targets = resolveTargetBinaries(options).map((t) => t.path);
  const hits = findMatchingLanguageServerPids(targets, options);
  const killed = [];
  for (const h of hits) {
    try {
      if (typeof options.killPid === 'function') {
        options.killPid(h.pid);
      } else {
        spawnSync('taskkill.exe', ['/PID', String(h.pid), '/F'], {
          windowsHide: true,
          timeout: 5000,
        });
      }
      killed.push(`${path.basename(h.target)} (PID ${h.pid})`);
    } catch {}
  }
  return { ok: true, killed };
}

module.exports = {
  normalizeWinPath,
  resolveTargetBinaries,
  parseWindowsProcessListJson,
  listWindowsProcesses,
  findMatchingLanguageServerPids,
  checkLanguageServerRunning,
  restartLanguageServers,
};
