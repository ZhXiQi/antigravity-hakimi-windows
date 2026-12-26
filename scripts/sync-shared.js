#!/usr/bin/env node
'use strict';

/**
 * Syncs cross-platform shared runtime modules from parent `antigravity-hakimi`
 * repository into `windows/payload/dist/`.
 *
 * When `windows/` is extracted as a standalone repository (parent `../payload/dist`
 * does not exist), running with `--allow-standalone` verifies that all required
 * shared files are already present locally and exits 0.
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const WIN_ROOT = path.resolve(__dirname, '..');
const WIN_PAYLOAD_DIST = path.join(WIN_ROOT, 'payload', 'dist');
const DEFAULT_PARENT_ROOT = path.resolve(WIN_ROOT, '..');
const UPSTREAM_SYNC_PATH = path.join(WIN_ROOT, 'upstream-sync.json');

const SHARED_FILES = [
  'binary-utils.js',
  'hakimi-deep-link.js',
  'hakimi-local-window-restore.js',
  'hakimi-native-edit.js',
  'hakimi-network.js',
  'hakimi-power-save.js',
  'hakimi-ssd-mitigation.js',
  'local-api.js',
  'meter-collector.js',
  'meter-core.js',
  'meter-main.js',
  'meter-quota-cycle.js',
  'meter-renderer.js',
  'meter-ssh.js',
  'meter-storage.js',
  'modular-installer.js',
  'region-unlock-core.py',
];

/**
 * Adapt compiled meter-renderer.js for Windows shell languages & UI labels
 * without modifying the upstream macOS renderer source or introducing any
 * forbidden/excluded symbols.
 */
function adaptRendererForWindows(src) {
  let out = String(src || '');

  // 1. Extend recognized shell code-block languages to include Windows PowerShell / CMD / Batch
  const shellLangAnchor = "'bash', 'sh', 'zsh', 'shell', 'shellscript', 'shell-session', 'console', 'terminal'";
  if (out.includes(shellLangAnchor) && !out.includes("'powershell'")) {
    out = out.replace(
      shellLangAnchor,
      `${shellLangAnchor}, 'powershell', 'pwsh', 'ps1', 'cmd', 'bat', 'batch'`
    );
  }

  // 2. Adapt macOS-specific user-facing labels to Windows equivalents
  const labelReplacements = [
    ['在 Finder 中显示', '在资源管理器中显示'],
    ['在 Finder 中顯示', '在檔案總管中顯示'],
    ['Reveal in Finder', 'Reveal in Explorer'],
    ["'fileMenu.finder': { 'zh-CN': 'Finder', 'zh-TW': 'Finder', en: 'Finder' }", "'fileMenu.finder': { 'zh-CN': '文件资源管理器', 'zh-TW': '檔案總管', en: 'Explorer' }"],
    ['macOS 系统钥匙串', 'Windows 凭据管理器'],
    ['macOS 系統鑰匙圈', 'Windows 認證管理員'],
    ['macOS Keychain', 'Windows Credential Manager'],
    ['macOS 钥匙串', 'Windows 凭据管理器'],
    ['macOS 鑰匙圈', 'Windows 認證管理員'],
    ['macOS 圆角留白遮罩', 'Windows 图标圆角遮罩'],
    ['macOS 圓角留白遮罩', 'Windows 圖示圓角遮罩'],
    ['自动添加 macOS 圆角', '自动添加圆角'],
    ['從 Finder 拖入', '从资源管理器拖入'],
    ['从 Finder 直接拖入', '从资源管理器直接拖入'],
    ['哈基米.app', '哈基米 (Windows)'],
  ];
  for (const [from, to] of labelReplacements) {
    if (out.includes(from)) {
      out = out.split(from).join(to);
    }
  }

  return out;
}

function readUpstreamSyncMeta() {
  try {
    if (fs.existsSync(UPSTREAM_SYNC_PATH)) {
      return JSON.parse(fs.readFileSync(UPSTREAM_SYNC_PATH, 'utf8'));
    }
  } catch {}
  return null;
}

function inspectUpstreamGit(upstreamRoot, prevCommit) {
  const headRes = spawnSync('git', ['-C', upstreamRoot, 'log', '-1', '--format=%H|%h|%ci|%s'], {
    encoding: 'utf8',
    windowsHide: true,
  });
  if (headRes.error || headRes.status !== 0) return null;
  const parts = String(headRes.stdout || '').trim().split('|');
  if (parts.length < 4) return null;
  const [sha, shortSha, date, ...subjectParts] = parts;
  const info = { sha, shortSha, date, subject: subjectParts.join('|'), newCommits: [] };

  if (prevCommit && prevCommit !== sha) {
    const logRes = spawnSync('git', ['-C', upstreamRoot, 'log', '--oneline', `${prevCommit}..${sha}`], {
      encoding: 'utf8',
      windowsHide: true,
    });
    if (!logRes.error && logRes.status === 0) {
      info.newCommits = String(logRes.stdout || '')
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
    }
  }
  return info;
}

