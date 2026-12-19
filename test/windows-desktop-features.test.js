'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const WIN_ROOT = path.resolve(__dirname, '..');
const coldHelper = require(path.join(WIN_ROOT, 'payload', 'dist', 'meter-account-cold-helper.js'));
const switcher = require(path.join(WIN_ROOT, 'payload', 'dist', 'meter-account-switcher.js'));
const shellRunner = require(path.join(WIN_ROOT, 'payload', 'dist', 'meter-shell-runner.js'));
const fileActions = require(path.join(WIN_ROOT, 'payload', 'dist', 'meter-file-actions.js'));
const iconManager = require(path.join(WIN_ROOT, 'payload', 'dist', 'hakimi-icon-manager.js'));
const upgradeHelper = require(path.join(WIN_ROOT, 'payload', 'dist', 'hakimi-upgrade-helper.js'));
const builder = require(path.join(WIN_ROOT, 'payload', 'dist', 'hakimi-builder.js'));

function createMockWinCredAdapter(initial = {}) {
  const store = new Map(Object.entries(initial));
  return {
    store,
    hasGenericPassword(svc, acc) {
      return store.has(`${svc}:${acc}`);
    },
    readGenericPassword(svc, acc) {
      return store.has(`${svc}:${acc}`) ? store.get(`${svc}:${acc}`) : null;
    },
    writeGenericPassword(svc, acc, secret) {
      store.set(`${svc}:${acc}`, String(secret));
      return true;
    },
    deleteGenericPassword(svc, acc) {
      store.delete(`${svc}:${acc}`);
      return true;
    },
  };
}

test('detached cold helpers have zero relative external require() dependencies', () => {
  for (const rel of ['meter-account-cold-helper.js', 'hakimi-upgrade-helper.js']) {
    const src = fs.readFileSync(path.join(WIN_ROOT, 'payload', 'dist', rel), 'utf8');
    const relReqs = src.match(/require\(['"]\.\/[^'"]+['"]\)/g) || [];
    assert.deepEqual(relReqs, [], `${rel} must not have relative require() dependencies`);
  }
});

