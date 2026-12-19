'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { spawnSync } = require('child_process');

const WIN_ROOT = path.resolve(__dirname, '..');
const asarEngine = require(path.join(WIN_ROOT, 'payload', 'dist', 'asar-engine.js'));
const { packHakimiAsar } = require(path.join(WIN_ROOT, 'payload', 'dist', 'hakimi-asar-packer.js'));
const { inspectDiskModules, checkAppVersionSync } = require(path.join(WIN_ROOT, 'payload', 'dist', 'modules-config.js'));
const { runDoctor } = require(path.join(WIN_ROOT, 'scripts', 'doctor.js'));

const EXCLUDED_SYMBOLS = [
  'meter-proxy',
  'meter-cli-launcher',
  'ensureProxyEnvironment',
  'testProxy',
  'badge-cli',
  'cli-launch-toast',
  'overflow-cli-btn',
  'launch-cli',
  'check-update',
  'apply-update',
  'update-popover',
  'btn-check-update',
  'check-auto-update',
  'proxy-notun-drawer',
  'enhance-tier-',
  'chk-rec-prompt',
  'parsePeEmbedTemplates',
  'PROMPT_TIER_META',
  'badge.clickOpenCli',
  'GEMINI_PRICING_TABLE',
  'calculateRequestApiCost',
  'calculateReferenceModelCost',
  'SUBSCRIPTION_REGIONS_PRESET',
  'tok-view-cost',
  'cost-estimate-card',
  'round-cost-bar',
  'plan-summary-price-badge',
  'CHINESE_TITLE_RULES',
  'CHINESE_TITLE_META',
  'applyChineseTitlePatchToBuffer',
  'inspectChineseTitleRules',
  'normalizeChineseTitleMode',
  'enhance-prompt-card',
  'chk-enhance-chinese-title',
  'btn-enhance-apply-prompt',
  'chk-rec-title',
  'meter-context-unlock',
  '__JETSKI_LS_CLIENT_DECORATOR__',
  'WebSocket.prototype.send',
  'XMLHttpRequest.prototype.send',
  'window.fetch =',
  'checkpointConfig.maxTokenLimit',
  'offersContextWindow',
  'AGY_CLI_AUTO_COMPACT_OVERRIDE',
  'GetCheckpointConfig',
  'applyFeatureProviderCheckpointOverrideConfig',
  'btn-topbar-window',
  'topbar-window-popover',
  'session-ctx-preset-bar',
  'applyQuickContextPreset',
  'resolveQuickContextTarget',
];

function collectJsFiles(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectJsFiles(full));
    else if (entry.isFile() && entry.name.endsWith('.js')) out.push(full);
  }
  return out;
}

test('all JS files in windows/payload/dist and windows/scripts pass vm.Script syntax check', () => {
  const jsFiles = [
    ...collectJsFiles(path.join(WIN_ROOT, 'payload', 'dist')),
    ...collectJsFiles(path.join(WIN_ROOT, 'scripts')),
  ];
  assert.ok(jsFiles.length >= 25, `expected >= 25 JS files, got ${jsFiles.length}`);
  for (const file of jsFiles) {
    const src = fs.readFileSync(file, 'utf8');
    const clean = src.startsWith('#!') ? '//' + src.slice(2) : src;
    assert.doesNotThrow(() => new vm.Script(clean, { filename: file }), `Syntax error in ${file}`);
  }
});

test('PowerShell scripts build-hakimi.ps1 and set-hakimi-icon.ps1 pass PowerShell AST syntax check', { skip: process.platform !== 'win32' }, () => {
  for (const name of ['build-hakimi.ps1', 'set-hakimi-icon.ps1']) {
    const psPath = path.join(WIN_ROOT, name);
    const check = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        "$errs = $null; $null = [System.Management.Automation.Language.Parser]::ParseFile($env:PS_FILE, [ref]$null, [ref]$errs); if ($errs.Count -gt 0) { $errs | ForEach-Object { Write-Error $_.Message }; exit 1 }",
      ],
      { env: { ...process.env, PS_FILE: psPath }, encoding: 'utf8', windowsHide: true }
    );
    assert.equal(check.status, 0, `PowerShell syntax error in ${name}: ${check.stderr}`);
  }
});

test('no EXCLUDED_SYMBOLS or outbound request hooks exist in windows/payload/dist', () => {
  const files = collectJsFiles(path.join(WIN_ROOT, 'payload', 'dist'));
  for (const file of files) {
    let text = fs.readFileSync(file, 'utf8');
    if (path.basename(file) === 'modular-installer.js') {
      text = text.split('\n').filter((l) => !l.includes('\\.ensureProxyEnvironment\\(')).join('\n');
    }
    for (const sym of EXCLUDED_SYMBOLS) {
      assert.equal(text.includes(sym), false, `Excluded symbol "${sym}" found in ${path.relative(WIN_ROOT, file)}`);
    }
  }
});

