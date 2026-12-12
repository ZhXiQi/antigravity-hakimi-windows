'use strict';

/**
 * Windows `agy.exe` CLI & VSCode extension backend (`~/.gemini/bin/agy.exe`)
 * adaptive PE64 (`x86-64` & `arm64`) region unlock module.
 *
 * - Auto-discovers `agy.exe` in common user install paths and `%PATH%`
 *   while strictly ignoring official desktop Antigravity installation paths.
 * - Creates SHA-256 verified backups in `%LOCALAPPDATA%\AntigravityContextMeter\cli-backups`
 *   before patching, and supports safe restore.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  getStateDir,
  assertNotOfficialAntigravityApp,
  isOfficialAntigravityPath,
  writeAtomicBuffer,
} = require('./asar-engine');
const { sha256Buffer } = require('./binary-utils');
const { isPe64File } = require('./pe-utils');
const { analyzePeRegionUnlock } = require('./meter-region-unlock');

const BACKUP_MANIFEST_NAME = 'cli-backups-manifest.json';

function getCliBackupDir(options = {}) {
  const base = options.stateDir ? path.resolve(String(options.stateDir)) : getStateDir();
  return path.join(base, 'cli-backups');
}

function loadBackupManifest(backupDir) {
  const manifestPath = path.join(backupDir, BACKUP_MANIFEST_NAME);
  try {
    if (fs.existsSync(manifestPath)) {
      const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      if (parsed && typeof parsed === 'object' && parsed.entries) return parsed;
    }
  } catch {}
  return { version: 1, entries: {} };
}

function saveBackupManifest(backupDir, manifest) {
  fs.mkdirSync(backupDir, { recursive: true });
  const manifestPath = path.join(backupDir, BACKUP_MANIFEST_NAME);
  writeAtomicBuffer(manifestPath, Buffer.from(JSON.stringify(manifest, null, 2) + '\n', 'utf8'));
}

/**
 * Detect Windows `agy.exe` CLI PE64 binary while strictly excluding official Antigravity paths.
 */
function detectAgyCliBinary(options = {}) {
  const home = options.homeDir || os.homedir();
  const env = options.env || process.env;
  const localAppData = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const candidates = [];
  const push = (p) => {
    if (!p || typeof p !== 'string') return;
    const resolved = path.resolve(p);
    if (!candidates.includes(resolved)) candidates.push(resolved);
  };

  if (options.binaryPath) {
    push(options.binaryPath);
  } else if (Array.isArray(options.searchPaths)) {
    for (const sp of options.searchPaths) push(sp);
  } else {
    if (env.AGY_CLI_BIN) push(env.AGY_CLI_BIN);
    push(path.join(home, '.local', 'bin', 'agy.exe'));
    push(path.join(home, '.antigravity', 'antigravity', 'bin', 'agy.exe'));
    push(path.join(home, '.antigravity', 'bin', 'agy.exe'));
    push(path.join(home, 'bin', 'agy.exe'));
    push(path.join(localAppData, 'Programs', 'agy', 'agy.exe'));
    push(path.join(localAppData, 'Microsoft', 'WinGet', 'Links', 'agy.exe'));
    push(path.join(home, 'scoop', 'shims', 'agy.exe'));

    if (!options.homeDir) {
      const pathDirs = String(env.PATH || '').split(path.delimiter).filter(Boolean);
      for (const dir of pathDirs) {
        push(path.join(dir, 'agy.exe'));
      }
    }
  }

  let binaryPath = null;
  let realPath = null;

  for (const cand of candidates) {
    if (!fs.existsSync(cand)) continue;
    let resolvedReal;
    try {
      resolvedReal = fs.realpathSync(cand);
    } catch {
      continue;
    }

    if (isOfficialAntigravityPath(resolvedReal)) {
      if (!options.binaryPath) continue;
      binaryPath = cand;
      realPath = resolvedReal;
      break;
    }

    if (!isPe64File(resolvedReal)) continue;

    binaryPath = cand;
    realPath = resolvedReal;
    break;
  }

  return {
    found: Boolean(binaryPath),
    binaryPath,
    realPath,
    candidatesChecked: candidates.length,
  };
}

