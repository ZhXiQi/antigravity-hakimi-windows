#!/usr/bin/env node
'use strict';

/**
 * Zero-dependency detached cold-replacement worker for 哈基米 (Windows).
 *
 * Used by BOTH:
 * - Dual-source automatic upgrades (`hakimi-updater.js`)
 * - Staged directory swaps
 *
 * IMPORTANT:
 * - Uses ONLY Node.js built-in modules (`fs`, `os`, `path`, `child_process`).
 * - Strictly refuses any official Antigravity path.
 * - Waits until all processes inside `targetAppDir` exit (zero-alive barrier),
 *   cleans stale Singleton locks, atomically swaps `stagedAppDir` into `targetAppDir`
 *   with automatic `.prev` rollback on failure, and relaunches `Antigravity.exe`.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const UPGRADE_HELPER_FILE_NAME = 'hakimi-upgrade-helper.js';
const UPGRADE_LOCK_FILE_NAME = 'hakimi-upgrade.lock';
const UPGRADE_RESULT_FILE_NAME = 'hakimi-upgrade-last-result.json';
const UPGRADE_LOG_FILE_NAME = 'hakimi-upgrade.log';

const RELAUNCH_STRIP_ENV_KEYS = [
  'ELECTRON_RUN_AS_NODE',
  'ELECTRON_NO_ASAR',
  'NODE_OPTIONS',
  'ELECTRON_OZONE_PLATFORM_HINT',
  'DEV_URL',
];

function getDefaultStateDir(platform = process.platform, env = process.env, homeDir = os.homedir()) {
  const override = env.AG_METER_STATE_DIR || env.HAKIMI_STATE_DIR || env.ANTIGRAVITY_METER_STATE_DIR;
  if (override && String(override).trim()) return path.resolve(String(override).trim());
  if (platform === 'win32') {
    return path.join(env.LOCALAPPDATA || path.join(homeDir, 'AppData', 'Local'), 'AntigravityContextMeter');
  }
  return path.join(homeDir, '.local', 'state', 'AntigravityContextMeter');
}

function getDefaultUserDataDir(platform = process.platform, env = process.env, homeDir = os.homedir()) {
  if (platform === 'win32') {
    return path.join(env.APPDATA || path.join(homeDir, 'AppData', 'Roaming'), 'Antigravity');
  }
  return path.join(env.XDG_CONFIG_HOME || path.join(homeDir, '.config'), 'Antigravity');
}

function isOfficialAntigravityBundle(targetPath) {
  if (!targetPath || typeof targetPath !== 'string') return false;
  const norm = path.resolve(targetPath).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  return (
    /(?:^|\/)programs\/antigravity(?:\.orig)?(?:\/|$)/i.test(norm) ||
    /(?:^|\/)program files(?: \(x86\))?\/antigravity(?:\.orig)?(?:\/|$)/i.test(norm) ||
    /(?:^|\/)appdata\/local\/antigravity(?:\.orig)?(?:\/|$)/i.test(norm) ||
    norm === '/applications/antigravity.app' ||
    norm.startsWith('/applications/antigravity.app/') ||
    norm === '/applications/antigravity.app.orig' ||
    norm.startsWith('/applications/antigravity.app.orig/')
  );
}

function assertNotOfficialBundle(targetPath, actionDesc) {
  if (isOfficialAntigravityBundle(targetPath)) {
    throw new Error(`Refusing to ${actionDesc || 'modify'} official Antigravity path: ${targetPath}`);
  }
}

function readJsonFileSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function writeJsonFileAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, filePath);
}

function rmDirSafe(dirPath) {
  if (!dirPath) return;
  try {
    if (fs.existsSync(dirPath)) fs.rmSync(dirPath, { recursive: true, force: true });
  } catch {}
}

function findRunningTargetPids(targetAppDir) {
  if (!targetAppDir || isOfficialAntigravityBundle(targetAppDir)) return [];
  if (process.platform !== 'win32') return [];
  const normDir = path.resolve(targetAppDir).replace(/\//g, '\\').toLowerCase();
  const ps = [
    "$ErrorActionPreference = 'SilentlyContinue'",
    "$dir = $env:HAKIMI_TARGET_DIR",
    "$procs = Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.ToLower().StartsWith($dir) } | Select-Object -ExpandProperty ProcessId",
    "if ($null -eq $procs) { '[]' } else { @($procs) | ConvertTo-Json -Compress }",
  ].join('\n');
  const res = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
    env: { ...process.env, HAKIMI_TARGET_DIR: normDir },
    encoding: 'utf8',
    timeout: 8000,
    windowsHide: true,
  });
  if (res.error || res.status !== 0) return [];
  try {
    const parsed = JSON.parse(String(res.stdout || '[]').trim());
    const arr = Array.isArray(parsed) ? parsed : [parsed];
    return arr.map(Number).filter((pid) => Number.isInteger(pid) && pid > 0 && pid !== process.pid);
  } catch {
    return [];
  }
}

function sleepSync(ms) {
  const sab = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(sab), 0, 0, Math.max(1, ms));
}

function stopTargetAppProcesses(targetAppDir, options = {}) {
  const timeoutMs = options.timeoutMs || 15000;
  const deadline = Date.now() + timeoutMs;
  const findPids = typeof options.findPids === 'function' ? options.findPids : findRunningTargetPids;
  let forceSent = false;

  while (Date.now() < deadline) {
    const pids = findPids(targetAppDir);
    if (pids.length === 0) return { ok: true, remaining: [] };
    if (!forceSent && Date.now() > deadline - timeoutMs * 0.45) {
      forceSent = true;
      for (const pid of pids) {
        try {
          spawnSync('taskkill.exe', ['/PID', String(pid), '/F'], { windowsHide: true, timeout: 5000 });
        } catch {}
      }
    }
    sleepSync(250);
  }
  const remaining = findPids(targetAppDir);
  return { ok: remaining.length === 0, remaining };
}

function cleanupStaleSingletonLockDir(userDataDir) {
  for (const name of ['SingletonLock', 'SingletonCookie', 'SingletonSocket', 'lockfile']) {
    try {
      const p = path.join(userDataDir, name);
      if (fs.existsSync(p)) fs.unlinkSync(p);
    } catch {}
  }
}

function buildCleanRelaunchEnv(baseEnv = process.env) {
  const env = { ...baseEnv };
  for (const k of RELAUNCH_STRIP_ENV_KEYS) delete env[k];
  return env;
}

function relaunchTargetApp(targetAppDir, options = {}) {
  assertNotOfficialBundle(targetAppDir, 'relaunch');
  const exePath = path.join(path.resolve(targetAppDir), 'Antigravity.exe');
  if (!fs.existsSync(exePath)) throw new Error(`Executable not found: ${exePath}`);
  const spawnImpl = options.spawn || spawn;
  const child = spawnImpl(exePath, [], {
    cwd: path.resolve(targetAppDir),
    env: buildCleanRelaunchEnv(options.env || process.env),
    detached: true,
    stdio: 'ignore',
    windowsHide: false,
  });
  child.unref?.();
  return { ok: true, exePath };
}

function verifyStagedBundleReady(stagedDir) {
  const resolved = path.resolve(String(stagedDir || ''));
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    return { ok: false, error: `Staged directory missing: ${resolved}` };
  }
  const exePath = path.join(resolved, 'Antigravity.exe');
  const asarPath = path.join(resolved, 'resources', 'app.asar');
  if (!fs.existsSync(exePath)) return { ok: false, error: 'Staged directory missing Antigravity.exe' };
  if (!fs.existsSync(asarPath)) return { ok: false, error: 'Staged directory missing resources/app.asar' };
  return { ok: true, exePath, asarPath };
}

function moveDirectorySafe(src, dest) {
  try {
    fs.renameSync(src, dest);
  } catch (err) {
    if (err && err.code === 'EXDEV') {
      fs.cpSync(src, dest, { recursive: true, force: true });
      fs.rmSync(src, { recursive: true, force: true });
    } else {
      throw err;
    }
  }
}

/**
 * Atomically swap `stagedDir` into `targetDir` using a sibling `.prev` backup
 * with automatic rollback if promoting the staged directory fails.
 */
