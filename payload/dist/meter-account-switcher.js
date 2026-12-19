'use strict';

/**
 * Windows Credential Manager multi-account cold-switching orchestrator
 * for 哈基米 (Windows).
 *
 * Mirrors the exact IPC & module contract of macOS `meter-account-switcher.js`
 * while storing all OAuth secrets exclusively inside Windows Credential Manager
 * (`advapi32.dll` generic credentials) with zero plaintext tokens on disk.
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const {
  getHakimiAppPath,
  assertNotOfficialAntigravityApp,
} = require('./asar-engine');

const {
  ACTIVE_KEYCHAIN_SERVICE,
  ACTIVE_KEYCHAIN_ACCOUNT,
  ACTIVE_UNIFIED_KEYCHAIN_ACCOUNT,
  UNIFIED_SESSION_FLAG_FILE_NAME,
  VAULT_KEYCHAIN_SERVICE,
  PROFILES_FILE_NAME,
  PROFILES_SCHEMA_VERSION,
  COLD_RESULT_FILE_NAME,
  COLD_HELPER_FILE_NAME,
  isSupportedPlatform,
  getDefaultStateDir,
  getDefaultUserDataDir,
  getDefaultAgDir,
  resolveActiveKeychainSlot,
  isOfficialAntigravityBundle,
  createWindowsCredentialAdapter,
  computeTokenFingerprint,
  extractEmailHintFromSecret,
  extractTierHintFromSecret,
  unwrapStoredTokenJson,
  cleanupAccountLocalResidue,
  executeColdAccountJob,
} = require('./meter-account-cold-helper');

function getProfilesPath(options = {}) {
  const stateDir = options.stateDir ? path.resolve(String(options.stateDir)) : getDefaultStateDir();
  return path.join(stateDir, PROFILES_FILE_NAME);
}

function loadProfilesRegistry(options = {}) {
  const p = getProfilesPath(options);
  try {
    if (fs.existsSync(p)) {
      const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (parsed && typeof parsed === 'object' && Array.isArray(parsed.profiles)) {
        return parsed;
      }
    }
  } catch {}
  return {
    schemaVersion: PROFILES_SCHEMA_VERSION,
    profiles: [],
  };
}

function saveProfilesRegistry(registry, options = {}) {
  const p = getProfilesPath(options);
  try {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    const clean = {
      schemaVersion: PROFILES_SCHEMA_VERSION,
      profiles: Array.isArray(registry?.profiles) ? registry.profiles : [],
    };
    const tmp = `${p}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify(clean, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, p);
    return { ok: true, path: p };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

function detectRunningAgyCliProcesses(options = {}) {
  if (typeof options.detectAgyPids === 'function') {
    return options.detectAgyPids();
  }
  if (process.platform !== 'win32') return [];
  const ps = [
    "$ErrorActionPreference = 'SilentlyContinue'",
    "$procs = Get-CimInstance Win32_Process | Where-Object { ($_.Name -ieq 'agy.exe') -or ($_.CommandLine -and $_.CommandLine -match '--app_data_dir[= ]antigravity-cli') } | Select-Object -ExpandProperty ProcessId",
    "if ($null -eq $procs) { '[]' } else { @($procs) | ConvertTo-Json -Compress }",
  ].join('\n');
  const res = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
    encoding: 'utf8',
    timeout: 6000,
    windowsHide: true,
  });
  if (res.error || res.status !== 0) return [];
  try {
    const parsed = JSON.parse(String(res.stdout || '[]').trim());
    const arr = Array.isArray(parsed) ? parsed : [parsed];
    return arr.map(Number).filter((pid) => Number.isInteger(pid) && pid > 0 && pid !== process.pid);
  } catch {
    return [];
  }
}

function resolveTargetAppBundlePath(options = {}) {
  const target = options.targetAppDir || getHakimiAppPath();
  assertNotOfficialAntigravityApp(target, 'target Hakimi app directory');
  return path.resolve(target);
}

function resolveNodeRuntime() {
  if (process.versions && process.versions.electron && process.execPath) {
    return { bin: process.execPath, env: { ELECTRON_RUN_AS_NODE: '1' } };
  }
  return { bin: process.execPath, env: {} };
}

function extractDetachedHelper(stateDir) {
  const runtimeDir = path.join(stateDir, 'runtime');
  fs.mkdirSync(runtimeDir, { recursive: true });
  const dest = path.join(runtimeDir, COLD_HELPER_FILE_NAME);
  const src = path.join(__dirname, 'meter-account-cold-helper.js');
  fs.writeFileSync(dest, fs.readFileSync(src));
  return dest;
}

function readLastColdResult(stateDir, consume = false) {
  const p = path.join(stateDir, COLD_RESULT_FILE_NAME);
  try {
    if (!fs.existsSync(p)) return null;
    const data = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (consume) {
      try { fs.unlinkSync(p); } catch {}
    }
    return data;
  } catch {
    return null;
  }
}

function syncRemoteHostOnboardingStorage(hostId, email, options = {}) {
  if (!hostId) return false;
  const userDataDir = options.userDataDir || getDefaultUserDataDir();
  const safeId = String(hostId).replace(/[^A-Za-z0-9._-]/g, '_');
  const storagePath = path.join(userDataDir, `app_storage.ssh-${safeId}.json`);
  try {
    let data = {};
    if (fs.existsSync(storagePath)) {
      data = JSON.parse(fs.readFileSync(storagePath, 'utf8')) || {};
    }
    if (email) {
      data['agy.onboarding.lastLoginUsername'] = String(email).trim();
      data['agy.onboarding.lastLoginIsGcpTos'] = 'false';
    } else {
      delete data['agy.onboarding.lastLoginUsername'];
      delete data['agy.onboarding.lastLoginIsGcpTos'];
    }
    fs.mkdirSync(path.dirname(storagePath), { recursive: true });
    fs.writeFileSync(storagePath, JSON.stringify(data, null, 2) + '\n', 'utf8');
    return true;
  } catch {
    return false;
  }
}

function getAccountsStatus(options = {}) {
  const platform = options.platform || process.platform;
  if (!isSupportedPlatform(platform)) {
    return {
      ok: false,
      supported: false,
      hasActiveToken: false,
      profiles: [],
      error: 'Windows 凭据管理器账号切换仅支持 Windows 平台',
    };
  }

  const stateDir = options.stateDir ? path.resolve(String(options.stateDir)) : getDefaultStateDir();
  const adapter = options.adapter || createWindowsCredentialAdapter();
  const registry = loadProfilesRegistry({ stateDir });
  const activeSlot = resolveActiveKeychainSlot(options);
  const hasActiveToken = adapter.hasGenericPassword(activeSlot.service, activeSlot.account);

  let activeEmail = '';
  let activeFingerprint = '';
  let activeTier = '';
  if (hasActiveToken && options.readActiveSecret !== false) {
    try {
      const secret = adapter.readGenericPassword(activeSlot.service, activeSlot.account);
      if (secret) {
        activeEmail = extractEmailHintFromSecret(secret);
        activeFingerprint = computeTokenFingerprint(secret);
        activeTier = extractTierHintFromSecret(secret);
      }
    } catch {}
  }

  const uiEmail = String(options.currentEmail || options.email || '').trim().toLowerCase();
  const keychainLiveMismatch = Boolean(activeEmail && uiEmail && activeEmail !== uiEmail);
  const agyCliPids = detectRunningAgyCliProcesses(options);
  const lastColdResult = readLastColdResult(stateDir, options.consumeLastResult === true);

  const effectiveEmail = activeEmail || (!keychainLiveMismatch ? uiEmail : '') || '';
  let activeProfile = null;
  if (hasActiveToken) {
    activeProfile =
      registry.profiles.find(
        (p) =>
          (activeFingerprint && p.tokenFingerprint && p.tokenFingerprint === activeFingerprint) ||
          (effectiveEmail && p.email && p.email.toLowerCase() === effectiveEmail)
      ) || null;
  }

  // Sync latest tier name into matched active profile (only when identity matches)
  const uiTier = String(options.currentTierName || options.tierName || '').trim();
  if (!keychainLiveMismatch && uiTier && activeProfile && activeProfile.tierName !== uiTier) {
    activeProfile.tierName = uiTier;
    saveProfilesRegistry(registry, { stateDir });
  }

  const profiles = registry.profiles.map((p) => {
    let vaultPresent = false;
    try {
      vaultPresent = adapter.hasGenericPassword(VAULT_KEYCHAIN_SERVICE, p.id);
    } catch {
      vaultPresent = false;
    }
    const isActive = Boolean(activeProfile && activeProfile.id === p.id);
    return {
      ...p,
      isActive,
      isCurrent: isActive,
      vaultPresent,
      hasVaultSecret: vaultPresent,
    };
  });

  const resolvedTier = (!keychainLiveMismatch ? uiTier : '') || activeTier || activeProfile?.tierName || '';

  return {
    ok: true,
    supported: true,
    scope: 'local',
    backend: 'windows-credential-manager',
    hasActiveToken,
    activeTokenSlot: activeSlot.slot,
    activePresent: hasActiveToken,
    activeFingerprint: activeFingerprint || activeProfile?.tokenFingerprint || null,
    activeEmail: effectiveEmail || activeProfile?.email || null,
    activeTierName: resolvedTier,
    activeTier: resolvedTier,
    activeProfileId: activeProfile ? activeProfile.id : null,
    currentUnsaved: Boolean(hasActiveToken && !activeProfile),
    keychainLiveMismatch,
    liveSessionEmail: keychainLiveMismatch ? uiEmail : null,
    agyCliRunning: agyCliPids.length > 0,
    agyCliPids,
    lastColdResult,
    profiles,
  };
}

function getRemoteAccountsStatus(options = {}) {
  const stateDir = options.stateDir ? path.resolve(String(options.stateDir)) : getDefaultStateDir();
  const adapter = options.adapter || createWindowsCredentialAdapter();
  const registry = loadProfilesRegistry({ stateDir });
  const remoteEmail = String(options.currentEmail || '').trim().toLowerCase();
  const hasActiveToken = Boolean(options.remoteSignedIn);

  const profiles = registry.profiles
    .map((p) => {
      const vaultPresent = adapter.hasGenericPassword(VAULT_KEYCHAIN_SERVICE, p.id);
      const isActive = Boolean(hasActiveToken && remoteEmail && p.email && p.email.toLowerCase() === remoteEmail);
      return {
        ...p,
        isActive,
        isCurrent: isActive,
        vaultPresent,
        hasVaultSecret: vaultPresent,
      };
    })
    .filter((p) => p.vaultPresent);

  const activeProfile = profiles.find((p) => p.isActive) || null;
  const activeTierName = String(options.currentTierName || '').trim();

  return {
    ok: true,
    supported: isSupportedPlatform(options.platform || process.platform),
    scope: 'ssh',
    readOnlyVault: true,
    hasActiveToken,
    remoteHostId: options.remoteHostId || '',
    remoteLabel: options.remoteLabel || '',
    remoteSignedIn: hasActiveToken,
    remoteStatusKnown: Boolean(options.remoteStatusKnown),
    remoteSwitchInFlight: Boolean(options.remoteSwitchInFlight),
    activeEmail: remoteEmail || null,
    activeTierName,
    activeTier: activeTierName,
    activeProfileId: activeProfile ? activeProfile.id : null,
    currentUnsaved: Boolean(hasActiveToken && !activeProfile),
    lastColdResult: options.lastColdResult || null,
    profiles,
  };
}

function prepareRemoteSwitchAccountPayload(options = {}) {
  const stateDir = options.stateDir ? path.resolve(String(options.stateDir)) : getDefaultStateDir();
  const adapter = options.adapter || createWindowsCredentialAdapter();
  const registry = loadProfilesRegistry({ stateDir });
  const targetId = options.targetId || options.id || options.profileId;
  const profile = registry.profiles.find((p) => p.id === targetId);
  if (!profile) return { ok: false, error: '未找到目标账号配置' };
  const secret = adapter.readGenericPassword(VAULT_KEYCHAIN_SERVICE, profile.id);
  if (!secret) return { ok: false, error: 'Windows 凭据管理器中未找到该账号快照' };
  return {
    ok: true,
    profile,
    secret,
    email: profile.email || extractEmailHintFromSecret(secret),
  };
}

function saveCurrentAccount(options = {}) {
  const stateDir = options.stateDir ? path.resolve(String(options.stateDir)) : getDefaultStateDir();
  const adapter = options.adapter || createWindowsCredentialAdapter();
  const activeSlot = resolveActiveKeychainSlot(options);
  const secret = adapter.readGenericPassword(activeSlot.service, activeSlot.account);
  if (!secret) {
    return { ok: false, supported: true, error: '当前 Windows 凭据管理器中没有已登录的 Antigravity 账号凭据' };
  }

  const credEmail = extractEmailHintFromSecret(secret);
  const uiEmail = String(options.currentEmail || options.email || '').trim().toLowerCase();
  if (credEmail && uiEmail && credEmail !== uiEmail) {
    return {
      ok: false,
      supported: true,
      keychainLiveMismatch: true,
      error: `检测到凭据邮箱 (${credEmail}) 与当前界面邮箱 (${uiEmail}) 不一致，已阻止覆盖保存以防串号`,
    };
  }

  const email = credEmail || uiEmail || '';
  const tierName = String(options.currentTierName || options.tierName || '').trim();
  const fingerprint = computeTokenFingerprint(secret);
  const registry = loadProfilesRegistry({ stateDir });
  const now = new Date().toISOString();

  let profile = registry.profiles.find(
    (p) => (email && p.email && p.email.toLowerCase() === email) || (fingerprint && p.tokenFingerprint === fingerprint)
  );

  if (profile) {
    profile.email = email || profile.email;
    profile.label = String(options.label || profile.label || email || '账号').trim();
    profile.tierName = tierName || profile.tierName || '';
    profile.tokenFingerprint = fingerprint;
    profile.tokenSlot = activeSlot.slot;
    profile.updatedAt = now;
  } else {
    profile = {
      id: `acc-${crypto.randomBytes(6).toString('hex')}`,
      email,
      label: String(options.label || email || `账号 ${registry.profiles.length + 1}`).trim(),
      tierName,
      tokenFingerprint: fingerprint,
      tokenSlot: activeSlot.slot,
      createdAt: now,
      updatedAt: now,
      lastUsedAt: now,
    };
    registry.profiles.push(profile);
  }

  adapter.writeGenericPassword(VAULT_KEYCHAIN_SERVICE, profile.id, secret);
  const saved = saveProfilesRegistry(registry, { stateDir });
  if (!saved.ok) return { ok: false, supported: true, error: saved.error };

  return {
    ok: true,
    supported: true,
    profile,
    profiles: registry.profiles,
    status: getAccountsStatus({
      ...options,
      stateDir,
      adapter,
      currentEmail: profile.email,
      currentTierName: profile.tierName,
    }),
  };
}

function launchDetachedColdJob(job, options = {}) {
  if (options.inlineForTest) {
    return executeColdAccountJob(job, options);
  }
  const stateDir = job.stateDir || getDefaultStateDir();
  const helperPath = extractDetachedHelper(stateDir);
  const jobPath = path.join(stateDir, `cold-switch-job-${process.pid}-${Date.now()}.json`);
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(jobPath, JSON.stringify(job, null, 2), 'utf8');

  const runtime = resolveNodeRuntime();
  const spawnImpl = options.spawn || spawn;
  const child = spawnImpl(runtime.bin, [helperPath, '--job', jobPath], {
    env: { ...process.env, ...runtime.env },
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  child.unref?.();
  return { ok: true, coldSwitching: true, pid: child.pid || null };
}

function startColdSwitchAccount(options = {}) {
  const agyPids = detectRunningAgyCliProcesses(options);
  if (agyPids.length > 0 && !options.ignoreAgyCli) {
    return {
      ok: false,
      supported: true,
      agyCliRunning: true,
      agyCliPids: agyPids,
      error: `检测到正在运行的 agy.exe CLI (PID: ${agyPids.join(', ')})，请先退出后再切换账号`,
    };
  }

  const stateDir = options.stateDir ? path.resolve(String(options.stateDir)) : getDefaultStateDir();
  const adapter = options.adapter || createWindowsCredentialAdapter();
  const registry = loadProfilesRegistry({ stateDir });
  const targetId = options.targetId || options.id || options.profileId;
  const target = registry.profiles.find((p) => p.id === targetId);
  if (!target) return { ok: false, supported: true, error: '未找到目标账号配置' };
  if (!adapter.hasGenericPassword(VAULT_KEYCHAIN_SERVICE, target.id)) {
    return { ok: false, supported: true, error: '目标账号在 Windows 凭据管理器中已不存在' };
  }

  const targetAppDir = resolveTargetAppBundlePath(options);
  if (isOfficialAntigravityBundle(targetAppDir)) {
    return { ok: false, supported: true, error: '拒绝操作官方 Antigravity 安装目录' };
  }

  const job = {
    action: 'switch',
    targetProfileId: target.id,
    targetEmail: target.email || '',
    targetTokenSlot: target.tokenSlot || '',
    saveCurrentProfileId: options.saveCurrentProfileId || null,
    targetAppDir,
    stateDir,
    userDataDir: options.userDataDir || getDefaultUserDataDir(),
    agDir: options.agDir || getDefaultAgDir(),
    geminiDir: options.geminiDir || undefined,
    homeDir: options.homeDir || os.homedir(),
  };

  return launchDetachedColdJob(job, options);
}

function startColdPrepareAddAccount(options = {}) {
  const agyPids = detectRunningAgyCliProcesses(options);
  if (agyPids.length > 0 && !options.ignoreAgyCli) {
    return {
      ok: false,
      supported: true,
      agyCliRunning: true,
      agyCliPids: agyPids,
      error: `检测到正在运行的 agy.exe CLI (PID: ${agyPids.join(', ')})，请先退出后再添加账号`,
    };
  }

  const stateDir = options.stateDir ? path.resolve(String(options.stateDir)) : getDefaultStateDir();
  const targetAppDir = resolveTargetAppBundlePath(options);
  const job = {
    action: 'prepare_add',
    saveCurrentProfileId: options.saveCurrentProfileId || null,
    targetAppDir,
    stateDir,
    userDataDir: options.userDataDir || getDefaultUserDataDir(),
    agDir: options.agDir || getDefaultAgDir(),
    homeDir: options.homeDir || os.homedir(),
  };

  return launchDetachedColdJob(job, options);
}

function renameAccount(options = {}) {
  const stateDir = options.stateDir ? path.resolve(String(options.stateDir)) : getDefaultStateDir();
  const registry = loadProfilesRegistry({ stateDir });
  const targetId = options.targetId || options.id || options.profileId;
  const profile = registry.profiles.find((p) => p.id === targetId);
  if (!profile) return { ok: false, error: '未找到指定账号' };
  const nextLabel = String(options.label || '').trim();
  if (!nextLabel) return { ok: false, error: '备注名不能为空' };
  profile.label = nextLabel.slice(0, 64);
  profile.updatedAt = new Date().toISOString();
  const saved = saveProfilesRegistry(registry, { stateDir });
  return saved.ok ? { ok: true, profile, status: getAccountsStatus({ ...options, stateDir }) } : { ok: false, error: saved.error };
}

function removeAccount(options = {}) {
  const stateDir = options.stateDir ? path.resolve(String(options.stateDir)) : getDefaultStateDir();
  const adapter = options.adapter || createWindowsCredentialAdapter();
  const registry = loadProfilesRegistry({ stateDir });
  const targetId = options.targetId || options.id || options.profileId;
  const idx = registry.profiles.findIndex((p) => p.id === targetId);
  if (idx < 0) return { ok: false, error: '未找到指定账号' };
  const [removed] = registry.profiles.splice(idx, 1);
  try {
    adapter.deleteGenericPassword(VAULT_KEYCHAIN_SERVICE, removed.id);
  } catch {}
  const saved = saveProfilesRegistry(registry, { stateDir });
  return saved.ok ? { ok: true, removed, status: getAccountsStatus({ ...options, stateDir, adapter }) } : { ok: false, error: saved.error };
}

function touchProfileLastUsed(profileId, options = {}) {
  if (!profileId) return false;
  const stateDir = options.stateDir ? path.resolve(String(options.stateDir)) : getDefaultStateDir();
  const registry = loadProfilesRegistry({ stateDir });
  const now = new Date().toISOString();
  let matched = false;
  for (const p of registry.profiles) {
    if (p.id === profileId) {
      p.lastUsedAt = now;
      matched = true;
    }
  }
  if (!matched) return false;
  return Boolean(saveProfilesRegistry(registry, { stateDir }).ok);
}

module.exports = {
  ACTIVE_KEYCHAIN_SERVICE,
  ACTIVE_KEYCHAIN_ACCOUNT,
  ACTIVE_UNIFIED_KEYCHAIN_ACCOUNT,
  UNIFIED_SESSION_FLAG_FILE_NAME,
  VAULT_KEYCHAIN_SERVICE,
  PROFILES_FILE_NAME,
  isSupportedPlatform,
  createWindowsCredentialAdapter,
  computeTokenFingerprint,
  extractEmailHintFromSecret,
  extractTierHintFromSecret,
  unwrapStoredTokenJson,
  syncRemoteHostOnboardingStorage,
  getProfilesPath,
  loadProfilesRegistry,
  saveProfilesRegistry,
  detectRunningAgyCliProcesses,
  cleanupAccountLocalResidue,
  resolveTargetAppBundlePath,
  resolveNodeRuntime,
  getAccountsStatus,
  getRemoteAccountsStatus,
  prepareRemoteSwitchAccountPayload,
  touchProfileLastUsed,
  saveCurrentAccount,
  startColdSwitchAccount,
  startColdPrepareAddAccount,
  executeColdAccountJob,
  renameAccount,
  removeAccount,
};
