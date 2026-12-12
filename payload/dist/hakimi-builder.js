'use strict';

/**
 * Shared Windows official-feed fetcher (`latest.yml`), GitHub main patcher commit
 * tracker (zero `api.github.com` calls), single-slot clean-base cache manager,
 * and isolated sandbox stage-builder for 哈基米 (Windows).
 */

const crypto = require('crypto');
const fs = require('fs');
const https = require('https');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const asarEngine = require('./asar-engine');
const { packHakimiAsar } = require('./hakimi-asar-packer');
const { findLanguageServerInAppDir, applyRegionUnlock } = require('./meter-region-unlock');
const { syncExeAsarIntegrity } = require('./pe-utils');
const { verifyAuthenticodeSignature } = require('./hakimi-codesign');

const DEFAULT_OFFICIAL_FEED_URL =
  'https://antigravity-hub-auto-updater-974169037036.us-central1.run.app/manifest/';
const GITHUB_OWNER = 'ZhXiQi';
const GITHUB_REPO = 'antigravity-hakimi-windows';
const GITHUB_BRANCH = 'main';
const BUILD_META_FILENAME = 'hakimi-build-meta.json';
const UPDATER_STATE_FILENAME = 'state.json';
const SHA40_RE = /^[0-9a-f]{40}$/i;
const DEFAULT_HTTP_TIMEOUT_MS = 30000;

function getUpdaterPaths(options = {}) {
  const stateDir = options.stateDir ? path.resolve(String(options.stateDir)) : asarEngine.getStateDir();
  const updaterDir = path.join(stateDir, 'updater');
  return {
    stateDir,
    updaterDir,
    cleanBaseDir: path.join(updaterDir, 'clean-base'),
    stagingDir: path.join(updaterDir, 'staging'),
    tmpDir: path.join(updaterDir, 'tmp'),
    statePath: path.join(updaterDir, UPDATER_STATE_FILENAME),
  };
}

function compareSemver(a, b) {
  const parse = (raw) => {
    const clean = String(raw || '').trim().replace(/^v/i, '');
    if (!clean) return { nums: [], pre: '' };
    const [core, ...preParts] = clean.split('-');
    const nums = core.split('.').map((n) => {
      const v = Number.parseInt(n, 10);
      return Number.isFinite(v) ? v : 0;
    });
    return { nums, pre: preParts.join('-') };
  };
  const pa = parse(a);
  const pb = parse(b);
  const len = Math.max(pa.nums.length, pb.nums.length);
  for (let i = 0; i < len; i++) {
    const na = pa.nums[i] || 0;
    const nb = pb.nums[i] || 0;
    if (na !== nb) return na > nb ? 1 : -1;
  }
  if (pa.pre === pb.pre) return 0;
  if (!pa.pre && pb.pre) return 1;
  if (pa.pre && !pb.pre) return -1;
  return pa.pre > pb.pre ? 1 : -1;
}

function isAllowedOfficialUrl(rawUrl, feedUrl = DEFAULT_OFFICIAL_FEED_URL) {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase();
    if (
      host === 'storage.googleapis.com' ||
      host.endsWith('.googleapis.com') ||
      host.endsWith('.run.app') ||
      host.endsWith('.google.com')
    ) {
      return true;
    }
    try {
      const feedHost = new URL(feedUrl).hostname.toLowerCase();
      if (host === feedHost) return true;
    } catch {}
    return false;
  } catch {
    return false;
  }
}

function isAllowedGithubUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase();
    return host === 'github.com' || host === 'codeload.github.com';
  } catch {
    return false;
  }
}

function stripYamlScalar(raw) {
  let v = String(raw || '').trim();
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
    v = v.slice(1, -1);
  }
  return v.trim();
}