function swapStagedBundleAtomically(stagedDir, targetDir, options = {}) {
  const staged = path.resolve(String(stagedDir || ''));
  const target = path.resolve(String(targetDir || ''));
  assertNotOfficialBundle(target, 'swap target directory');
  assertNotOfficialBundle(staged, 'swap staged directory');

  const check = verifyStagedBundleReady(staged);
  if (!check.ok) return { ok: false, phase: 'verify_staged', error: check.error };

  const parentDir = path.dirname(target);
  fs.mkdirSync(parentDir, { recursive: true });
  const prevDir = `${target}.prev.${process.pid}.${Date.now()}`;
  const hadExisting = fs.existsSync(target);

  try {
    if (hadExisting) {
      fs.renameSync(target, prevDir);
    }
  } catch (err) {
    return { ok: false, phase: 'backup_prev', error: `无法备份现有目录 (可能仍有文件被占用): ${err.message}` };
  }

  try {
    if (typeof options.injectFailure === 'function') options.injectFailure();
    moveDirectorySafe(staged, target);
  } catch (err) {
    // Automatic rollback from .prev
    let rolledBack = false;
    if (hadExisting && fs.existsSync(prevDir)) {
      try {
        if (fs.existsSync(target)) rmDirSafe(target);
        fs.renameSync(prevDir, target);
        rolledBack = true;
      } catch {}
    }
    return {
      ok: false,
      phase: 'promote_staged',
      rolledBack,
      error: `原子替换失败${rolledBack ? '（已自动回滚旧版本）' : ''}: ${err.message}`,
    };
  }

  if (hadExisting) rmDirSafe(prevDir);
  return { ok: true, targetDir: target };
}