function syncShared(options = {}) {
  const allowStandalone = Boolean(options.allowStandalone);
  const checkOnly = Boolean(options.checkOnly);
  const upstreamRoot = options.upstreamDir ? path.resolve(String(options.upstreamDir)) : DEFAULT_PARENT_ROOT;
  const upstreamPayloadDist = path.join(upstreamRoot, 'payload', 'dist');
  const parentExists = fs.existsSync(upstreamPayloadDist);

  if (!parentExists) {
    const missing = SHARED_FILES.filter(
      (rel) => !fs.existsSync(path.join(WIN_PAYLOAD_DIST, rel))
    );
    if (missing.length > 0) {
      throw new Error(`Standalone mode missing required shared files: ${missing.join(', ')}`);
    }
    if (!allowStandalone) {
      throw new Error(`Upstream payload/dist not found at ${upstreamPayloadDist} (pass --upstream <dir>)`);
    }
    return { ok: true, mode: 'standalone', synced: 0, checked: SHARED_FILES.length };
  }

  let updated = 0;
  const drifted = [];

  for (const rel of SHARED_FILES) {
    const srcPath = path.join(upstreamPayloadDist, rel);
    const destPath = path.join(WIN_PAYLOAD_DIST, rel);
    if (!fs.existsSync(srcPath)) {
      throw new Error(`Missing upstream shared file: ${srcPath}`);
    }
    let nextBuf;
    if (rel === 'meter-renderer.js') {
      const adapted = adaptRendererForWindows(fs.readFileSync(srcPath, 'utf8'));
      nextBuf = Buffer.from(adapted, 'utf8');
    } else {
      nextBuf = fs.readFileSync(srcPath);
    }

    const curBuf = fs.existsSync(destPath) ? fs.readFileSync(destPath) : null;
    if (!curBuf || !curBuf.equals(nextBuf)) {
      drifted.push(rel);
      if (!checkOnly) {
        fs.mkdirSync(path.dirname(destPath), { recursive: true });
        fs.writeFileSync(destPath, nextBuf);
        updated++;
      }
    }
  }

  if (checkOnly && drifted.length > 0) {
    throw new Error(`Shared files out of sync with upstream repo: ${drifted.join(', ')}`);
  }

  const prevMeta = readUpstreamSyncMeta();
  const gitInfo = inspectUpstreamGit(upstreamRoot, prevMeta?.baseCommit);
  if (!checkOnly && gitInfo && options.updateMeta !== false) {
    const nextMeta = {
      upstreamRepo: prevMeta?.upstreamRepo || 'https://github.com/cli117/antigravity-hakimi.git',
      upstreamBranch: prevMeta?.upstreamBranch || 'main',
      baseCommit: gitInfo.sha,
      baseCommitShort: gitInfo.shortSha,
      baseCommitDate: gitInfo.date,
      baseCommitSubject: gitInfo.subject,
      syncedAt: new Date().toISOString(),
    };
    fs.writeFileSync(UPSTREAM_SYNC_PATH, JSON.stringify(nextMeta, null, 2) + '\n', 'utf8');
  }

  return {
    ok: true,
    mode: 'synced',
    updated,
    checked: SHARED_FILES.length,
    drifted,
    upstreamCommit: gitInfo?.shortSha || null,
    newCommits: gitInfo?.newCommits || [],
  };
}

if (require.main === module) {
  const argv = process.argv.slice(2);
  const args = new Set(argv);
  const upIdx = argv.indexOf('--upstream');
  const upstreamDir = upIdx >= 0 && argv[upIdx + 1] ? argv[upIdx + 1] : null;
  try {
    const res = syncShared({
      allowStandalone: args.has('--allow-standalone'),
      checkOnly: args.has('--check'),
      upstreamDir,
      updateMeta: !args.has('--no-update-meta'),
    });
    if (!args.has('--quiet')) {
      console.log(`[sync-shared] mode=${res.mode} updated=${res.updated || 0} total=${res.checked}${res.upstreamCommit ? ` upstream=${res.upstreamCommit}` : ''}`);
      if (res.newCommits && res.newCommits.length > 0) {
        console.log(`[sync-shared] ${res.newCommits.length} new upstream commit(s) since previous sync:`);
        for (const line of res.newCommits) console.log(`  - ${line}`);
      }
    }
  } catch (err) {
    console.error(`[sync-shared] ERROR: ${err.message}`);
    process.exit(1);
  }
}

module.exports = {
  SHARED_FILES,
  UPSTREAM_SYNC_PATH,
  readUpstreamSyncMeta,
  adaptRendererForWindows,
  syncShared,
};