function parseAppUpdateYml(ymlText) {
  const out = { provider: 'generic', url: '', updaterCacheDirName: 'antigravity-updater' };
  for (const rawLine of String(ymlText || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    const val = stripYamlScalar(line.slice(idx + 1));
    if (key === 'provider') out.provider = val;
    else if (key === 'url') out.url = val;
    else if (key === 'updaterCacheDirName') out.updaterCacheDirName = val;
  }
  return out;
}

/**
 * Parse electron-builder Windows `latest.yml` manifest.
 */
function parseLatestWinYml(ymlText) {
  const result = { version: '', path: '', sha512: '', releaseDate: '', files: [] };
  let inFiles = false;
  let currentFile = null;

  for (const rawLine of String(ymlText || '').split(/\r?\n/)) {
    if (!rawLine.trim() || rawLine.trim().startsWith('#')) continue;
    const indent = rawLine.match(/^(\s*)/)[1].length;
    const trimmed = rawLine.trim();

    if (indent === 0) {
      inFiles = false;
      currentFile = null;
      const idx = trimmed.indexOf(':');
      if (idx <= 0) continue;
      const key = trimmed.slice(0, idx).trim();
      const val = stripYamlScalar(trimmed.slice(idx + 1));
      if (key === 'files') inFiles = true;
      else if (key === 'version') result.version = val;
      else if (key === 'path') result.path = val;
      else if (key === 'sha512') result.sha512 = val;
      else if (key === 'releaseDate') result.releaseDate = val;
      continue;
    }

    if (inFiles) {
      if (trimmed.startsWith('- ')) {
        currentFile = {};
        result.files.push(currentFile);
        const rest = trimmed.slice(2).trim();
        const idx = rest.indexOf(':');
        if (idx > 0) {
          const k = rest.slice(0, idx).trim();
          const v = stripYamlScalar(rest.slice(idx + 1));
          currentFile[k] = k === 'size' ? Number(v) : v;
        }
      } else if (currentFile) {
        const idx = trimmed.indexOf(':');
        if (idx > 0) {
          const k = trimmed.slice(0, idx).trim();
          const v = stripYamlScalar(trimmed.slice(idx + 1));
          currentFile[k] = k === 'size' ? Number(v) : v;
        }
      }
    }
  }
  return result;
}

function selectWinPackageFromManifest(manifest, feedUrl) {
  const files = Array.isArray(manifest?.files) ? manifest.files : [];
  const chosen =
    files.find((f) => f && typeof f.url === 'string' && /\.(?:zip|exe)(?:$|\?)/i.test(f.url)) ||
    (manifest?.path ? { url: manifest.path, sha512: manifest.sha512 || '', size: 0 } : null);

  if (!chosen || !chosen.url) {
    throw new Error('官方 Windows 更新清单中未找到安装包条目');
  }
  const base = feedUrl.endsWith('/') ? feedUrl : `${feedUrl}/`;
  const downloadUrl = /^https?:\/\//i.test(chosen.url)
    ? chosen.url
    : new URL(chosen.url.replace(/^\/+/, ''), base).toString();

  if (!isAllowedOfficialUrl(downloadUrl, feedUrl)) {
    throw new Error(`拦截非官方白名单下载地址: ${downloadUrl}`);
  }
  const sha512 = String(chosen.sha512 || manifest?.sha512 || '').trim();
  if (!sha512) {
    throw new Error('官方 Windows 更新清单缺少 SHA-512 校验摘要');
  }

  return {
    version: String(manifest.version || '').trim(),
    url: downloadUrl,
    sha512,
    size: Number.isFinite(chosen.size) ? chosen.size : 0,
    releaseDate: manifest.releaseDate || '',
  };
}

function verifyFileSha512Base64(filePath, expectedBase64) {
  const hash = crypto.createHash('sha512').update(fs.readFileSync(filePath)).digest('base64');
  return hash === String(expectedBase64 || '').trim();
}

function resolveOfficialFeedUrl(appDir) {
  const candidates = [];
  if (appDir) candidates.push(path.join(path.resolve(String(appDir)), 'resources', 'app-update.yml'));
  if (process.resourcesPath) candidates.push(path.join(process.resourcesPath, 'app-update.yml'));
  candidates.push(path.join(asarEngine.getHakimiAppPath(), 'resources', 'app-update.yml'));
  const officialDir = asarEngine.findOfficialWindowsInstallDir();
  if (officialDir) candidates.push(path.join(officialDir, 'resources', 'app-update.yml'));

  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) {
        const parsed = parseAppUpdateYml(fs.readFileSync(p, 'utf8'));
        if (parsed.url && isAllowedOfficialUrl(parsed.url, parsed.url)) {
          return parsed.url.endsWith('/') ? parsed.url : `${parsed.url}/`;
        }
      }
    } catch {}
  }
  return DEFAULT_OFFICIAL_FEED_URL;
}