/**
 * Detect Windows Google Antigravity VSCode extension backend (`~/.gemini/bin/agy.exe`).
 */
function detectVscodeExtensionBackend(options = {}) {
  const home = options.homeDir || os.homedir();
  const target = options.binaryPath
    ? path.resolve(String(options.binaryPath))
    : path.join(home, '.gemini', 'bin', 'agy.exe');

  if (!fs.existsSync(target)) {
    return { found: false, binaryPath: target, realPath: null };
  }
  let realPath = target;
  try {
    realPath = fs.realpathSync(target);
  } catch {}

  if (!isPe64File(realPath)) {
    return {
      found: false,
      binaryPath: target,
      realPath,
      error: `目标文件不是有效的 64 位 Windows PE 可执行文件: ${realPath}`,
    };
  }
  return { found: true, binaryPath: target, realPath };
}

function analyzeAgyCli(explicitPath = null, options = {}) {
  const detected = detectAgyCliBinary({
    ...options,
    binaryPath: explicitPath || options.binaryPath || null,
  });

  if (!detected.found) {
    return {
      ok: true,
      found: false,
      status: 'not_found',
      platform: 'win32',
      message: '未检测到本机 agy.exe CLI 可执行文件',
    };
  }

  if (isOfficialAntigravityPath(detected.realPath)) {
    return {
      ok: false,
      found: true,
      status: 'blocked_official',
      binaryPath: detected.binaryPath,
      realPath: detected.realPath,
      error: `拒绝检测或修改官方 Antigravity 路径: ${detected.realPath}`,
    };
  }

  const buf = fs.readFileSync(detected.realPath);
  const analysis = analyzePeRegionUnlock(buf);
  return {
    ok: analysis.ok,
    found: true,
    platform: 'win32',
    binaryPath: detected.binaryPath,
    realPath: detected.realPath,
    sha256: sha256Buffer(buf),
    arch: analysis.arch || null,
    status: analysis.status,
    fnName: analysis.fnName || null,
    branchOffset: analysis.branchOffset ?? null,
    branchLength: analysis.branchLength ?? null,
    error: analysis.error || null,
  };
}

