#!/usr/bin/env node
'use strict';

/**
 * Read-only health diagnostic tool for 哈基米 (Windows).
 * Checks:
 * - Official Antigravity isolation & read-only status
 * - Semantic version sync between official Antigravity and 哈基米
 * - ASAR header SHA-256 & injected module readiness (meter, chinese, markdownFix, ssh, updater, sleepBlocker)
 * - Electron FuseV1 `EnableEmbeddedAsarIntegrityValidation` state on `Antigravity.exe`
 * - PE64 region unlock status of `language_server`
 * - `agy.exe` CLI & VSCode extension backend status
 */

const fs = require('fs');
const path = require('path');
const {
  getHakimiAppPath,
  findOfficialWindowsInstallDir,
  isOfficialAntigravityPath,
  computeAsarHeaderSha256,
} = require('../payload/dist/asar-engine');
const { inspectDiskModules, checkAppVersionSync } = require('../payload/dist/modules-config');
const { inspectElectronFuses } = require('../payload/dist/pe-utils');
const { findLanguageServerInAppDir, analyzeRegionUnlock } = require('../payload/dist/meter-region-unlock');
const { analyzeAgyCli, detectVscodeExtensionBackend } = require('../payload/dist/meter-cli-unlock');
const { readBuildMeta } = require('../payload/dist/hakimi-builder');

function runDoctor(options = {}) {
  const appDir = options.appDir ? path.resolve(String(options.appDir)) : getHakimiAppPath();
  const officialDir = options.officialDir || findOfficialWindowsInstallDir();
  const exists = fs.existsSync(appDir);
  const asarPath = path.join(appDir, 'resources', 'app.asar');
  const exePath = path.join(appDir, 'Antigravity.exe');
  const buildMeta = exists ? readBuildMeta(appDir) : null;

  let asarSha256 = null;
  let modules = null;
  if (exists && fs.existsSync(asarPath)) {
    try { asarSha256 = computeAsarHeaderSha256(asarPath); } catch {}
    modules = inspectDiskModules(asarPath);
  }

  let fuses = null;
  if (exists && fs.existsSync(exePath)) {
    try { fuses = inspectElectronFuses(fs.readFileSync(exePath)); } catch {}
  }

  const lsPath = exists ? findLanguageServerInAppDir(appDir) : null;
  const regionUnlock = lsPath ? analyzeRegionUnlock(lsPath) : { ok: false, status: 'missing', binaryPath: null };
  const versionSync = checkAppVersionSync({ officialDir, hakimiDir: appDir });
  const cliStatus = analyzeAgyCli(null, options);
  const vscodeDetected = detectVscodeExtensionBackend(options);
  const vscodeStatus = vscodeDetected.found ? analyzeAgyCli(vscodeDetected.realPath, options) : { ok: true, found: false };

  const issues = [];
  if (isOfficialAntigravityPath(appDir)) {
    issues.push(`Target appDir resolves to official Antigravity path: ${appDir}`);
  }
  if (!exists && !options.allowMissing) {
    issues.push(`哈基米 (Windows) 尚未安装于: ${appDir}`);
  }
  if (exists && (!modules || !modules.meterReady || !modules.chineseReady || !modules.markdownFixReady)) {
    issues.push('app.asar 注入模块不完整');
  }
  if (exists && fuses && fuses.found && fuses.values?.EnableEmbeddedAsarIntegrityValidation === true) {
    issues.push('Antigravity.exe 的 EnableEmbeddedAsarIntegrityValidation Fuse 仍处于开启状态');
  }
  const allowMissingGate =
    Boolean(options.allowMissingGate) ||
    buildMeta?.regionUnlockStatus === 'skipped_missing_gate';
  if (exists && lsPath && !allowMissingGate && (!regionUnlock.ok || regionUnlock.status !== 'patched')) {
    issues.push(`language_server 地区解锁状态异常: ${regionUnlock.status}`);
  }
  if (versionSync.outdated) {
    issues.push(`官方版本 (${versionSync.officialVersion}) 高于当前哈基米 (${versionSync.hakimiVersion})，建议重新构建升级`);
  }

  return {
    ok: issues.length === 0,
    platform: process.platform,
    arch: process.arch,
    appDir,
    appExists: exists,
    officialDir,
    buildMeta,
    versionSync,
    asarSha256,
    modules,
    fuses,
    regionUnlock,
    cliStatus,
    vscodeStatus,
    issues,
  };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const opts = {
    json: args.includes('--json'),
    allowMissing: args.includes('--allow-missing'),
    allowMissingGate: args.includes('--allow-missing-gate'),
  };
  const appIdx = args.indexOf('--app');
  if (appIdx >= 0 && args[appIdx + 1]) opts.appDir = args[appIdx + 1];

  const report = runDoctor(opts);
  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log('=== 哈基米 (Windows) 健康诊断 ===');
    console.log(`安装目录: ${report.appDir} (${report.appExists ? '已安装' : '未安装'})`);
    console.log(`官方只读源: ${report.officialDir || '未检测到'}`);
    console.log(`版本同步: official=${report.versionSync.officialVersion || 'n/a'} hakimi=${report.versionSync.hakimiVersion || 'n/a'} outdated=${report.versionSync.outdated} ahead=${report.versionSync.hakimiAhead}`);
    if (report.modules) {
      console.log(`ASAR 模块: meter=${report.modules.meterReady} chinese=${report.modules.chineseReady} markdownFix=${report.modules.markdownFixReady} ssh=${report.modules.sshReady} updater=${report.modules.updaterReady}`);
    }
    console.log(`语言服务解锁: status=${report.regionUnlock.status} arch=${report.regionUnlock.arch || 'n/a'}`);
    console.log(`agy.exe CLI: found=${report.cliStatus.found} status=${report.cliStatus.status || 'n/a'}`);
    if (report.issues.length > 0) {
      console.log('\n发现以下问题:');
      for (const issue of report.issues) console.log(`  - ${issue}`);
    } else {
      console.log('\n状态正常 (OK)');
    }
  }
  process.exit(report.ok ? 0 : 1);
}

module.exports = { runDoctor };