function readBuildMeta(appDir) {
  const target = appDir ? path.resolve(String(appDir)) : asarEngine.getHakimiAppPath();
  const p = path.join(target, 'resources', BUILD_META_FILENAME);
  try {
    if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {}
  return null;
}

function writeBuildMeta(appDir, meta) {
  const target = path.resolve(String(appDir));
  asarEngine.assertNotOfficialAntigravityApp(target, 'write hakimi-build-meta.json');
  const p = path.join(target, 'resources', BUILD_META_FILENAME);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify({ ...meta, builtAt: new Date().toISOString() }, null, 2) + '\n', 'utf8');
  return p;
}

function parseAtomCommits(xml) {
  const commits = [];
  const re = /<id>tag:github\.com,2008:Grit::Commit\/([0-9a-f]{40})<\/id>/gi;
  let m;
  while ((m = re.exec(String(xml || ''))) !== null) {
    commits.push(m[1].toLowerCase());
  }
  return commits;
}

function httpGetText(targetUrl, options = {}) {
  const timeoutMs = options.timeoutMs || DEFAULT_HTTP_TIMEOUT_MS;
  const allowUrlFn = typeof options.allowUrlFn === 'function' ? options.allowUrlFn : null;
  return new Promise((resolve, reject) => {
    const fetchOne = (urlStr, redirectsLeft) => {
      if (allowUrlFn && !allowUrlFn(urlStr)) {
        return reject(new Error(`Blocked non-allowlisted URL: ${urlStr}`));
      }
      const req = https.get(
        urlStr,
        { headers: { 'User-Agent': 'antigravity-hakimi-windows/1.0', ...(options.headers || {}) } },
        (res) => {
          if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirectsLeft > 0) {
            res.resume();
            return fetchOne(new URL(res.headers.location, urlStr).toString(), redirectsLeft - 1);
          }
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (chunk) => { body += chunk; });
          res.on('end', () => {
            if (res.statusCode >= 200 && res.statusCode < 300) resolve(body);
            else reject(new Error(`HTTP ${res.statusCode} fetching ${urlStr}`));
          });
        }
      );
      req.setTimeout(timeoutMs, () => req.destroy(new Error(`Timeout fetching ${urlStr}`)));
      req.on('error', reject);
    };
    fetchOne(targetUrl, 5);
  });
}

async function fetchLatestGithubMainCommit(options = {}) {
  const owner = options.owner || GITHUB_OWNER;
  const repo = options.repo || GITHUB_REPO;
  const branch = options.branch || GITHUB_BRANCH;
  const getText = options.httpGetText || httpGetText;
  const atomUrl = `https://github.com/${owner}/${repo}/commits/${branch}.atom`;
  const xml = await getText(atomUrl, { allowUrlFn: isAllowedGithubUrl });
  const commits = parseAtomCommits(xml);
  if (commits.length === 0) throw new Error('Unable to parse latest commit SHA from GitHub Atom feed');
  return { sha: commits[0], recentCommits: commits };
}

/**
 * Build an isolated staged Windows Hakimi directory from a read-only clean official source directory.
 * Applies PE64 region unlock + ASAR packing + Electron Fuse/integrity sync + build metadata.
 */
function stageWindowsHakimiFromCleanDir(options = {}) {
  const srcDir = path.resolve(String(options.srcDir || ''));
  const stagedDir = path.resolve(String(options.stagedDir || ''));
  asarEngine.assertNotOfficialAntigravityApp(stagedDir, 'stage Hakimi build');

  if (!fs.existsSync(srcDir) || !fs.existsSync(path.join(srcDir, 'resources', 'app.asar'))) {
    throw new Error(`Invalid clean source directory: ${srcDir}`);
  }

  if (options.verifyGoogleSignature) {
    const srcExe = path.join(srcDir, 'Antigravity.exe');
    const sig = verifyAuthenticodeSignature(srcExe, { requireGoogle: true, execFn: options.verifySigFn });
    if (!sig.ok) {
      throw new Error(`Official Antigravity.exe Authenticode verification failed: ${sig.error || sig.status}`);
    }
  }

  if (fs.existsSync(stagedDir)) fs.rmSync(stagedDir, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(stagedDir), { recursive: true });
  fs.cpSync(srcDir, stagedDir, { recursive: true });

  // 1. PE64 Region unlock on language_server
  const lsPath = findLanguageServerInAppDir(stagedDir);
  let regionUnlock = { ok: true, skipped: true };
  if (lsPath) {
    regionUnlock = applyRegionUnlock(lsPath);
    if (!regionUnlock.ok) {
      throw new Error(`Region unlock failed for ${lsPath}: ${regionUnlock.error}`);
    }
  }

  // 2. Pack enhanced app.asar
  const srcAsar = path.join(srcDir, 'resources', 'app.asar');
  const destAsar = path.join(stagedDir, 'resources', 'app.asar');
  const exePath = path.join(stagedDir, 'Antigravity.exe');
  const packRes = packHakimiAsar({
    srcAsar,
    destAsar,
    exePath: fs.existsSync(exePath) ? exePath : null,
    payloadDistDir: options.payloadDistDir || __dirname,
    clientLang: options.clientLang || 'zh-CN',
    hasExplicitLang: Boolean(options.hasExplicitLang),
    skipConfig: options.skipConfig === true,
    stateDir: options.stateDir,
    iconPng: options.iconPng,
  });

  // 3. Ensure exe fuse/integrity synced
  if (fs.existsSync(exePath) && !packRes.exeSync) {
    syncExeAsarIntegrity(exePath, packRes.sha256);
  }

  // 4. Write build metadata
  const officialVersion =
    options.officialVersion ||
    require('./modules-config').readBundleShortVersion(srcDir) ||
    'unknown';
  writeBuildMeta(stagedDir, {
    platform: 'win32',
    arch: process.arch,
    officialVersion,
    hakimiCommit: options.hakimiCommit || '',
    asarHeaderSha256: packRes.sha256,
    regionUnlockStatus: regionUnlock.status || 'skipped',
  });

  return {
    ok: true,
    stagedDir,
    officialVersion,
    asarHeaderSha256: packRes.sha256,
    regionUnlock,
  };
}

