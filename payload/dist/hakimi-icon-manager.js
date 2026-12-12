'use strict';

/**
 * Windows icon manager for 哈基米 (Windows).
 *
 * - Converts PNG/JPG/BMP/GIF/ICO images using built-in Windows `System.Drawing`
 *   (via PowerShell, zero native npm dependencies) into:
 *   1) Multi-size PNG-in-ICO (`256, 128, 64, 48, 32, 16`) `.ico` file for shortcuts & explorer
 *   2) `512x512` `icon.png` for `resources/app.asar`
 * - Supports optional rounded-rectangle mask vs raw image output, live base64 preview,
 *   multi-source default icon restore, and shortcut icon refresh.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const {
  assertNotOfficialAntigravityApp,
  getHakimiAppPath,
  getStateDir,
  findOfficialWindowsInstallDir,
  builtinAsar,
  computeAsarHeaderSha256,
  collectUnpackedFiles,
  collectExecutableFiles,
} = require('./asar-engine');
const { syncExeAsarIntegrity } = require('./pe-utils');

const SUPPORTED_ICON_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.bmp', '.gif', '.ico']);
const ICON_RESULT_FILE_NAME = 'icon-swap-last-result.json';
const OFFICIAL_ICON_BACKUP_DIR_NAME = 'official-icon-backup';
const ICO_SIZES = [256, 128, 64, 48, 32, 16];

/**
 * Pack an array of `{ size: number, png: Buffer }` frames into a valid Windows `.ico` buffer
 * using Vista+ PNG-in-ICO format (supports full alpha transparency at all sizes up to 256x256).
 */
function packPngsIntoIco(frames) {
  const valid = (Array.isArray(frames) ? frames : []).filter(
    (f) => f && Number.isInteger(f.size) && f.size > 0 && f.size <= 256 && Buffer.isBuffer(f.png) && f.png.length > 0
  );
  if (valid.length === 0) {
    throw new Error('At least one valid PNG frame is required to build an .ico file');
  }

  const count = valid.length;
  const headerSize = 6;
  const dirEntrySize = 16;
  let offset = headerSize + count * dirEntrySize;

  const header = Buffer.alloc(headerSize);
  header.writeUInt16LE(0, 0); // Reserved
  header.writeUInt16LE(1, 2); // Type = 1 (ICO)
  header.writeUInt16LE(count, 4);

  const entries = [];
  const payloads = [];
  for (const frame of valid) {
    const entry = Buffer.alloc(dirEntrySize);
    const dim = frame.size >= 256 ? 0 : frame.size;
    entry.writeUInt8(dim, 0); // Width (0 = 256)
    entry.writeUInt8(dim, 1); // Height (0 = 256)
    entry.writeUInt8(0, 2); // Color count
    entry.writeUInt8(0, 3); // Reserved
    entry.writeUInt16LE(1, 4); // Color planes
    entry.writeUInt16LE(32, 6); // Bits per pixel
    entry.writeUInt32LE(frame.png.length, 8); // Image data size
    entry.writeUInt32LE(offset, 12); // Image data offset
    entries.push(entry);
    payloads.push(frame.png);
    offset += frame.png.length;
  }

  return Buffer.concat([header, ...entries, ...payloads]);
}