test('Windows Credential Manager multi-account switcher saves, blocks mismatch, blocks agy CLI, and cold-switches cleanly', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-win-acc-test-'));
  const stateDir = path.join(tmpDir, 'state');
  const userDataDir = path.join(tmpDir, 'userData');
  const agDir = path.join(tmpDir, 'ag');
  const appDir = path.join(tmpDir, 'AntigravityHakimi');
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.mkdirSync(agDir, { recursive: true });
  fs.mkdirSync(appDir, { recursive: true });
  fs.writeFileSync(path.join(appDir, 'Antigravity.exe'), 'MZ');
  fs.writeFileSync(path.join(userDataDir, 'app_storage.json'), JSON.stringify({
    'agy.onboarding.lastLoginUsername': 'alice@example.com',
    'enable-wcv-three-layer-stack': 'true',
  }));

  try {
    const secretA = JSON.stringify({ email: 'alice@example.com', token: 'tok-A' });
    const secretB = JSON.stringify({ email: 'bob@example.com', token: 'tok-B' });
    const adapter = createMockWinCredAdapter({ 'gemini:antigravity': secretA });

    // Mismatch protection: UI says bob while active credential is alice
    const mismatch = switcher.saveCurrentAccount({
      stateDir,
      homeDir: tmpDir,
      adapter,
      currentEmail: 'bob@example.com',
    });
    assert.equal(mismatch.ok, false);
    assert.equal(mismatch.keychainLiveMismatch, true);

    // Save account A
    const savedA = switcher.saveCurrentAccount({
      stateDir,
      homeDir: tmpDir,
      adapter,
      currentEmail: 'alice@example.com',
      label: 'Alice Work',
      currentTierName: 'Google AI Ultra 20x',
    });
    assert.equal(savedA.ok, true);
    assert.equal(savedA.status.hasActiveToken, true);
    assert.equal(savedA.status.activeEmail, 'alice@example.com');
    assert.equal(savedA.status.activeTierName, 'Google AI Ultra 20x');
    assert.equal(savedA.status.currentUnsaved, false);
    assert.equal(savedA.status.profiles[0].isActive, true);
    assert.equal(savedA.status.profiles[0].vaultPresent, true);

    // Save account B by placing it in active slot temporarily
    adapter.writeGenericPassword('gemini', 'antigravity', secretB);
    const savedB = switcher.saveCurrentAccount({
      stateDir,
      homeDir: tmpDir,
      adapter,
      currentEmail: 'bob@example.com',
      label: 'Bob Personal',
    });
    assert.equal(savedB.ok, true);

    // agy.exe running blocks switch
    const blocked = switcher.startColdSwitchAccount({
      stateDir,
      adapter,
      profileId: savedA.profile.id,
      targetAppDir: appDir,
      detectAgyPids: () => [9999],
    });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.agyCliRunning, true);

    // Cold switch back to Alice inline (no process spawn)
    const switched = switcher.startColdSwitchAccount({
      stateDir,
      adapter,
      profileId: savedA.profile.id,
      saveCurrentProfileId: savedB.profile.id,
      targetAppDir: appDir,
      userDataDir,
      agDir,
      homeDir: tmpDir,
      detectAgyPids: () => [],
      inlineForTest: true,
      skipWait: true,
      skipRelaunch: true,
    });
    assert.equal(switched.ok, true);
    assert.equal(adapter.readGenericPassword('gemini', 'antigravity'), secretA);

    const storageAfter = JSON.parse(fs.readFileSync(path.join(userDataDir, 'app_storage.json'), 'utf8'));
    assert.equal(storageAfter['agy.onboarding.lastLoginUsername'], 'alice@example.com');
    assert.equal(storageAfter['enable-wcv-three-layer-stack'], undefined);

    // 2.40+ antigravity-unified dual-slot support
    const geminiDir = path.join(tmpDir, '.gemini');
    fs.mkdirSync(geminiDir, { recursive: true });
    fs.writeFileSync(path.join(geminiDir, coldHelper.UNIFIED_SESSION_FLAG_FILE_NAME), '', 'utf8');
    const unifiedSecret = JSON.stringify({ email: 'uni@example.com', token: 'tok-uni', unified: true });
    adapter.writeGenericPassword('gemini', 'antigravity-unified', unifiedSecret);

    const savedUni = switcher.saveCurrentAccount({
      stateDir,
      adapter,
      geminiDir,
      currentEmail: 'uni@example.com',
      label: 'Unified Account',
    });
    assert.equal(savedUni.ok, true);
    assert.equal(savedUni.profile.tokenSlot, 'unified');
    assert.equal(savedUni.status.activeTokenSlot, 'unified');
    assert.equal(savedUni.status.activeEmail, 'uni@example.com');

    // Cold switch from unified back to legacy clears unified flag and writes legacy slot
    const backToLegacy = switcher.startColdSwitchAccount({
      stateDir,
      adapter,
      geminiDir,
      profileId: savedA.profile.id,
      targetAppDir: appDir,
      userDataDir,
      agDir,
      homeDir: tmpDir,
      detectAgyPids: () => [],
      inlineForTest: true,
      skipWait: true,
      skipRelaunch: true,
    });
    assert.equal(backToLegacy.ok, true);
    assert.equal(fs.existsSync(path.join(geminiDir, coldHelper.UNIFIED_SESSION_FLAG_FILE_NAME)), false);
    assert.equal(adapter.readGenericPassword('gemini', 'antigravity'), secretA);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Windows shell runner detects host-restart commands and executes inline PowerShell', async () => {
  const restart = shellRunner.detectHostRestartCommand('.\\build-hakimi.ps1');
  assert.equal(restart.shouldUseTerminal, true);
  const safeStage = shellRunner.detectHostRestartCommand('.\\build-hakimi.ps1 -StageOnly');
  assert.equal(safeStage.shouldUseTerminal, false);

  if (process.platform === 'win32') {
    const events = [];
    let exitPromiseResolve;
    const exitPromise = new Promise((r) => { exitPromiseResolve = r; });
    const run = shellRunner.startCodeBlockRun({
      command: 'Write-Output "hakimi-win-ok"',
      cwd: process.cwd(),
      language: 'powershell',
      onEvent: (ev) => {
        events.push(ev);
        if (ev.type === 'exit') exitPromiseResolve(ev);
      },
    });
    assert.equal(run.ok, true);
    assert.equal(run.mode, 'inline');
    const exitEv = await exitPromise;
    assert.equal(exitEv.code, 0);
    const out = events.filter((e) => e.type === 'chunk').map((e) => e.text).join('');
    assert.ok(out.includes('hakimi-win-ok'));
  }
});