function cleanupOrphanStagingDirs(options = {}) {
  const paths = getUpdaterPaths(options);
  let cleaned = 0;
  for (const dir of [paths.stagingDir, paths.tmpDir]) {
    try {
      if (!fs.existsSync(dir)) continue;
      for (const entry of fs.readdirSync(dir)) {
        const full = path.join(dir, entry);
        try {
          fs.rmSync(full, { recursive: true, force: true });
          cleaned++;
        } catch {}
      }
    } catch {}
  }
  return { ok: true, cleaned };
}

function httpDownloadFile(targetUrl, destPath, options = {}) {
  const timeoutMs = options.timeoutMs || 180000;
  const allowUrlFn = typeof options.allowUrlFn === 'function' ? options.allowUrlFn : null;
  const resolvedDest = path.resolve(String(destPath));
  fs.mkdirSync(path.dirname(resolvedDest), { recursive: true });
  const tmpPath = `${resolvedDest}.part.${process.pid}.${Date.now()}`;

  return new Promise((resolve, reject) => {
    const cleanup = () => {
      try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch {}
    };
    const fetchOne = (urlStr, redirectsLeft) => {
      if (allowUrlFn && !allowUrlFn(urlStr)) {
        cleanup();
        return reject(new Error(`Blocked non-allowlisted download URL: ${urlStr}`));
      }
      const req = https.get(
        urlStr,
        { headers: { 'User-Agent': 'antigravity-hakimi-windows/1.0', ...(options.headers || {}) } },
        (res) => {
          if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirectsLeft > 0) {
            res.resume();
            return fetchOne(new URL(res.headers.location, urlStr).toString(), redirectsLeft - 1);
          }
          if (res.statusCode < 200 || res.statusCode >= 300) {
            res.resume();
            cleanup();
            return reject(new Error(`HTTP ${res.statusCode} downloading ${urlStr}`));
          }
          const out = fs.createWriteStream(tmpPath);
          res.pipe(out);
          out.on('finish', () => {
            out.close(() => {
              try {
                fs.renameSync(tmpPath, resolvedDest);
                resolve(resolvedDest);
              } catch (err) {
                cleanup();
                reject(err);
              }
            });
          });
          out.on('error', (err) => {
            cleanup();
            reject(err);
          });
        }
      );
      req.setTimeout(timeoutMs, () => {
        req.destroy(new Error(`Download timeout: ${urlStr}`));
        cleanup();
      });
      req.on('error', (err) => {
        cleanup();
        reject(err);
      });
    };
    fetchOne(targetUrl, 5);
  });
}