function executeColdUpgradeJob(job, options = {}) {
  const stateDir = job.stateDir || getDefaultStateDir();
  const userDataDir = job.userDataDir || getDefaultUserDataDir();
  const resultPath = job.resultPath || path.join(stateDir, UPGRADE_RESULT_FILE_NAME);

  const finish = (res) => {
    try {
      writeJsonFileAtomic(resultPath, { ...res, finishedAt: new Date().toISOString() });
    } catch {}
    return res;
  };

  try {
    assertNotOfficialBundle(job.targetAppDir, 'upgrade target');
    if (!options.skipWait) {
      const stopRes = stopTargetAppProcesses(job.targetAppDir, options);
      if (!stopRes.ok) {
        return finish({
          ok: false,
          phase: 'stop_wait',
          error: `等待进程退出超时 (残留 PID: ${stopRes.remaining.join(', ')})`,
        });
      }
    }

    cleanupStaleSingletonLockDir(userDataDir);
    const swapRes = swapStagedBundleAtomically(job.stagedAppDir, job.targetAppDir, options);
    if (!swapRes.ok) return finish(swapRes);

    if (!options.skipRelaunch) {
      relaunchTargetApp(job.targetAppDir, options);
    }
    return finish({ ok: true, targetAppDir: job.targetAppDir, version: job.version || '' });
  } catch (err) {
    return finish({ ok: false, error: err?.message || String(err) });
  }
}

function runCli() {
  const args = process.argv.slice(2);
  const idx = args.indexOf('--job');
  if (idx < 0 || !args[idx + 1]) {
    process.stderr.write('Usage: hakimi-upgrade-helper.js --job <job.json>\n');
    process.exit(2);
  }
  const jobPath = path.resolve(args[idx + 1]);
  const job = readJsonFileSafe(jobPath);
  try { fs.unlinkSync(jobPath); } catch {}
  if (!job) {
    process.stderr.write(`Invalid job file: ${jobPath}\n`);
    process.exit(1);
  }
  const res = executeColdUpgradeJob(job);
  if (!res.ok) process.exit(1);
}

if (require.main === module) {
  runCli();
}

module.exports = {
  UPGRADE_HELPER_FILE_NAME,
  UPGRADE_LOCK_FILE_NAME,
  UPGRADE_RESULT_FILE_NAME,
  UPGRADE_LOG_FILE_NAME,
  RELAUNCH_STRIP_ENV_KEYS,
  getDefaultStateDir,
  getDefaultUserDataDir,
  isOfficialAntigravityBundle,
  assertNotOfficialBundle,
  readJsonFileSafe,
  writeJsonFileAtomic,
  rmDirSafe,
  findRunningTargetPids,
  stopTargetAppProcesses,
  cleanupStaleSingletonLockDir,
  buildCleanRelaunchEnv,
  relaunchTargetApp,
  verifyStagedBundleReady,
  swapStagedBundleAtomically,
  executeColdUpgradeJob,
};