function renderResizedPngsWindows(srcPath, outDir, sizes, options = {}) {
  const rounded = options.rawIcon !== true;
  const psScript = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
$srcPath = $env:HAKIMI_ICON_SRC
$outDir = $env:HAKIMI_ICON_OUT
$rounded = ($env:HAKIMI_ICON_ROUNDED -eq '1')
$sizes = $env:HAKIMI_ICON_SIZES.Split(',') | ForEach-Object { [int]$_ }

$img = [System.Drawing.Image]::FromFile($srcPath)
try {
  foreach ($sz in $sizes) {
    $bmp = New-Object System.Drawing.Bitmap($sz, $sz, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    try {
      $g.Clear([System.Drawing.Color]::Transparent)
      $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
      $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
      $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
      if ($rounded) {
        $pad = [int][Math]::Round($sz * 0.06)
        $w = $sz - ($pad * 2)
        $r = [int][Math]::Round($w * 0.22)
        $path = New-Object System.Drawing.Drawing2D.GraphicsPath
        $path.AddArc($pad, $pad, $r * 2, $r * 2, 180, 90)
        $path.AddArc($pad + $w - $r * 2, $pad, $r * 2, $r * 2, 270, 90)
        $path.AddArc($pad + $w - $r * 2, $pad + $w - $r * 2, $r * 2, $r * 2, 0, 90)
        $path.AddArc($pad, $pad + $w - $r * 2, $r * 2, $r * 2, 90, 90)
        $path.CloseFigure()
        $g.SetClip($path)
        $g.DrawImage($img, $pad, $pad, $w, $w)
        $path.Dispose()
      } else {
        $g.DrawImage($img, 0, 0, $sz, $sz)
      }
    } finally {
      $g.Dispose()
    }
    $outFile = Join-Path $outDir ("icon-" + $sz + ".png")
    $bmp.Save($outFile, [System.Drawing.Imaging.ImageFormat]::Png)
    $bmp.Dispose()
  }
} finally {
  $img.Dispose()
}
`;

  const res = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
    env: {
      ...process.env,
      HAKIMI_ICON_SRC: path.resolve(srcPath),
      HAKIMI_ICON_OUT: path.resolve(outDir),
      HAKIMI_ICON_ROUNDED: rounded ? '1' : '0',
      HAKIMI_ICON_SIZES: sizes.join(','),
    },
    encoding: 'utf8',
    timeout: 20000,
    windowsHide: true,
  });
  if (res.error || res.status !== 0) {
    throw new Error((res.stderr || res.error?.message || 'Windows icon rendering failed').trim());
  }
}

/**
 * Build Windows `.ico` and `512x512` `icon.png` from a source image.
 */
function buildWindowsIcon(options = {}) {
  const srcPath = path.resolve(String(options.srcPath || options.input || ''));
  if (!srcPath || !fs.existsSync(srcPath)) {
    throw new Error(`Icon source file not found: ${srcPath}`);
  }
  const ext = path.extname(srcPath).toLowerCase();
  if (!SUPPORTED_ICON_EXTENSIONS.has(ext)) {
    throw new Error(`Unsupported icon format: ${ext}`);
  }

  const outIco = options.outIco ? path.resolve(String(options.outIco)) : null;
  const outPng = options.outPng ? path.resolve(String(options.outPng)) : null;
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-win-icon-'));
  try {
    const sizes = [...ICO_SIZES, 512];
    if (ext === '.ico' && outIco && !outPng) {
      fs.mkdirSync(path.dirname(outIco), { recursive: true });
      fs.copyFileSync(srcPath, outIco);
      return { ok: true, icoPath: outIco, pngPath: null };
    }

    renderResizedPngsWindows(srcPath, workDir, sizes, { rawIcon: options.rawIcon });

    const frames = ICO_SIZES.map((sz) => ({
      size: sz,
      png: fs.readFileSync(path.join(workDir, `icon-${sz}.png`)),
    }));
    const icoBuf = packPngsIntoIco(frames);

    if (outIco) {
      fs.mkdirSync(path.dirname(outIco), { recursive: true });
      fs.writeFileSync(outIco, icoBuf);
    }
    if (outPng) {
      fs.mkdirSync(path.dirname(outPng), { recursive: true });
      fs.copyFileSync(path.join(workDir, 'icon-512.png'), outPng);
    }

    return {
      ok: true,
      icoPath: outIco,
      pngPath: outPng,
      icoBytes: icoBuf.length,
    };
  } finally {
    try { fs.rmSync(workDir, { recursive: true, force: true }); } catch {}
  }
}

/**
 * Replace `icon.png` inside an isolated `resources/app.asar` and optionally sync `Antigravity.exe` integrity.
 */
function replaceAsarIcon(options = {}) {
  const asarPath = path.resolve(String(options.asarPath || ''));
  const iconPngPath = path.resolve(String(options.iconPngPath || options.iconPng || ''));
  assertNotOfficialAntigravityApp(asarPath, 'replace icon inside ASAR');
  if (!fs.existsSync(asarPath)) throw new Error(`ASAR not found: ${asarPath}`);
  if (!fs.existsSync(iconPngPath)) throw new Error(`Icon PNG not found: ${iconPngPath}`);

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-asar-icon-'));
  try {
    builtinAsar.extractAll(asarPath, workDir);
    fs.writeFileSync(path.join(workDir, 'icon.png'), fs.readFileSync(iconPngPath));
    const unpackedFiles = collectUnpackedFiles(asarPath);
    const executableFiles = collectExecutableFiles(asarPath);
    builtinAsar.createPackageWithOptions(workDir, asarPath, {
      unpack: (rel) => unpackedFiles.has(rel),
      executableFiles,
      skipUnpackedWrite: true,
    });
    const sha256 = computeAsarHeaderSha256(asarPath);
    let exeSync = null;
    if (options.exePath) {
      exeSync = syncExeAsarIntegrity(options.exePath, sha256);
    }
    return { ok: true, asarPath, sha256, exeSync };
  } finally {
    try { fs.rmSync(workDir, { recursive: true, force: true }); } catch {}
  }
}

function updateWindowsShortcutIcons(icoPath, targetAppDir) {
  if (process.platform !== 'win32') return { ok: true, updated: 0 };
  const psScript = `
$ErrorActionPreference = 'SilentlyContinue'
$ico = $env:HAKIMI_ICO_PATH
$appDir = $env:HAKIMI_APP_DIR
$shell = New-Object -ComObject WScript.Shell
$desktop = [Environment]::GetFolderPath('Desktop')
$startMenu = Join-Path ([Environment]::GetFolderPath('Programs')) '哈基米.lnk'
$candidates = @(
  (Join-Path $desktop '哈基米.lnk'),
  $startMenu
)
$updated = 0
foreach ($lnkPath in $candidates) {
  if (Test-Path -LiteralPath $lnkPath) {
    $sc = $shell.CreateShortcut($lnkPath)
    $sc.IconLocation = "$ico,0"
    $sc.Save()
    $updated++
  }
}
Write-Output $updated
`;
  const res = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
    env: { ...process.env, HAKIMI_ICO_PATH: path.resolve(icoPath), HAKIMI_APP_DIR: path.resolve(targetAppDir) },
    encoding: 'utf8',
    timeout: 10000,
    windowsHide: true,
  });
  return { ok: res.status === 0, updated: Number.parseInt(String(res.stdout || '0').trim(), 10) || 0 };
}

function getOfficialIconBackupDir(options = {}) {
  const base = options.stateDir ? path.resolve(String(options.stateDir)) : getStateDir();
  return path.join(base, OFFICIAL_ICON_BACKUP_DIR_NAME);
}

function getIconResultPath(options = {}) {
  const base = options.stateDir ? path.resolve(String(options.stateDir)) : getStateDir();
  return path.join(base, ICON_RESULT_FILE_NAME);
}

function readCurrentIconDataUrl(appDir = getHakimiAppPath()) {
  try {
    const asarPath = path.join(path.resolve(appDir), 'resources', 'app.asar');
    if (fs.existsSync(asarPath)) {
      const pngBuf = builtinAsar.extractFile(asarPath, 'icon.png');
      if (pngBuf && pngBuf.length > 0) {
        return `data:image/png;base64,${pngBuf.toString('base64')}`;
      }
    }
  } catch {}
  return null;
}

function getIconStatus(options = {}) {
  const appDir = options.appDir ? path.resolve(String(options.appDir)) : getHakimiAppPath();
  const customIco = path.join(appDir, 'resources', 'hakimi-icon.ico');
  const backupDir = getOfficialIconBackupDir(options);
  const officialDir = findOfficialWindowsInstallDir();
  return {
    ok: true,
    supported: process.platform === 'win32',
    platform: process.platform,
    appDir,
    hasCustomIcon: fs.existsSync(customIco),
    canRestoreOfficial: Boolean(officialDir || fs.existsSync(path.join(backupDir, 'icon.png'))),
    currentIconDataUrl: readCurrentIconDataUrl(appDir),
  };
}

async function pickIconFileDialog(parentWindow) {
  try {
    const { dialog } = require('electron');
    const res = await dialog.showOpenDialog(parentWindow || undefined, {
      title: '选择 哈基米 应用图标图片',
      properties: ['openFile'],
      filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'bmp', 'gif', 'ico'] }],
    });
    if (res.canceled || !Array.isArray(res.filePaths) || !res.filePaths[0]) {
      return { ok: true, canceled: true };
    }
    return { ok: true, canceled: false, filePath: res.filePaths[0] };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

async function previewCustomIcon(payload = {}) {
  const srcPath = String(payload.filePath || payload.srcPath || '').trim();
  if (!srcPath || !fs.existsSync(srcPath)) {
    return { ok: false, error: '请选择有效的本地图片文件' };
  }
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-icon-preview-'));
  try {
    const outPng = path.join(workDir, 'preview.png');
    buildWindowsIcon({ srcPath, outPng, rawIcon: payload.rawIcon === true });
    const dataUrl = `data:image/png;base64,${fs.readFileSync(outPng).toString('base64')}`;
    return { ok: true, previewDataUrl: dataUrl, rawIcon: payload.rawIcon === true };
  } catch (err) {
    return { ok: false, error: err.message };
  } finally {
    try { fs.rmSync(workDir, { recursive: true, force: true }); } catch {}
  }
}

async function applyCustomIcon(payload = {}) {
  const srcPath = String(payload.filePath || payload.srcPath || '').trim();
  const appDir = payload.appDir ? path.resolve(String(payload.appDir)) : getHakimiAppPath();
  assertNotOfficialAntigravityApp(appDir, 'apply custom icon');
  if (!srcPath || !fs.existsSync(srcPath)) {
    return { ok: false, error: '请选择有效的本地图片文件' };
  }

  const backupDir = getOfficialIconBackupDir(payload);
  const asarPath = path.join(appDir, 'resources', 'app.asar');
  const exePath = path.join(appDir, 'Antigravity.exe');
  if (!fs.existsSync(path.join(backupDir, 'icon.png')) && fs.existsSync(asarPath)) {
    try {
      fs.mkdirSync(backupDir, { recursive: true });
      fs.writeFileSync(path.join(backupDir, 'icon.png'), builtinAsar.extractFile(asarPath, 'icon.png'));
    } catch {}
  }

  const outIco = path.join(appDir, 'resources', 'hakimi-icon.ico');
  const tmpPng = path.join(os.tmpdir(), `hakimi-apply-icon-${process.pid}-${Date.now()}.png`);
  try {
    buildWindowsIcon({ srcPath, outIco, outPng: tmpPng, rawIcon: payload.rawIcon === true });
    if (fs.existsSync(asarPath)) {
      replaceAsarIcon({ asarPath, iconPngPath: tmpPng, exePath: fs.existsSync(exePath) ? exePath : null });
    }
    const shortcuts = updateWindowsShortcutIcons(outIco, appDir);
    return { ok: true, icoPath: outIco, shortcutsUpdated: shortcuts.updated, restartRequired: true };
  } catch (err) {
    return { ok: false, error: err.message };
  } finally {
    try { if (fs.existsSync(tmpPng)) fs.unlinkSync(tmpPng); } catch {}
  }
}

async function restoreDefaultIcon(payload = {}) {
  const appDir = payload.appDir ? path.resolve(String(payload.appDir)) : getHakimiAppPath();
  assertNotOfficialAntigravityApp(appDir, 'restore default icon');

  const backupPng = path.join(getOfficialIconBackupDir(payload), 'icon.png');
  const officialDir = findOfficialWindowsInstallDir();
  const tmpPng = path.join(os.tmpdir(), `hakimi-restore-icon-${process.pid}-${Date.now()}.png`);
  try {
    let sourcePng = null;
    if (officialDir && fs.existsSync(path.join(officialDir, 'resources', 'app.asar'))) {
      const buf = builtinAsar.extractFile(path.join(officialDir, 'resources', 'app.asar'), 'icon.png');
      fs.writeFileSync(tmpPng, buf);
      sourcePng = tmpPng;
    } else if (fs.existsSync(backupPng)) {
      sourcePng = backupPng;
    }
    if (!sourcePng) {
      return { ok: false, error: '未找到官方默认图标或本地备份快照' };
    }

    const asarPath = path.join(appDir, 'resources', 'app.asar');
    const exePath = path.join(appDir, 'Antigravity.exe');
    if (fs.existsSync(asarPath)) {
      replaceAsarIcon({ asarPath, iconPngPath: sourcePng, exePath: fs.existsSync(exePath) ? exePath : null });
    }
    const customIco = path.join(appDir, 'resources', 'hakimi-icon.ico');
    try { if (fs.existsSync(customIco)) fs.unlinkSync(customIco); } catch {}
    if (fs.existsSync(exePath)) {
      updateWindowsShortcutIcons(exePath, appDir);
    }
    return { ok: true, restored: true, restartRequired: true };
  } catch (err) {
    return { ok: false, error: err.message };
  } finally {
    try { if (fs.existsSync(tmpPng)) fs.unlinkSync(tmpPng); } catch {}
  }
}

module.exports = {
  SUPPORTED_ICON_EXTENSIONS,
  ICON_RESULT_FILE_NAME,
  OFFICIAL_ICON_BACKUP_DIR_NAME,
  ICO_SIZES,
  packPngsIntoIco,
  buildWindowsIcon,
  replaceAsarIcon,
  updateWindowsShortcutIcons,
  getOfficialIconBackupDir,
  getIconResultPath,
  readCurrentIconDataUrl,
  getIconStatus,
  pickIconFileDialog,
  previewCustomIcon,
  applyCustomIcon,
  restoreDefaultIcon,
};