function find7zExecutable(env = process.env) {
  const candidates = [
    path.join(env.ProgramFiles || 'C:\\Program Files', '7-Zip', '7z.exe'),
    path.join(env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', '7-Zip', '7z.exe'),
    path.join(env.LOCALAPPDATA || '', 'Programs', '7-Zip', '7z.exe'),
  ];
  for (const dir of String(env.PATH || env.Path || '').split(path.delimiter).filter(Boolean)) {
    candidates.push(path.join(dir, '7z.exe'));
  }
  for (const cand of candidates) {
    try {
      if (cand && fs.existsSync(cand) && fs.statSync(cand).isFile()) return cand;
    } catch {}
  }
  return null;
}

function findExtractedAppRoot(baseDir, maxDepth = 3) {
  const queue = [{ dir: path.resolve(baseDir), depth: 0 }];
  while (queue.length > 0) {
    const { dir, depth } = queue.shift();
    if (fs.existsSync(path.join(dir, 'resources', 'app.asar'))) {
      return dir;
    }
    if (depth >= maxDepth) continue;
    try {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          queue.push({ dir: path.join(dir, entry.name), depth: depth + 1 });
        }
      }
    } catch {}
  }
  return null;
}

/**
 * Extract an official Windows `.zip` or NSIS `.exe` installer into `extractDir`
 * and return the directory containing `resources/app.asar`.
 */
function extractWindowsPackage(pkgPath, extractDir, options = {}) {
  const resolvedPkg = path.resolve(String(pkgPath));
  const resolvedOut = path.resolve(String(extractDir));
  fs.mkdirSync(resolvedOut, { recursive: true });
  const ext = path.extname(resolvedPkg).toLowerCase();

  if (ext === '.zip') {
    const tarRes = spawnSync('tar.exe', ['-xf', resolvedPkg, '-C', resolvedOut], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 120000,
    });
    if (tarRes.error || tarRes.status !== 0) {
      const psRes = spawnSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          'Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::ExtractToDirectory($env:HAKIMI_ZIP_SRC, $env:HAKIMI_ZIP_OUT)',
        ],
        {
          env: { ...process.env, HAKIMI_ZIP_SRC: resolvedPkg, HAKIMI_ZIP_OUT: resolvedOut },
          encoding: 'utf8',
          windowsHide: true,
          timeout: 120000,
        }
      );
      if (psRes.error || psRes.status !== 0) {
        throw new Error(`解压 ZIP 失败: ${(psRes.stderr || tarRes.stderr || 'unknown error').trim()}`);
      }
    }
  } else if (ext === '.exe' || ext === '.7z') {
    const sevenZip = options.sevenZipPath || find7zExecutable(options.env);
    if (!sevenZip) {
      throw new Error('解包官方 Windows NSIS 安装包 (.exe) 需要安装 7-Zip (7z.exe)，请先安装 7-Zip 或改用本机官方目录构建');
    }
    const stage1 = path.join(resolvedOut, '_nsis');
    fs.mkdirSync(stage1, { recursive: true });
    const r1 = spawnSync(sevenZip, ['x', '-y', `-o${stage1}`, resolvedPkg], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 120000,
    });
    if (r1.error || r1.status !== 0) {
      throw new Error(`7-Zip 解包安装包失败: ${(r1.stderr || r1.error?.message || '').trim()}`);
    }
    // Standard electron-builder NSIS embeds payload in $PLUGINSDIR/app-64.7z or app-arm64.7z
    const directRoot = findExtractedAppRoot(stage1, 2);
    if (directRoot) return directRoot;

    const pluginsDir = path.join(stage1, '$PLUGINSDIR');
    const innerCandidates = [
      path.join(pluginsDir, process.arch === 'arm64' ? 'app-arm64.7z' : 'app-64.7z'),
      path.join(pluginsDir, 'app-64.7z'),
      path.join(pluginsDir, 'app-32.7z'),
    ];
    const inner7z = innerCandidates.find((p) => fs.existsSync(p));
    if (!inner7z) {
      throw new Error('NSIS 安装包内未找到 resources/app.asar 或 $PLUGINSDIR/app-64.7z');
    }
    const stage2 = path.join(resolvedOut, 'app');
    fs.mkdirSync(stage2, { recursive: true });
    const r2 = spawnSync(sevenZip, ['x', '-y', `-o${stage2}`, inner7z], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 120000,
    });
    if (r2.error || r2.status !== 0) {
      throw new Error(`7-Zip 解包内层归档失败: ${(r2.stderr || r2.error?.message || '').trim()}`);
    }
  } else {
    throw new Error(`不支持的官方安装包格式: ${ext}`);
  }

  const appRoot = findExtractedAppRoot(resolvedOut, 3);
  if (!appRoot) {
    throw new Error(`解压目录中未找到 resources/app.asar: ${resolvedOut}`);
  }
  return appRoot;
}