test('Windows file actions parse C:\\ paths, file:// URIs, #L:C anchors, and block executables on default open', () => {
  const parsedUri = fileActions.parseFileTarget('file:///C:/Users/Test/app.js#L42C7');
  assert.equal(parsedUri.ok, true);
  assert.equal(parsedUri.line, 42);
  assert.equal(parsedUri.column, 7);

  const parsedColon = fileActions.parseFileTarget('src\\index.js:18:4', { cwd: 'C:\\proj' });
  assert.equal(parsedColon.ok, true);
  assert.equal(parsedColon.line, 18);
  assert.equal(parsedColon.column, 4);

  const forbidden = fileActions.parseFileTarget('https://example.com/a.js');
  assert.equal(forbidden.ok, false);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-win-file-test-'));
  try {
    const exeFile = path.join(tmpDir, 'danger.ps1');
    fs.writeFileSync(exeFile, 'echo hi');
    const openBlocked = fileActions.openFileWithApp(exeFile, 'default');
    assert.equal(openBlocked.ok, false);
    assert.equal(openBlocked.status, 'blocked_executable');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Windows icon manager packs valid PNG-in-ICO header and directory entries', () => {
  const fakePng16 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
  const fakePng256 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 5, 6, 7, 8, 9]);
  const ico = iconManager.packPngsIntoIco([
    { size: 256, png: fakePng256 },
    { size: 16, png: fakePng16 },
  ]);
  assert.equal(ico.readUInt16LE(0), 0); // reserved
  assert.equal(ico.readUInt16LE(2), 1); // type = ICO
  assert.equal(ico.readUInt16LE(4), 2); // 2 images
  assert.equal(ico.readUInt8(6), 0); // 256 encoded as 0
  assert.equal(ico.readUInt8(22), 16); // 16x16
});