test('assertNotOfficialAntigravityApp blocks all official Windows & macOS Antigravity paths while allowing AntigravityHakimi', () => {
  const forbidden = [
    'C:\\Users\\Alice\\AppData\\Local\\Programs\\Antigravity',
    'C:\\Users\\Alice\\AppData\\Local\\Programs\\Antigravity\\resources\\app.asar',
    'C:\\Users\\Alice\\AppData\\Local\\Programs\\Antigravity.orig',
    'C:\\Program Files\\Antigravity\\Antigravity.exe',
    'C:\\Program Files (x86)\\Antigravity\\resources\\app.asar',
    '/Applications/Antigravity.app',
    '/Applications/Antigravity.app.orig/Contents/Resources/app.asar',
  ];
  for (const p of forbidden) {
    assert.equal(asarEngine.isOfficialAntigravityPath(p), true, `Expected official path: ${p}`);
    assert.throws(() => asarEngine.assertNotOfficialAntigravityApp(p, 'modify'));
  }

  const allowed = [
    'C:\\Users\\Alice\\AppData\\Local\\AntigravityHakimi',
    'C:\\Users\\Alice\\AppData\\Local\\AntigravityHakimi\\resources\\app.asar',
    'D:\\Apps\\Hakimi\\Antigravity.exe',
  ];
  for (const p of allowed) {
    assert.equal(asarEngine.isOfficialAntigravityPath(p), false, `Expected allowed path: ${p}`);
    assert.doesNotThrow(() => asarEngine.assertNotOfficialAntigravityApp(p, 'modify'));
  }
});

