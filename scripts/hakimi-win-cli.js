#!/usr/bin/env node
'use strict';

/**
 * Windows multi-target PE64 region unlock CLI & Task Scheduler manager
 * (Windows counterpart to `linux/hakimi-linux.py`).
 *
 * Commands:
 * - status          Read-only check of agy.exe CLI & VSCode extension backend
 * - patch           Backup and region-unlock all discovered PE64 targets (--dry-run supported)
 * - restore         Restore original binaries from verified SHA-256 backups (--force supported)
 * - install-task    Install Windows Task Scheduler periodic auto-repatch task (--interval-minutes N)
 * - task-status     Query scheduled task status
 * - uninstall-task  Remove scheduled task
 */

const path = require('path');
const { spawnSync } = require('child_process');
const {
  detectAgyCliBinary,
  detectVscodeExtensionBackend,
  analyzeAgyCli,
  applyAgyCliUnlock,
  restoreAgyCliBackup,
} = require('../payload/dist/meter-cli-unlock');

const DEFAULT_TASK_NAME = 'AntigravityHakimiAutoPatch';

function discoverAllTargets(options = {}) {
  const targets = [];
  const seen = new Set();
  const push = (kind, info) => {
    if (!info || !info.found || !info.realPath) return;
    const key = info.realPath.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    targets.push({ kind, binaryPath: info.binaryPath, realPath: info.realPath });
  };

  if (options.binaryPath) {
    push('explicit', { found: true, binaryPath: options.binaryPath, realPath: path.resolve(options.binaryPath) });
    return targets;
  }

  if (!options.noCli) {
    push('agy-cli', detectAgyCliBinary(options));
  }
  if (!options.noVscode) {
    push('vscode-backend', detectVscodeExtensionBackend(options));
  }
  return targets;
}

function runStatus(options = {}) {
  const targets = discoverAllTargets(options);
  const results = targets.map((t) => ({
    kind: t.kind,
    ...analyzeAgyCli(t.realPath, options),
  }));
  const allPatched = results.length > 0 && results.every((r) => r.ok && r.status === 'patched');
  return { ok: allPatched, count: results.length, targets: results };
}

function runPatch(options = {}) {
  const targets = discoverAllTargets(options);
  const results = targets.map((t) => ({
    kind: t.kind,
    ...applyAgyCliUnlock({ ...options, binaryPath: t.realPath }),
  }));
  const allOk = results.length > 0 && results.every((r) => r.ok);
  return { ok: allOk, count: results.length, targets: results };
}

function runRestore(options = {}) {
  return restoreAgyCliBackup(options);
}

function installScheduledTask(options = {}) {
  const taskName = options.taskName || DEFAULT_TASK_NAME;
  const interval = Math.max(1, Math.min(1439, Number.parseInt(options.intervalMinutes || 10, 10) || 10));
  const scriptPath = path.resolve(__filename);
  const nodeBin = process.execPath;
  const cmd = `"${nodeBin}" "${scriptPath}" patch --quiet`;

  if (options.dryRun) {
    return { ok: true, dryRun: true, taskName, intervalMinutes: interval, command: cmd };
  }
  if (process.platform !== 'win32') {
    return { ok: false, error: 'schtasks.exe 仅支持 Windows 平台' };
  }

  const res = spawnSync(
    'schtasks.exe',
    ['/Create', '/F', '/SC', 'MINUTE', '/MO', String(interval), '/TN', taskName, '/TR', cmd],
    { encoding: 'utf8', windowsHide: true }
  );
  if (res.error || res.status !== 0) {
    return { ok: false, error: (res.stderr || res.error?.message || 'schtasks /Create failed').trim() };
  }
  return { ok: true, taskName, intervalMinutes: interval, command: cmd };
}

function queryScheduledTask(options = {}) {
  const taskName = options.taskName || DEFAULT_TASK_NAME;
  if (process.platform !== 'win32') return { ok: false, installed: false, error: '仅支持 Windows' };
  const res = spawnSync('schtasks.exe', ['/Query', '/TN', taskName, '/FO', 'LIST'], {
    encoding: 'utf8',
    windowsHide: true,
  });
  return {
    ok: res.status === 0,
    installed: res.status === 0,
    taskName,
    output: String(res.stdout || '').trim(),
  };
}

function uninstallScheduledTask(options = {}) {
  const taskName = options.taskName || DEFAULT_TASK_NAME;
  if (process.platform !== 'win32') return { ok: false, error: '仅支持 Windows' };
  const res = spawnSync('schtasks.exe', ['/Delete', '/F', '/TN', taskName], {
    encoding: 'utf8',
    windowsHide: true,
  });
  return { ok: res.status === 0, taskName, error: res.status === 0 ? null : String(res.stderr || '').trim() };
}

function parseCliArgs(argv) {
  const cmd = argv[0] && !argv[0].startsWith('-') ? argv[0] : 'status';
  const opts = { cmd, dryRun: false, force: false, quiet: false, json: false, noCli: false, noVscode: false };
  for (let i = argv[0] === cmd ? 1 : 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--force') opts.force = true;
    else if (a === '--quiet') opts.quiet = true;
    else if (a === '--json') opts.json = true;
    else if (a === '--no-cli') opts.noCli = true;
    else if (a === '--no-vscode') opts.noVscode = true;
    else if (a === '--binary' && argv[i + 1]) opts.binaryPath = argv[++i];
    else if (a === '--interval-minutes' && argv[i + 1]) opts.intervalMinutes = Number(argv[++i]);
    else if (a === '--task-name' && argv[i + 1]) opts.taskName = argv[++i];
  }
  return opts;
}

if (require.main === module) {
  const opts = parseCliArgs(process.argv.slice(2));
  let res;
  if (opts.cmd === 'status') res = runStatus(opts);
  else if (opts.cmd === 'patch') res = runPatch(opts);
  else if (opts.cmd === 'restore') res = runRestore(opts);
  else if (opts.cmd === 'install-task') res = installScheduledTask(opts);
  else if (opts.cmd === 'task-status') res = queryScheduledTask(opts);
  else if (opts.cmd === 'uninstall-task') res = uninstallScheduledTask(opts);
  else {
    console.error(`Unknown command: ${opts.cmd}`);
    process.exit(2);
  }

  if (!opts.quiet) {
    console.log(JSON.stringify(res, null, 2));
  }
  process.exit(res.ok ? 0 : 1);
}

module.exports = {
  DEFAULT_TASK_NAME,
  discoverAllTargets,
  runStatus,
  runPatch,
  runRestore,
  installScheduledTask,
  queryScheduledTask,
  uninstallScheduledTask,
};