test('Windows updater parses latest.yml, Atom commits, and rolls back atomic swap on failure', () => {
  const yml = [
    'version: 1.7.0',
    'files:',
    '  - url: Antigravity-1.7.0-x64.zip',
    '    sha512: abcdef123456==',
    '    size: 12345678',
    'path: Antigravity-1.7.0-x64.zip',
    'sha512: abcdef123456==',
  ].join('\n');
  const parsed = builder.parseLatestWinYml(yml);
  assert.equal(parsed.version, '1.7.0');
  const pkg = builder.selectWinPackageFromManifest(parsed, builder.DEFAULT_OFFICIAL_FEED_URL);
  assert.equal(pkg.version, '1.7.0');
  assert.ok(pkg.url.endsWith('/Antigravity-1.7.0-x64.zip'));

  const commits = builder.parseAtomCommits('<entry><id>tag:github.com,2008:Grit::Commit/0123456789abcdef0123456789abcdef01234567</id></entry>');
  assert.deepEqual(commits, ['0123456789abcdef0123456789abcdef01234567']);

  // Atomic swap + rollback verification
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-win-swap-test-'));
  try {
    const target = path.join(tmpDir, 'AntigravityHakimi');
    const staged = path.join(tmpDir, 'staged');
    fs.mkdirSync(path.join(target, 'resources'), { recursive: true });
    fs.mkdirSync(path.join(staged, 'resources'), { recursive: true });
    fs.writeFileSync(path.join(target, 'Antigravity.exe'), 'old');
    fs.writeFileSync(path.join(target, 'resources', 'app.asar'), 'old');
    fs.writeFileSync(path.join(staged, 'Antigravity.exe'), 'new');
    fs.writeFileSync(path.join(staged, 'resources', 'app.asar'), 'new');

    // Injected failure rolls back cleanly
    const failed = upgradeHelper.swapStagedBundleAtomically(staged, target, {
      injectFailure: () => { throw new Error('disk full'); },
    });
    assert.equal(failed.ok, false);
    assert.equal(failed.rolledBack, true);
    assert.equal(fs.readFileSync(path.join(target, 'Antigravity.exe'), 'utf8'), 'old');

    // Normal swap promotes new version
    const ok = upgradeHelper.swapStagedBundleAtomically(staged, target);
    assert.equal(ok.ok, true);
    assert.equal(fs.readFileSync(path.join(target, 'Antigravity.exe'), 'utf8'), 'new');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('install-hakimi.bat exists and fetchAndPrepareOfficialCleanBase verifies SHA-512, extracts ZIP, and reuses single-slot cache', async () => {
  const batPath = path.join(WIN_ROOT, 'install-hakimi.bat');
  assert.equal(fs.existsSync(batPath), true);
  const batText = fs.readFileSync(batPath, 'utf8');
  assert.ok(batText.includes('build-hakimi.ps1'));

  if (process.platform !== 'win32') return;

  const { spawnSync } = require('child_process');
  const crypto = require('crypto');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-win-fetch-test-'));
  try {
    const srcApp = path.join(tmpDir, 'src-app');
    fs.mkdirSync(path.join(srcApp, 'resources'), { recursive: true });
    fs.writeFileSync(path.join(srcApp, 'Antigravity.exe'), 'MZ-official');
    fs.writeFileSync(path.join(srcApp, 'resources', 'app.asar'), 'asar-bytes');

    const zipPath = path.join(tmpDir, 'Antigravity-1.8.0-x64.zip');
    const zipRes = spawnSync('tar.exe', ['-a', '-c', '-f', zipPath, '-C', srcApp, '.'], {
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.equal(zipRes.status, 0, `tar.exe zip creation failed: ${zipRes.stderr}`);

    const sha512 = crypto.createHash('sha512').update(fs.readFileSync(zipPath)).digest('base64');
    const stateDir = path.join(tmpDir, 'state');
    let downloadCalls = 0;

    const fakeYml = [
      'version: 1.8.0',
      'files:',
      '  - url: Antigravity-1.8.0-x64.zip',
      `    sha512: ${sha512}`,
      'path: Antigravity-1.8.0-x64.zip',
      `sha512: ${sha512}`,
    ].join('\n');

    const runFetch = () =>
      builder.fetchAndPrepareOfficialCleanBase({
        stateDir,
        httpGetText: async () => fakeYml,
        httpDownloadFile: async (_url, dest) => {
          downloadCalls++;
          fs.copyFileSync(zipPath, dest);
          return dest;
        },
        verifySigFn: () => ({ ok: true, valid: true, isGoogle: true, status: 'Valid' }),
      });

    const first = await runFetch();
    assert.equal(first.ok, true);
    assert.equal(first.cached, false);
    assert.equal(first.version, '1.8.0');
    assert.equal(downloadCalls, 1);
    assert.equal(fs.existsSync(path.join(first.cleanDir, 'resources', 'app.asar')), true);

    // Second call reuses single-slot clean-base cache without re-downloading
    const second = await runFetch();
    assert.equal(second.ok, true);
    assert.equal(second.cached, true);
    assert.equal(downloadCalls, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('hakimi-updater createNativeUpdaterBridge exposes full dist/updater.js contract including getLastState', () => {
  const updaterMod = require(path.join(WIN_ROOT, 'payload', 'dist', 'hakimi-updater.js'));
  const bridge = updaterMod.createNativeUpdaterBridge();
  assert.equal(typeof bridge.getLastState, 'function');
  assert.deepEqual(bridge.getLastState(), { type: 'idle' });
  assert.equal(typeof bridge.initAutoUpdater, 'function');
  assert.equal(typeof bridge.broadcastState, 'function');
  assert.equal(typeof bridge.setAutoUpdateChecking, 'function');
  assert.equal(typeof bridge.checkForUpdates, 'function');
  assert.equal(typeof bridge.quitAndInstall, 'function');
  assert.equal(typeof bridge.getHostUpdateStatus, 'function');
  assert.equal(typeof bridge.applyHostUpdate, 'function');
  assert.ok(bridge.MenuUpdateStep && bridge.updateActions);
});