test('packHakimiAsar packs synthetic Windows app.asar, passes inspectDiskModules, and passes runDoctor', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-win-asar-test-'));
  try {
    const srcAppDir = path.join(tmpDir, 'src-unpacked');
    fs.mkdirSync(path.join(srcAppDir, 'dist', 'remote'), { recursive: true });
    fs.writeFileSync(path.join(srcAppDir, 'package.json'), JSON.stringify({ name: 'antigravity', version: '1.6.0', main: 'dist/main.js' }));
    fs.writeFileSync(path.join(srcAppDir, 'dist', 'main.js'), "'use strict';\nconst electron = require('electron');\n");
    fs.writeFileSync(
      path.join(srcAppDir, 'dist', 'utils.js'),
      [
        "'use strict';",
        'function setupNodeWrapper(env) { return env; }',
        'class SleepBlocker { shouldKeepComputerAwake() {} }',
        'exports.SleepBlocker = SleepBlocker;',
        'function createWindow(url, storageManager, options) {',
        '    const windowOptions = {};',
        '    let win;',
        '    void win.loadURL(url);',
        '    return win;',
        '}',
        'function showOrCreateWindow(port) {',
        '    const wins = [];',
        '    if (wins.length) {',
        '        wins[0].focus();',
        '    } else {',
        '        createWindow(`${constants_1.WINDOW_ORIGIN}:${port}/`);',
        '    }',
        '}',
      ].join('\n')
    );
    fs.writeFileSync(path.join(srcAppDir, 'dist', 'preload.js'), "'use strict';\nconst electron_1 = require('electron');\n");
    fs.writeFileSync(path.join(srcAppDir, 'dist', 'updater.js'), "'use strict';\nexports.startUpdater = () => {};\n");
    fs.writeFileSync(path.join(srcAppDir, 'icon.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

    const srcAsar = path.join(tmpDir, 'src.asar');
    asarEngine.builtinAsar.createPackageWithOptions(srcAppDir, srcAsar);

    const hakimiDir = path.join(tmpDir, 'AntigravityHakimi');
    fs.mkdirSync(path.join(hakimiDir, 'resources'), { recursive: true });
    const destAsar = path.join(hakimiDir, 'resources', 'app.asar');
    const stateDir = path.join(tmpDir, 'state');

    const packRes = packHakimiAsar({
      srcAsar,
      destAsar,
      payloadDistDir: path.join(WIN_ROOT, 'payload', 'dist'),
      stateDir,
      skipConfig: true,
    });

    assert.equal(packRes.ok, true);
    assert.match(packRes.sha256, /^[0-9a-f]{64}$/);

    const disk = inspectDiskModules(destAsar);
    assert.equal(disk.found, true);
    assert.equal(disk.meterReady, true);
    assert.equal(disk.chineseReady, true);
    assert.equal(disk.markdownFixReady, true);
    assert.equal(disk.updaterReady, true);
    assert.equal(disk.sleepBlockerReady, true);

    const verSync = checkAppVersionSync({ officialDir: srcAsar, hakimiDir });
    assert.equal(verSync.hakimiVersion, '1.6.0');
    assert.equal(verSync.outdated, false);

    const doc = runDoctor({ appDir: hakimiDir, officialDir: srcAsar });
    assert.equal(doc.ok, true, `Doctor issues: ${JSON.stringify(doc.issues)}`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('PowerShell entrypoints guard official Antigravity paths and refuse overwriting -From source dir', () => {
  const buildPs = fs.readFileSync(path.join(WIN_ROOT, 'build-hakimi.ps1'), 'utf8');
  const iconPs = fs.readFileSync(path.join(WIN_ROOT, 'set-hakimi-icon.ps1'), 'utf8');
  assert.ok(buildPs.includes('Test-IsOfficialAntigravityPath'), 'build-hakimi.ps1 must guard official paths');
  assert.ok(buildPs.includes('Refusing to write into official source directory'), 'build-hakimi.ps1 must refuse writing into -From sourceDir');
  assert.ok(iconPs.includes('Refusing to modify official Antigravity path'), 'set-hakimi-icon.ps1 must guard official paths');
  assert.ok(buildPs.includes('[switch]$AllowMissingGate'), 'build-hakimi.ps1 must support -AllowMissingGate');
});

test('uninstallHakimi refuses official paths, supports dry-run, and cleanly removes isolated dir + backups + shortcuts', () => {
  const { uninstallHakimi } = require(path.join(WIN_ROOT, 'scripts', 'uninstall.js'));
  assert.throws(() => uninstallHakimi({ appDir: 'C:\\Users\\Alice\\AppData\\Local\\Programs\\Antigravity' }));

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-win-uninstall-test-'));
  try {
    const appDir = path.join(tmpDir, 'AntigravityHakimi');
    const bakDir = path.join(tmpDir, 'AntigravityHakimi.prev.123');
    const lnkPath = path.join(tmpDir, '哈基米.lnk');
    fs.mkdirSync(appDir, { recursive: true });
    fs.mkdirSync(bakDir, { recursive: true });
    fs.writeFileSync(path.join(appDir, 'Antigravity.exe'), 'MZ');
    fs.writeFileSync(lnkPath, 'lnk');

    const dry = uninstallHakimi({ appDir, shortcutPaths: [lnkPath], dryRun: true });
    assert.equal(dry.ok, true);
    assert.equal(dry.dryRun, true);
    assert.equal(dry.wouldRemove.length, 3);
    assert.equal(fs.existsSync(appDir), true);

    const res = uninstallHakimi({ appDir, shortcutPaths: [lnkPath], stopFn: () => ({ stopped: 0 }) });
    assert.equal(res.ok, true);
    assert.equal(fs.existsSync(appDir), false);
    assert.equal(fs.existsSync(bakDir), false);
    assert.equal(fs.existsSync(lnkPath), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('doctor passes when build-meta records skipped_missing_gate from -AllowMissingGate build', () => {
  const { writeBuildMeta } = require(path.join(WIN_ROOT, 'payload', 'dist', 'hakimi-builder.js'));
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-win-gate-test-'));
  try {
    const srcAppDir = path.join(tmpDir, 'src');
    fs.mkdirSync(path.join(srcAppDir, 'dist', 'remote'), { recursive: true });
    fs.writeFileSync(path.join(srcAppDir, 'package.json'), JSON.stringify({ name: 'antigravity', version: '2.0.0', main: 'dist/main.js' }));
    fs.writeFileSync(path.join(srcAppDir, 'dist', 'main.js'), "'use strict';\n");
    fs.writeFileSync(path.join(srcAppDir, 'dist', 'utils.js'), [
      "'use strict';",
      'function setupNodeWrapper(env) { return env; }',
      'function createWindow(url, storageManager, options) {',
      '    const windowOptions = {};',
      '    let win;',
      '    void win.loadURL(url);',
      '    return win;',
      '}',
      'function showOrCreateWindow(port) { const wins = []; if (wins.length) {',
      '        wins[0].focus();',
      '    } else {',
      '        createWindow(`${constants_1.WINDOW_ORIGIN}:${port}/`);',
      '    }}',
    ].join('\n'));
    fs.writeFileSync(path.join(srcAppDir, 'dist', 'preload.js'), "'use strict';\nconst electron_1 = require('electron');\n");
    const srcAsar = path.join(tmpDir, 'src.asar');
    asarEngine.builtinAsar.createPackageWithOptions(srcAppDir, srcAsar);

    const hakimiDir = path.join(tmpDir, 'AntigravityHakimi');
    fs.mkdirSync(path.join(hakimiDir, 'resources', 'bin'), { recursive: true });
    fs.writeFileSync(path.join(hakimiDir, 'resources', 'bin', 'language_server.exe'), Buffer.from('not-a-patched-pe'));
    packHakimiAsar({
      srcAsar,
      destAsar: path.join(hakimiDir, 'resources', 'app.asar'),
      payloadDistDir: path.join(WIN_ROOT, 'payload', 'dist'),
      skipConfig: true,
    });
    writeBuildMeta(hakimiDir, { officialVersion: '2.0.0', regionUnlockStatus: 'skipped_missing_gate' });

    const doc = runDoctor({ appDir: hakimiDir, officialDir: srcAsar });
    assert.equal(doc.ok, true, `Expected doctor ok with skipped_missing_gate, got: ${JSON.stringify(doc.issues)}`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
