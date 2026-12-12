'use strict';

/**
 * Dual-source update checker, staged upgrade state machine, and `dist/updater.js`
 * module-boundary takeover bridge for 哈基米 (Windows).
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const asarEngine = require('./asar-engine');
const builder = require('./hakimi-builder');
const upgradeHelper = require('./hakimi-upgrade-helper');
const { readBundleShortVersion } = require('./modules-config');

const UPDATER_CHANGED_CHANNEL = 'context-meter:hakimi-upgrade-changed';
const MenuUpdateStep = {
  CheckForUpdates: 'check-for-updates',
  CheckingForUpdates: 'checking-for-updates',
  DownloadingUpdate: 'downloading-update',
  RestartToUpdate: 'restart-to-update',
  IDLE: 'idle',
  CHECKING: 'checking',
  READY: 'ready',
  ERROR: 'error',
};

function resolveCurrentBundlePath(options = {}) {
  return path.resolve(String(options.appDir || asarEngine.getHakimiAppPath()));
}

function resolveWorkerRuntime() {
  if (process.versions && process.versions.electron && process.execPath) {
    return { bin: process.execPath, env: { ELECTRON_RUN_AS_NODE: '1' } };
  }
  return { bin: process.execPath, env: {} };
}

function createHakimiUpdater(options = {}) {
  const listeners = new Set();
  let state = {
    supported: process.platform === 'win32',
    platform: process.platform,
    step: MenuUpdateStep.IDLE,
    checking: false,
    readyToInstall: false,
    currentOfficialVersion: null,
    latestOfficialVersion: null,
    currentHakimiCommit: null,
    latestHakimiCommit: null,
    stagedAppDir: null,
    lastCheckedAt: null,
    lastError: null,
    skippedOfficialVersion: null,
  };
  let scheduleTimer = null;

  const emit = () => {
    const snap = buildStatusSnapshot();
    for (const fn of listeners) {
      try { fn(snap); } catch {}
    }
  };

  function buildStatusSnapshot() {
    const appDir = resolveCurrentBundlePath(options);
    const meta = builder.readBuildMeta(appDir);
    return {
      ok: true,
      ...state,
      appDir,
      currentOfficialVersion: state.currentOfficialVersion || meta?.officialVersion || readBundleShortVersion(appDir),
      currentHakimiCommit: state.currentHakimiCommit || meta?.hakimiCommit || null,
    };
  }

  async function checkAndStageUpgrade(checkOpts = {}) {
    if (state.checking) return buildStatusSnapshot();
    state.checking = true;
    state.step = MenuUpdateStep.CHECKING;
    state.lastError = null;
    emit();

    try {
      const appDir = resolveCurrentBundlePath(options);
      const meta = builder.readBuildMeta(appDir);
      const curOfficial = meta?.officialVersion || readBundleShortVersion(appDir) || '';
      const curCommit = meta?.hakimiCommit || '';
      state.currentOfficialVersion = curOfficial || null;
      state.currentHakimiCommit = curCommit || null;

      // 1. Check official Windows feed (`latest.yml`)
      const feedUrl = builder.resolveOfficialFeedUrl(appDir);
      let latestOfficial = curOfficial;
      try {
        const ymlText = await (options.httpGetText || builder.httpGetText)(`${feedUrl}latest.yml`, {
          allowUrlFn: (u) => builder.isAllowedOfficialUrl(u, feedUrl),
        });
        const manifest = builder.parseLatestWinYml(ymlText);
        if (manifest.version) latestOfficial = manifest.version;
      } catch (err) {
        if (checkOpts.manual) state.lastError = `检查官方更新源失败: ${err.message}`;
      }
      state.latestOfficialVersion = latestOfficial || null;

      // 2. Check GitHub main commit via public Atom feed
      let latestCommit = curCommit;
      try {
        const gh = await builder.fetchLatestGithubMainCommit({
          httpGetText: options.httpGetText,
        });
        if (gh.sha) latestCommit = gh.sha;
      } catch {}
      state.latestHakimiCommit = latestCommit || null;
      state.lastCheckedAt = new Date().toISOString();

      const officialAhead = Boolean(curOfficial && latestOfficial && builder.compareSemver(latestOfficial, curOfficial) > 0);
      const hakimiAhead = Boolean(curCommit && latestCommit && curCommit.toLowerCase() !== latestCommit.toLowerCase());

      // 3. If a clean official source dir is available locally and ahead, stage sandbox build
      const localOfficialDir = asarEngine.findOfficialWindowsInstallDir();
      const localOfficialVer = localOfficialDir ? readBundleShortVersion(localOfficialDir) : null;
      if (
        localOfficialDir &&
        localOfficialVer &&
        curOfficial &&
        builder.compareSemver(localOfficialVer, curOfficial) > 0 &&
        state.skippedOfficialVersion !== localOfficialVer
      ) {
        const paths = builder.getUpdaterPaths(options);
        const stagedDir = path.join(paths.stagingDir, `hakimi-${localOfficialVer}-${Date.now()}`);
        try {
          builder.stageWindowsHakimiFromCleanDir({
            srcDir: localOfficialDir,
            stagedDir,
            officialVersion: localOfficialVer,
            hakimiCommit: latestCommit || curCommit,
            skipConfig: true,
          });
          state.stagedAppDir = stagedDir;
          state.readyToInstall = true;
          state.step = MenuUpdateStep.READY;
        } catch (stageErr) {
          state.skippedOfficialVersion = localOfficialVer;
          state.lastError = `沙盒试构建不兼容 (${localOfficialVer}): ${stageErr.message}`;
          state.step = MenuUpdateStep.ERROR;
          upgradeHelper.rmDirSafe(stagedDir);
        }
      } else {
        state.step = (officialAhead || hakimiAhead) ? MenuUpdateStep.IDLE : MenuUpdateStep.IDLE;
      }
    } catch (err) {
      state.lastError = err?.message || String(err);
      state.step = MenuUpdateStep.ERROR;
    } finally {
      state.checking = false;
      emit();
    }

    return buildStatusSnapshot();
  }

  function installStagedUpgrade(installOpts = {}) {
    if (!state.readyToInstall || !state.stagedAppDir) {
      return { ok: false, error: '当前没有已验证通过的待安装更新' };
    }
    const appDir = resolveCurrentBundlePath(options);
    asarEngine.assertNotOfficialAntigravityApp(appDir, 'install staged upgrade');
    const paths = builder.getUpdaterPaths(options);
    const runtimeDir = path.join(paths.stateDir, 'runtime');
    fs.mkdirSync(runtimeDir, { recursive: true });
    const helperDest = path.join(runtimeDir, upgradeHelper.UPGRADE_HELPER_FILE_NAME);
    fs.writeFileSync(helperDest, fs.readFileSync(path.join(__dirname, 'hakimi-upgrade-helper.js')));

    const job = {
      stagedAppDir: state.stagedAppDir,
      targetAppDir: appDir,
      stateDir: paths.stateDir,
      userDataDir: upgradeHelper.getDefaultUserDataDir(),
      version: state.latestOfficialVersion || '',
    };

    if (installOpts.inlineForTest) {
      return upgradeHelper.executeColdUpgradeJob(job, installOpts);
    }

    const jobPath = path.join(paths.stateDir, `upgrade-job-${process.pid}-${Date.now()}.json`);
    fs.writeFileSync(jobPath, JSON.stringify(job, null, 2), 'utf8');
    const runtime = resolveWorkerRuntime();
    const child = spawn(runtime.bin, [helperDest, '--job', jobPath], {
      env: { ...process.env, ...runtime.env },
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref?.();
    return { ok: true, installing: true, pid: child.pid || null };
  }

  function initialize() {
    try { builder.cleanupOrphanStagingDirs(options); } catch {}
    if (!scheduleTimer) {
      scheduleTimer = setInterval(() => {
        void checkAndStageUpgrade({ manual: false });
      }, 6 * 60 * 60 * 1000);
      scheduleTimer.unref?.();
    }
  }

  function stopAutoSchedule() {
    if (scheduleTimer) {
      clearInterval(scheduleTimer);
      scheduleTimer = null;
    }
  }

  function createNativeUpdaterBridge() {
    const idleState = { type: 'idle' };
    const checkForUpdates = (isManual = false) => {
      void checkAndStageUpgrade({ manual: Boolean(isManual) });
      return true;
    };
    const quitAndInstall = async () => {
      if (state.readyToInstall) {
        installStagedUpgrade();
        return true;
      }
      return false;
    };
    const updateActions = {
      [MenuUpdateStep.CheckForUpdates]: () => checkForUpdates(true),
      [MenuUpdateStep.CheckingForUpdates]: undefined,
      [MenuUpdateStep.DownloadingUpdate]: undefined,
      [MenuUpdateStep.RestartToUpdate]: () => void quitAndInstall(),
    };

    return {
      MenuUpdateStep,
      updateActions,
      start() {
        initialize();
      },
      setAutoUpdateChecking(enabled) {
        if (enabled) initialize();
        else stopAutoSchedule();
      },
      broadcastState() {
        // Intentionally suppress native updater state broadcasts
      },
      getLastState() {
        return idleState;
      },
      initAutoUpdater() {
        initialize();
      },
      checkForUpdates,
      quitAndInstall,
      getHostUpdateStatus() {
        const snap = buildStatusSnapshot();
        const cur = snap.currentOfficialVersion || '0.0.0';
        const readyVer = snap.readyToInstall ? snap.latestOfficialVersion : null;
        return {
          currentVersion: cur,
          latestVersion: readyVer || cur,
          updateAvailable: Boolean(snap.readyToInstall),
        };
      },
      applyHostUpdate() {
        if (state.readyToInstall) {
          const res = installStagedUpgrade();
          return Boolean(res && res.ok);
        }
        void checkAndStageUpgrade({ manual: false });
        return true;
      },
    };
  }

  return {
    getStatus: buildStatusSnapshot,
    checkAndStageUpgrade,
    installStagedUpgrade,
    initialize,
    stopAutoSchedule,
    onStatusChange(fn) {
      if (typeof fn === 'function') listeners.add(fn);
      return () => listeners.delete(fn);
    },
    createNativeUpdaterBridge,
  };
}

let singletonUpdater = null;
function getDefaultUpdater() {
  if (!singletonUpdater) singletonUpdater = createHakimiUpdater();
  return singletonUpdater;
}

module.exports = {
  UPDATER_CHANGED_CHANNEL,
  MenuUpdateStep,
  resolveCurrentBundlePath,
  resolveWorkerRuntime,
  createHakimiUpdater,
  getDefaultUpdater,
  createNativeUpdaterBridge() {
    return getDefaultUpdater().createNativeUpdaterBridge();
  },
};