/**
 * Fetch latest official Windows package from `latest.yml`, verify SHA-512 & Google Authenticode
 * signature, and maintain a strict single-slot clean-base extracted cache (at most 1 version on disk).
 */
async function fetchAndPrepareOfficialCleanBase(options = {}) {
  const feedUrl = options.feedUrl || resolveOfficialFeedUrl(options.appDir);
  const paths = getUpdaterPaths(options);
  const getText = options.httpGetText || httpGetText;
  const downloadFile = options.httpDownloadFile || httpDownloadFile;

  const ymlText = await getText(`${feedUrl}latest.yml`, {
    allowUrlFn: (u) => isAllowedOfficialUrl(u, feedUrl),
  });
  const manifest = parseLatestWinYml(ymlText);
  const pkg = selectWinPackageFromManifest(manifest, feedUrl);

  const metaPath = path.join(paths.cleanBaseDir, 'clean-base-meta.json');
  const cachedAppDir = path.join(paths.cleanBaseDir, 'app');
  try {
    if (fs.existsSync(metaPath) && fs.existsSync(path.join(cachedAppDir, 'resources', 'app.asar'))) {
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      if (meta && meta.version === pkg.version && meta.sha512 === pkg.sha512) {
        return { ok: true, cached: true, version: pkg.version, cleanDir: cachedAppDir, sha512: pkg.sha512 };
      }
    }
  } catch {}

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-win-fetch-'));
  try {
    const ext = path.extname(new URL(pkg.url).pathname) || '.zip';
    const pkgFile = path.join(workDir, `official-${pkg.version}${ext}`);
    await downloadFile(pkg.url, pkgFile, {
      allowUrlFn: (u) => isAllowedOfficialUrl(u, feedUrl),
    });

    if (!verifyFileSha512Base64(pkgFile, pkg.sha512)) {
      throw new Error(`官方安装包 SHA-512 校验失败 (version=${pkg.version})`);
    }

    const extractRoot = path.join(workDir, 'extracted');
    const appRoot = extractWindowsPackage(pkgFile, extractRoot, options);

    if (options.verifyGoogleSignature !== false) {
      const exePath = path.join(appRoot, 'Antigravity.exe');
      if (fs.existsSync(exePath)) {
        const sig = verifyAuthenticodeSignature(exePath, {
          requireGoogle: true,
          execFn: options.verifySigFn,
        });
        if (!sig.ok) {
          throw new Error(`官方 Antigravity.exe Google Authenticode 验签失败: ${sig.error || sig.status}`);
        }
      }
    }

    // Enforce single-slot clean-base cache (replace any previous version)
    fs.mkdirSync(paths.cleanBaseDir, { recursive: true });
    const nextCacheApp = path.join(paths.cleanBaseDir, `app.next.${process.pid}.${Date.now()}`);
    fs.cpSync(appRoot, nextCacheApp, { recursive: true });
    if (fs.existsSync(cachedAppDir)) {
      fs.rmSync(cachedAppDir, { recursive: true, force: true });
    }
    fs.renameSync(nextCacheApp, cachedAppDir);
    fs.writeFileSync(
      metaPath,
      JSON.stringify({
        version: pkg.version,
        sha512: pkg.sha512,
        url: pkg.url,
        fetchedAt: new Date().toISOString(),
      }, null, 2) + '\n',
      'utf8'
    );

    return { ok: true, cached: false, version: pkg.version, cleanDir: cachedAppDir, sha512: pkg.sha512 };
  } finally {
    try { fs.rmSync(workDir, { recursive: true, force: true }); } catch {}
  }
}

module.exports = {
  DEFAULT_OFFICIAL_FEED_URL,
  GITHUB_OWNER,
  GITHUB_REPO,
  GITHUB_BRANCH,
  BUILD_META_FILENAME,
  SHA40_RE,
  getUpdaterPaths,
  compareSemver,
  isAllowedOfficialUrl,
  isAllowedGithubUrl,
  parseAppUpdateYml,
  parseLatestWinYml,
  selectWinPackageFromManifest,
  verifyFileSha512Base64,
  resolveOfficialFeedUrl,
  readBuildMeta,
  writeBuildMeta,
  parseAtomCommits,
  httpGetText,
  httpDownloadFile,
  find7zExecutable,
  findExtractedAppRoot,
  extractWindowsPackage,
  fetchAndPrepareOfficialCleanBase,
  fetchLatestGithubMainCommit,
  stageWindowsHakimiFromCleanDir,
  cleanupOrphanStagingDirs,
};