function applyAgyCliUnlock(options = {}) {
  const detected = detectAgyCliBinary(options);
  if (!detected.found) {
    return {
      ok: false,
      found: false,
      status: 'not_found',
      error: '未找到本机 agy.exe CLI（可通过 --binary 或 AGY_CLI_BIN 指定路径）',
    };
  }

  const targetPath = detected.realPath;
  assertNotOfficialAntigravityApp(targetPath, 'unlock agy.exe CLI');

  const buf = fs.readFileSync(targetPath);
  const beforeSha = sha256Buffer(buf);
  const analysis = analyzePeRegionUnlock(buf);

  if (!analysis.ok) {
    return {
      ok: false,
      found: true,
      status: analysis.status || 'failed',
      binaryPath: detected.binaryPath,
      realPath: targetPath,
      error: analysis.error || '分析 agy.exe 失败',
    };
  }

  if (analysis.status === 'patched') {
    return {
      ok: true,
      found: true,
      changed: false,
      status: 'already_patched',
      arch: analysis.arch,
      fnName: analysis.fnName,
      binaryPath: detected.binaryPath,
      realPath: targetPath,
      sha256: beforeSha,
    };
  }

  if (options.dryRun) {
    return {
      ok: true,
      found: true,
      changed: false,
      dryRun: true,
      status: 'would_patch',
      arch: analysis.arch,
      fnName: analysis.fnName,
      branchOffset: analysis.branchOffset,
      branchLength: analysis.branchLength,
      binaryPath: detected.binaryPath,
      realPath: targetPath,
      beforeSha256: beforeSha,
    };
  }

  const nextBuf = Buffer.from(buf);
  analysis.patchedBytes.copy(nextBuf, analysis.branchOffset);
  const verify = analyzePeRegionUnlock(nextBuf);
  if (!verify.ok || verify.status !== 'patched') {
    return {
      ok: false,
      found: true,
      status: 'verify_failed',
      binaryPath: detected.binaryPath,
      realPath: targetPath,
      error: `补丁后自检失败: ${verify.error || verify.status}`,
    };
  }

  // Create backup before mutating
  let backupPath = null;
  if (options.backup !== false) {
    const backupDir = getCliBackupDir(options);
    fs.mkdirSync(backupDir, { recursive: true });
    const baseName = path.basename(targetPath);
    backupPath = path.join(backupDir, `${baseName}.${beforeSha.slice(0, 12)}.orig`);
    if (!fs.existsSync(backupPath)) {
      fs.writeFileSync(backupPath, buf);
    }
    const manifest = loadBackupManifest(backupDir);
    const afterSha = sha256Buffer(nextBuf);
    manifest.entries[targetPath.toLowerCase()] = {
      targetPath,
      backupPath,
      origSha256: beforeSha,
      patchedSha256: afterSha,
      arch: analysis.arch,
      fnName: analysis.fnName,
      patchedAt: new Date().toISOString(),
    };
    saveBackupManifest(backupDir, manifest);
  }

  try {
    writeAtomicBuffer(targetPath, nextBuf);
  } catch (err) {
    if (err && (err.code === 'EBUSY' || err.code === 'EPERM' || err.code === 'EACCES')) {
      return {
        ok: false,
        found: true,
        status: 'file_locked',
        binaryPath: detected.binaryPath,
        realPath: targetPath,
        error: `目标文件正被占用（请先关闭正在运行的 agy.exe 进程后重试）: ${err.message}`,
      };
    }
    throw err;
  }

  return {
    ok: true,
    found: true,
    changed: true,
    status: 'patched',
    arch: analysis.arch,
    fnName: analysis.fnName,
    branchOffset: analysis.branchOffset,
    branchLength: analysis.branchLength,
    binaryPath: detected.binaryPath,
    realPath: targetPath,
    backupPath,
    beforeSha256: beforeSha,
    afterSha256: sha256Buffer(nextBuf),
  };
}

function restoreAgyCliBackup(options = {}) {
  const backupDir = getCliBackupDir(options);
  const manifest = loadBackupManifest(backupDir);
  const entries = Object.values(manifest.entries || {});
  const targetFilter = options.binaryPath ? path.resolve(String(options.binaryPath)).toLowerCase() : null;
  const matched = targetFilter
    ? entries.filter((e) => e.targetPath.toLowerCase() === targetFilter)
    : entries;

  if (matched.length === 0) {
    return { ok: false, restored: [], skipped: [], error: '未找到可还原的 agy.exe 备份记录' };
  }

  const restored = [];
  const skipped = [];
  for (const entry of matched) {
    assertNotOfficialAntigravityApp(entry.targetPath, 'restore agy.exe backup');
    if (!fs.existsSync(entry.backupPath)) {
      skipped.push({ targetPath: entry.targetPath, reason: 'backup_missing' });
      continue;
    }
    if (fs.existsSync(entry.targetPath) && !options.force) {
      const curSha = sha256Buffer(fs.readFileSync(entry.targetPath));
      if (curSha === entry.origSha256) {
        skipped.push({ targetPath: entry.targetPath, reason: 'already_original' });
        continue;
      }
      if (curSha !== entry.patchedSha256) {
        skipped.push({
          targetPath: entry.targetPath,
          reason: 'sha_mismatch_updated_externally',
        });
        continue;
      }
    }
    const origBuf = fs.readFileSync(entry.backupPath);
    writeAtomicBuffer(entry.targetPath, origBuf);
    restored.push({ targetPath: entry.targetPath, backupPath: entry.backupPath });
  }

  return { ok: true, restored, skipped };
}

module.exports = {
  BACKUP_MANIFEST_NAME,
  getCliBackupDir,
  detectAgyCliBinary,
  detectVscodeExtensionBackend,
  analyzeAgyCli,
  applyAgyCliUnlock,
  restoreAgyCliBackup,
};
