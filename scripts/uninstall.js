#!/usr/bin/env node
'use strict';

/**
 * Safe one-click uninstaller for 哈基米 (Windows).
 *
 * Security invariants:
 * - Strictly refuses any official Antigravity installation path via `assertNotOfficialAntigravityApp`.
 * - Never touches `%APPDATA%\Antigravity` (shared conversation history & official settings).
 * - Removes only the isolated Hakimi install directory (`%LOCALAPPDATA%\AntigravityHakimi`),
 *   sibling `.prev.*` / `.bak-*` backup folders, and Desktop / Start Menu shortcuts.
 * - Optional `--purge-state` removes `%LOCALAPPDATA%\AntigravityContextMeter` (preserved by default).
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const {
  getHakimiAppPath,
  getStateDir,
  isOfficialAntigravityPath,
  assertNotOfficialAntigravityApp,
} = require('../payload/dist/asar-engine');

function stopProcessesInDir(targetDir, options = {}) {
  if (typeof options.stopFn === 'function') return options.stopFn(targetDir);
  if (process.platform !== 'win32') return { stopped: 0 };
  const norm = path.resolve(targetDir).replace(/\//g, '\\').toLowerCase();
  const ps = [
    "$ErrorActionPreference = 'SilentlyContinue'",
    "$dir = $env:HAKIMI_UNINSTALL_DIR",
    "$procs = Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.ToLower().StartsWith($dir) }",
    "$count = 0",
    "foreach ($p in $procs) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue; $count++ }",
    "Write-Output $count",
  ].join('\n');
  const res = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
    env: { ...process.env, HAKIMI_UNINSTALL_DIR: norm },
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10000,
  });
  return { stopped: Number.parseInt(String(res.stdout || '0').trim(), 10) || 0 };
}

function getManagedShortcutPaths(options = {}) {
  if (Array.isArray(options.shortcutPaths)) return options.shortcutPaths;
  const home = options.homeDir || os.homedir();
  const appData = (options.env || process.env).APPDATA || path.join(home, 'AppData', 'Roaming');
  return [
    path.join(home, 'Desktop', '哈基米.lnk'),
    path.join(home, 'Desktop', '更新哈基米.lnk'),
    path.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', '哈基米.lnk'),
  ];
}

function findSiblingBackupDirs(targetDir) {
  const parent = path.dirname(targetDir);
  const base = path.basename(targetDir).toLowerCase();
  const out = [];
  if (!fs.existsSync(parent)) return out;
  try {
    for (const entry of fs.readdirSync(parent, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const lower = entry.name.toLowerCase();
      if (lower.startsWith(`${base}.prev.`) || lower.startsWith(`${base}.bak-`)) {
        const full = path.join(parent, entry.name);
        if (!isOfficialAntigravityPath(full)) out.push(full);
      }
    }
  } catch {}
  return out;
}

function uninstallHakimi(options = {}) {
  const targetDir = path.resolve(String(options.appDir || getHakimiAppPath()));
  assertNotOfficialAntigravityApp(targetDir, 'uninstall');

  const dryRun = Boolean(options.dryRun);
  const purgeState = Boolean(options.purgeState);
  const removed = [];
  const skipped = [];

  const targetExists = fs.existsSync(targetDir);
  const backupDirs = findSiblingBackupDirs(targetDir);
  const shortcuts = getManagedShortcutPaths(options).filter((p) => fs.existsSync(p));
  const stateDir = purgeState ? path.resolve(String(options.stateDir || getStateDir())) : null;

  const preservedUserData = path.join(
    (options.env || process.env).APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'),
    'Antigravity'
  );

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      targetDir,
      targetExists,
      wouldRemove: [
        ...(targetExists ? [targetDir] : []),
        ...backupDirs,
        ...shortcuts,
        ...(stateDir && fs.existsSync(stateDir) ? [stateDir] : []),
      ],
      preservedUserData,
    };
  }

  let stoppedProcesses = 0;
  if (targetExists) {
    stoppedProcesses = stopProcessesInDir(targetDir, options).stopped || 0;
    try {
      fs.rmSync(targetDir, { recursive: true, force: true });
      removed.push(targetDir);
    } catch (err) {
      return {
        ok: false,
        targetDir,
        error: `删除独立副本目录失败（请先彻底退出 哈基米 后重试）: ${err.message}`,
      };
    }
  } else {
    skipped.push({ path: targetDir, reason: 'not_found' });
  }

  for (const bDir of backupDirs) {
    try {
      fs.rmSync(bDir, { recursive: true, force: true });
      removed.push(bDir);
    } catch {}
  }

  for (const lnk of shortcuts) {
    try {
      fs.unlinkSync(lnk);
      removed.push(lnk);
    } catch {}
  }

  if (stateDir && fs.existsSync(stateDir)) {
    assertNotOfficialAntigravityApp(stateDir, 'purge state directory');
    try {
      fs.rmSync(stateDir, { recursive: true, force: true });
      removed.push(stateDir);
    } catch {}
  }

  return {
    ok: true,
    targetDir,
    stoppedProcesses,
    removed,
    skipped,
    preservedUserData,
  };
}

function parseArgs(argv) {
  const opts = { dryRun: false, purgeState: false, json: false, appDir: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--purge-state') opts.purgeState = true;
    else if (a === '--json') opts.json = true;
    else if (a === '--app' && argv[i + 1]) opts.appDir = argv[++i];
  }
  return opts;
}

if (require.main === module) {
  const opts = parseArgs(process.argv.slice(2));
  try {
    const res = uninstallHakimi(opts);
    if (opts.json) {
      console.log(JSON.stringify(res, null, 2));
    } else if (res.dryRun) {
      console.log('[uninstall] Dry-run preview (no files deleted):');
      for (const p of res.wouldRemove) console.log(`  - would remove: ${p}`);
      console.log(`  * preserved official user data: ${res.preservedUserData}`);
    } else if (res.ok) {
      console.log(`[uninstall] 完成卸载 (已清理 ${res.removed.length} 项，停止进程 ${res.stoppedProcesses} 个)`);
      for (const p of res.removed) console.log(`  - removed: ${p}`);
      console.log(`  * 已保留官方安装目录与共享历史对话: ${res.preservedUserData}`);
    } else {
      console.error(`[uninstall] ERROR: ${res.error}`);
      process.exit(1);
    }
  } catch (err) {
    console.error(`[uninstall] ERROR: ${err.message}`);
    process.exit(1);
  }
}

module.exports = {
  uninstallHakimi,
  findSiblingBackupDirs,
  getManagedShortcutPaths,
};
