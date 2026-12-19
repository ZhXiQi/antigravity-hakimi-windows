#!/usr/bin/env node
'use strict';

/**
 * Self-contained detached cold-switch worker & Windows Credential Manager primitives
 * for 哈基米 (Windows) multi-account switching.
 *
 * IMPORTANT:
 * - Uses ONLY Node.js built-in modules (`crypto`, `fs`, `os`, `path`, `child_process`)
 *   so it can be extracted from `app.asar` and executed completely detached after
 *   the desktop app has fully exited.
 * - Never writes plaintext OAuth tokens to disk, command-line arguments, or logs;
 *   secrets move strictly via stdin to PowerShell invoking `advapi32.dll`
 *   (`CredReadW`, `CredWriteW`, `CredDeleteW`) using `go-keyring`'s `service:account`
 *   generic credential format (`gemini:antigravity`).
 * - Preserves `installation_id`, `antigravity_state.pbtxt`, and shared conversation history.
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const ACTIVE_KEYCHAIN_SERVICE = 'gemini';
const ACTIVE_KEYCHAIN_ACCOUNT = 'antigravity';
const ACTIVE_UNIFIED_KEYCHAIN_ACCOUNT = 'antigravity-unified';
const UNIFIED_SESSION_FLAG_FILE_NAME = 'antigravity-unified-session';
const TOKEN_SLOT_LEGACY = 'legacy';
const TOKEN_SLOT_UNIFIED = 'unified';
const VAULT_KEYCHAIN_SERVICE = 'antigravity-hakimi-accounts';
const PROFILES_FILE_NAME = 'account-profiles-v1.json';
const PROFILES_SCHEMA_VERSION = '1.0.0';
const COLD_RESULT_FILE_NAME = 'cold-switch-last-result.json';
const COLD_LOCK_FILE_NAME = 'cold-switch.lock';
const COLD_HELPER_FILE_NAME = 'cold-switch-helper.js';
const COLD_LOG_FILE_NAME = 'cold-switch.log';
const GO_KEYRING_B64_PREFIX = 'go-keyring-base64:';

const MENDEL_APP_STORAGE_KEYS = [
  'enable-wcv-three-layer-stack',
  'enable-remote-control-hub-browser-stream',
  'enable-agy-hub-cua-macos',
];

const ONBOARDING_APP_STORAGE_KEYS = [
  'agy.onboarding.lastLoginUsername',
  'agy.onboarding.lastLoginIsGcpTos',
];

const LEGACY_ONBOARDING_APP_STORAGE_KEYS = [
  'jetski.onboarding.lastLoginUsername',
  'jetski.onboarding.lastLoginIsGcpTos',
];

const ACCOUNT_SCOPED_APP_STORAGE_KEYS = [
  ...ONBOARDING_APP_STORAGE_KEYS,
  ...MENDEL_APP_STORAGE_KEYS,
];

const RELAUNCH_STRIP_ENV_KEYS = [
  'ELECTRON_RUN_AS_NODE',
  'ELECTRON_NO_ASAR',
  'NODE_OPTIONS',
  'ELECTRON_OZONE_PLATFORM_HINT',
  'DEV_URL',
];

function isSupportedPlatform(platform = process.platform) {
  return platform === 'win32';
}

function getDefaultStateDir(platform = process.platform, env = process.env, homeDir = os.homedir()) {
  const override = env.AG_METER_STATE_DIR || env.HAKIMI_STATE_DIR || env.ANTIGRAVITY_METER_STATE_DIR;
  if (override && String(override).trim()) return path.resolve(String(override).trim());
  if (platform === 'win32') {
    return path.join(env.LOCALAPPDATA || path.join(homeDir, 'AppData', 'Local'), 'AntigravityContextMeter');
  }
  return path.join(homeDir, '.local', 'state', 'AntigravityContextMeter');
}

function getDefaultUserDataDir(platform = process.platform, env = process.env, homeDir = os.homedir()) {
  if (platform === 'win32') {
    return path.join(env.APPDATA || path.join(homeDir, 'AppData', 'Roaming'), 'Antigravity');
  }
  return path.join(env.XDG_CONFIG_HOME || path.join(homeDir, '.config'), 'Antigravity');
}

function getDefaultAgDir(env = process.env, homeDir = os.homedir()) {
  if (env.AG_DIR && String(env.AG_DIR).trim()) return path.resolve(String(env.AG_DIR).trim());
  return path.join(homeDir, '.gemini', 'antigravity');
}

function resolveGeminiDir(options = {}) {
  if (options.geminiDir && String(options.geminiDir).trim()) {
    return path.resolve(String(options.geminiDir).trim());
  }
  const homeDir = options.homeDir ? path.resolve(String(options.homeDir)) : os.homedir();
  return path.join(homeDir, '.gemini');
}

function getUnifiedSessionFlagPath(options = {}) {
  return path.join(resolveGeminiDir(options), UNIFIED_SESSION_FLAG_FILE_NAME);
}

function normalizeTokenSlot(raw) {
  if (raw === TOKEN_SLOT_UNIFIED || raw === TOKEN_SLOT_LEGACY) return raw;
  return '';
}

function getKeychainSlotDescriptor(slot, options = {}) {
  const isUnified = normalizeTokenSlot(slot) === TOKEN_SLOT_UNIFIED;
  return {
    slot: isUnified ? TOKEN_SLOT_UNIFIED : TOKEN_SLOT_LEGACY,
    service: ACTIVE_KEYCHAIN_SERVICE,
    account: isUnified ? ACTIVE_UNIFIED_KEYCHAIN_ACCOUNT : ACTIVE_KEYCHAIN_ACCOUNT,
    isUnified,
    flagPath: getUnifiedSessionFlagPath(options),
  };
}

function resolveActiveKeychainSlot(options = {}) {
  const flagPath = getUnifiedSessionFlagPath(options);
  return getKeychainSlotDescriptor(
    fs.existsSync(flagPath) ? TOKEN_SLOT_UNIFIED : TOKEN_SLOT_LEGACY,
    options
  );
}

function syncUnifiedSessionFlag(flagPath, enabled) {
  try {
    if (enabled) {
      if (!fs.existsSync(flagPath)) {
        fs.mkdirSync(path.dirname(flagPath), { recursive: true });
        fs.writeFileSync(flagPath, '', 'utf8');
      }
      return { ok: true };
    }
    if (fs.existsSync(flagPath)) fs.unlinkSync(flagPath);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err?.message || '同步统一会话标记文件失败' };
  }
}

function extractTokenSlotFromSecret(secret) {
  const parsed = unwrapStoredTokenJson(secret);
  return parsed && parsed.unified === true ? TOKEN_SLOT_UNIFIED : '';
}

function resolveTokenSlotForSecret(secret, recordedSlot) {
  return extractTokenSlotFromSecret(secret) || normalizeTokenSlot(recordedSlot) || TOKEN_SLOT_LEGACY;
}

function isOfficialAntigravityBundle(targetPath) {
  if (!targetPath || typeof targetPath !== 'string') return false;
  const norm = path.resolve(targetPath).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  if (
    /(?:^|\/)programs\/antigravity(?:\.orig)?(?:\/|$)/i.test(norm) ||
    /(?:^|\/)program files(?: \(x86\))?\/antigravity(?:\.orig)?(?:\/|$)/i.test(norm) ||
    /(?:^|\/)appdata\/local\/antigravity(?:\.orig)?(?:\/|$)/i.test(norm) ||
    norm === '/applications/antigravity.app' ||
    norm.startsWith('/applications/antigravity.app/') ||
    norm === '/applications/antigravity.app.orig' ||
    norm.startsWith('/applications/antigravity.app.orig/')
  ) {
    return true;
  }
  return false;
}

function formatWinCredTarget(service, account) {
  const svc = String(service || '').trim();
  const acc = String(account || '').trim();
  if (!svc || !acc) throw new Error('Credential service and account are required');
  if (/[\r\n\0]/.test(svc) || /[\r\n\0]/.test(acc)) {
    throw new Error('Credential parameters contain illegal control characters');
  }
  return `${svc}:${acc}`;
}

/**
 * PowerShell C# P/Invoke wrapper for Windows Credential Manager (`advapi32.dll`).
 * Reads a single JSON object from STDIN so secrets never appear in process arguments or files.
 */
const WINCRED_PS_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class HakimiWinCred {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct CREDENTIAL {
    public uint Flags;
    public uint Type;
    public string TargetName;
    public string Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public uint CredentialBlobSize;
    public IntPtr CredentialBlob;
    public uint Persist;
    public uint AttributeCount;
    public IntPtr Attributes;
    public string TargetAlias;
    public string UserName;
  }

  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern bool CredReadW(string target, uint type, uint flags, out IntPtr credentialPtr);

  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern bool CredWriteW([In] ref CREDENTIAL userCredential, uint flags);

  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern bool CredDeleteW(string target, uint type, uint flags);

  [DllImport("advapi32.dll", SetLastError = true)]
  public static extern void CredFree(IntPtr cred);

  public static string ReadBase64(string target, out bool found, out int errCode) {
    IntPtr ptr;
    if (!CredReadW(target, 1, 0, out ptr)) {
      errCode = Marshal.GetLastWin32Error();
      found = false;
      return null;
    }
    try {
      CREDENTIAL cred = (CREDENTIAL)Marshal.PtrToStructure(ptr, typeof(CREDENTIAL));
      found = true;
      errCode = 0;
      if (cred.CredentialBlobSize == 0 || cred.CredentialBlob == IntPtr.Zero) return "";
      byte[] bytes = new byte[cred.CredentialBlobSize];
      Marshal.Copy(cred.CredentialBlob, bytes, 0, (int)cred.CredentialBlobSize);
      return Convert.ToBase64String(bytes);
    } finally {
      CredFree(ptr);
    }
  }

  public static bool WriteBase64(string target, string userName, string b64, out int errCode) {
    byte[] bytes = Convert.FromBase64String(b64 ?? "");
    IntPtr blob = Marshal.AllocCoTaskMem(bytes.Length > 0 ? bytes.Length : 1);
    try {
      if (bytes.Length > 0) Marshal.Copy(bytes, 0, blob, bytes.Length);
      CREDENTIAL cred = new CREDENTIAL();
      cred.Type = 1;
      cred.TargetName = target;
      cred.UserName = userName;
      cred.CredentialBlobSize = (uint)bytes.Length;
      cred.CredentialBlob = blob;
      cred.Persist = 2;
      if (!CredWriteW(ref cred, 0)) {
        errCode = Marshal.GetLastWin32Error();
        return false;
      }
      errCode = 0;
      return true;
    } finally {
      Marshal.FreeCoTaskMem(blob);
    }
  }

  public static bool Delete(string target, out int errCode) {
    if (!CredDeleteW(target, 1, 0)) {
      errCode = Marshal.GetLastWin32Error();
      return false;
    }
    errCode = 0;
    return true;
  }
}
"@

$inputRaw = [Console]::In.ReadToEnd()
$req = $inputRaw | ConvertFrom-Json
$action = [string]$req.action
$target = [string]$req.target

if ($action -eq 'has') {
  $found = $false; $err = 0
  $null = [HakimiWinCred]::ReadBase64($target, [ref]$found, [ref]$err)
  @{ ok = $true; found = $found; err = $err } | ConvertTo-Json -Compress
} elseif ($action -eq 'read') {
  $found = $false; $err = 0
  $b64 = [HakimiWinCred]::ReadBase64($target, [ref]$found, [ref]$err)
  @{ ok = $true; found = $found; b64 = $b64; err = $err } | ConvertTo-Json -Compress
} elseif ($action -eq 'write') {
  $err = 0
  $ok = [HakimiWinCred]::WriteBase64($target, [string]$req.userName, [string]$req.b64, [ref]$err)
  @{ ok = $ok; err = $err } | ConvertTo-Json -Compress
} elseif ($action -eq 'delete') {
  $err = 0
  $ok = [HakimiWinCred]::Delete($target, [ref]$err)
  @{ ok = $ok; notFound = ($err -eq 1168); err = $err } | ConvertTo-Json -Compress
} else {
  throw "Unknown action: $action"
}
`;

function invokeWinCred(payload, options = {}) {
  const res = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', WINCRED_PS_SCRIPT],
    {
      input: JSON.stringify(payload),
      encoding: 'utf8',
      timeout: options.timeoutMs || 10000,
      windowsHide: true,
    }
  );
  if (res.error || res.status !== 0) {
    throw new Error((res.stderr || res.error?.message || 'Windows Credential Manager operation failed').trim());
  }
  const line = String(res.stdout || '').trim().split(/\r?\n/).pop() || '{}';
  return JSON.parse(line);
}

function createWindowsCredentialAdapter(options = {}) {
  const invoke = typeof options.invoke === 'function' ? options.invoke : invokeWinCred;
  return {
    hasGenericPassword(service, account) {
      const target = formatWinCredTarget(service, account);
      const res = invoke({ action: 'has', target }, options);
      return Boolean(res && res.found);
    },
    readGenericPassword(service, account) {
      const target = formatWinCredTarget(service, account);
      const res = invoke({ action: 'read', target }, options);
      if (!res || !res.found) return null;
      return Buffer.from(String(res.b64 || ''), 'base64').toString('utf8');
    },
    writeGenericPassword(service, account, secret) {
      const target = formatWinCredTarget(service, account);
      const b64 = Buffer.from(String(secret ?? ''), 'utf8').toString('base64');
      const res = invoke({ action: 'write', target, userName: String(account), b64 }, options);
      if (!res || !res.ok) {
        throw new Error(`写入 Windows 凭据失败 (Win32 error ${res?.err ?? 'unknown'})`);
      }
      return true;
    },
    deleteGenericPassword(service, account) {
      const target = formatWinCredTarget(service, account);
      const res = invoke({ action: 'delete', target }, options);
      if (res && (res.ok || res.notFound)) return true;
      throw new Error(`删除 Windows 凭据失败 (Win32 error ${res?.err ?? 'unknown'})`);
    },
  };
}

function computeTokenFingerprint(secret) {
  if (typeof secret !== 'string' || !secret.length) return '';
  return crypto.createHash('sha256').update(secret, 'utf8').digest('hex').slice(0, 16);
}

function unwrapStoredTokenJson(secret) {
  if (typeof secret !== 'string') return null;
  let text = secret.trim();
  if (!text) return null;
  if (text.startsWith(GO_KEYRING_B64_PREFIX)) {
    try {
      text = Buffer.from(text.slice(GO_KEYRING_B64_PREFIX.length), 'base64').toString('utf8').trim();
    } catch {
      return null;
    }
  }
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function extractEmailHintFromSecret(secret) {
  const parsed = unwrapStoredTokenJson(secret);
  if (!parsed) return '';
  const direct = [
    parsed.email,
    parsed.user_email,
    parsed.userEmail,
    parsed.account_email,
    parsed.user?.email,
  ];
  for (const cand of direct) {
    if (typeof cand === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cand.trim())) {
      return cand.trim().toLowerCase();
    }
  }
  // Try JWT id_token payload
  const idToken = parsed.id_token || parsed.idToken || '';
  if (typeof idToken === 'string' && idToken.split('.').length >= 2) {
    try {
      const payload = JSON.parse(Buffer.from(idToken.split('.')[1], 'base64url').toString('utf8'));
      if (typeof payload?.email === 'string' && payload.email.includes('@')) {
        return payload.email.trim().toLowerCase();
      }
    } catch {}
  }
  return '';
}

function extractTierHintFromSecret(secret) {
  const parsed = unwrapStoredTokenJson(secret);
  if (!parsed) return '';
  const raw = String(parsed.tierName || parsed.tier || parsed.userTier?.id || '').trim();
  return raw;
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, filePath);
}

function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function cleanupAccountLocalResidue(options = {}) {
  const homeDir = options.homeDir || os.homedir();
  const userDataDir = options.userDataDir || getDefaultUserDataDir(process.platform, process.env, homeDir);
  const agDir = options.agDir || getDefaultAgDir(process.env, homeDir);
  const removed = [];

  for (const p of [
    path.join(homeDir, '.gemini', 'jetski-standalone-oauth-token'),
    path.join(homeDir, '.gemini', 'cache', 'antigravity-keyring-unavailable'),
    path.join(agDir, 'credential-user-scope'),
    path.join(homeDir, '.gemini', 'credential-user-scope'),
  ]) {
    try {
      if (fs.existsSync(p)) {
        fs.unlinkSync(p);
        removed.push(p);
      }
    } catch {}
  }

  const appStoragePath = path.join(userDataDir, 'app_storage.json');
  try {
    if (fs.existsSync(appStoragePath)) {
      const data = JSON.parse(fs.readFileSync(appStoragePath, 'utf8'));
      if (data && typeof data === 'object' && !Array.isArray(data)) {
        let dirty = false;
        for (const key of [...ACCOUNT_SCOPED_APP_STORAGE_KEYS, ...LEGACY_ONBOARDING_APP_STORAGE_KEYS]) {
          if (Object.prototype.hasOwnProperty.call(data, key)) {
            delete data[key];
            dirty = true;
          }
        }
        if (options.targetEmail && typeof options.targetEmail === 'string' && options.targetEmail.trim()) {
          data['agy.onboarding.lastLoginUsername'] = options.targetEmail.trim();
          data['agy.onboarding.lastLoginIsGcpTos'] = 'false';
          dirty = true;
        }
        if (dirty) writeJsonAtomic(appStoragePath, data);
      }
    }
  } catch {}

  return { ok: true, removed };
}

function findRunningHakimiPids(targetAppDir) {
  if (!targetAppDir || isOfficialAntigravityBundle(targetAppDir)) return [];
  const normDir = path.resolve(targetAppDir).replace(/\//g, '\\').toLowerCase();
  const ps = [
    "$ErrorActionPreference = 'SilentlyContinue'",
    "$dir = $env:HAKIMI_TARGET_DIR",
    "$procs = Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.ToLower().StartsWith($dir) } | Select-Object -ExpandProperty ProcessId",
    "if ($null -eq $procs) { '[]' } else { @($procs) | ConvertTo-Json -Compress }",
  ].join('\n');
  const res = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
    env: { ...process.env, HAKIMI_TARGET_DIR: normDir },
    encoding: 'utf8',
    timeout: 8000,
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

function sleepSync(ms) {
  const sab = new SharedArrayBuffer(4);
  const arr = new Int32Array(sab);
  Atomics.wait(arr, 0, 0, Math.max(1, ms));
}

function waitForZeroAliveAndStop(targetAppDir, options = {}) {
  const timeoutMs = options.timeoutMs || 15000;
  const deadline = Date.now() + timeoutMs;
  let forceTried = false;

  while (Date.now() < deadline) {
    const pids = typeof options.findPids === 'function'
      ? options.findPids(targetAppDir)
      : findRunningHakimiPids(targetAppDir);
    if (pids.length === 0) return { ok: true, remaining: [] };

    if (!forceTried && Date.now() > deadline - timeoutMs * 0.45) {
      forceTried = true;
      for (const pid of pids) {
        try {
          spawnSync('taskkill.exe', ['/PID', String(pid), '/F'], { windowsHide: true, timeout: 5000 });
        } catch {}
      }
    }
    sleepSync(250);
  }
  const remaining = typeof options.findPids === 'function'
    ? options.findPids(targetAppDir)
    : findRunningHakimiPids(targetAppDir);
  return { ok: remaining.length === 0, remaining };
}

function cleanupSingletonFiles(userDataDir) {
  for (const name of ['SingletonLock', 'SingletonCookie', 'SingletonSocket', 'lockfile']) {
    try {
      const p = path.join(userDataDir, name);
      if (fs.existsSync(p)) fs.unlinkSync(p);
    } catch {}
  }
}

function buildCleanRelaunchEnv(baseEnv = process.env) {
  const env = { ...baseEnv };
  for (const k of RELAUNCH_STRIP_ENV_KEYS) delete env[k];
  return env;
}

function relaunchWindowsApp(targetAppDir, options = {}) {
  if (isOfficialAntigravityBundle(targetAppDir)) {
    throw new Error(`Refusing to launch official Antigravity path: ${targetAppDir}`);
  }
  const exePath = path.join(path.resolve(targetAppDir), 'Antigravity.exe');
  if (!fs.existsSync(exePath)) {
    throw new Error(`Executable not found: ${exePath}`);
  }
  const spawnImpl = options.spawn || spawn;
  const child = spawnImpl(exePath, [], {
    cwd: path.resolve(targetAppDir),
    env: buildCleanRelaunchEnv(options.env || process.env),
    detached: true,
    stdio: 'ignore',
    windowsHide: false,
  });
  child.unref?.();
  return { ok: true, exePath };
}

function executeColdAccountJob(job, options = {}) {
  const stateDir = job.stateDir || getDefaultStateDir();
  const userDataDir = job.userDataDir || getDefaultUserDataDir();
  const agDir = job.agDir || getDefaultAgDir();
  const homeDir = job.homeDir || os.homedir();
  const resultPath = path.join(stateDir, COLD_RESULT_FILE_NAME);
  const adapter = options.adapter || createWindowsCredentialAdapter();

  const finish = (result) => {
    try {
      writeJsonAtomic(resultPath, { ...result, finishedAt: new Date().toISOString() });
    } catch {}
    return result;
  };

  try {
    if (!job || !job.targetAppDir || isOfficialAntigravityBundle(job.targetAppDir)) {
      return finish({ ok: false, error: '无效或受保护的目标应用路径' });
    }

    if (!options.skipWait) {
      const waitRes = waitForZeroAliveAndStop(job.targetAppDir, options);
      if (!waitRes.ok) {
        return finish({
          ok: false,
          error: `等待 哈基米 进程退出超时 (残留 PID: ${waitRes.remaining.join(', ')})`,
        });
      }
    }

    cleanupSingletonFiles(userDataDir);

    if (job.action === 'switch') {
      const targetSecret = adapter.readGenericPassword(VAULT_KEYCHAIN_SERVICE, job.targetProfileId);
      if (!targetSecret) {
        return finish({ ok: false, error: '目标账号在 Windows 凭据管理器中已缺失，切换已中止' });
      }
      const activeSlot = resolveActiveKeychainSlot({ homeDir, geminiDir: job.geminiDir });
      const targetSlotName = resolveTokenSlotForSecret(targetSecret, job.targetTokenSlot);
      const targetSlot = getKeychainSlotDescriptor(targetSlotName, { homeDir, geminiDir: job.geminiDir });

      if (job.saveCurrentProfileId) {
        const curSecret = adapter.readGenericPassword(activeSlot.service, activeSlot.account);
        if (curSecret) {
          adapter.writeGenericPassword(VAULT_KEYCHAIN_SERVICE, job.saveCurrentProfileId, curSecret);
        }
      }
      adapter.writeGenericPassword(targetSlot.service, targetSlot.account, targetSecret);
      const flagSync = syncUnifiedSessionFlag(targetSlot.flagPath, targetSlot.isUnified);
      if (!flagSync.ok) {
        return finish({ ok: false, error: flagSync.error });
      }
      const inactiveAccount = targetSlot.isUnified ? ACTIVE_KEYCHAIN_ACCOUNT : ACTIVE_UNIFIED_KEYCHAIN_ACCOUNT;
      try { adapter.deleteGenericPassword(ACTIVE_KEYCHAIN_SERVICE, inactiveAccount); } catch {}
      cleanupAccountLocalResidue({
        homeDir,
        userDataDir,
        agDir,
        targetEmail: job.targetEmail || extractEmailHintFromSecret(targetSecret),
      });
    } else if (job.action === 'prepare_add') {
      const activeSlot = resolveActiveKeychainSlot({ homeDir, geminiDir: job.geminiDir });
      if (job.saveCurrentProfileId) {
        const curSecret = adapter.readGenericPassword(activeSlot.service, activeSlot.account);
        if (curSecret) {
          adapter.writeGenericPassword(VAULT_KEYCHAIN_SERVICE, job.saveCurrentProfileId, curSecret);
        }
      }
      adapter.deleteGenericPassword(ACTIVE_KEYCHAIN_SERVICE, ACTIVE_KEYCHAIN_ACCOUNT);
      adapter.deleteGenericPassword(ACTIVE_KEYCHAIN_SERVICE, ACTIVE_UNIFIED_KEYCHAIN_ACCOUNT);
      const flagSync = syncUnifiedSessionFlag(activeSlot.flagPath, false);
      if (!flagSync.ok) {
        return finish({ ok: false, error: flagSync.error });
      }
      cleanupAccountLocalResidue({ homeDir, userDataDir, agDir, targetEmail: '' });
    } else {
      return finish({ ok: false, error: `未知冷切换动作: ${job.action}` });
    }

    if (!options.skipRelaunch) {
      relaunchWindowsApp(job.targetAppDir, options);
    }

    return finish({
      ok: true,
      action: job.action,
      targetProfileId: job.targetProfileId || null,
      targetEmail: job.targetEmail || '',
    });
  } catch (err) {
    return finish({ ok: false, error: err?.message || String(err) });
  }
}

function runCli() {
  const args = process.argv.slice(2);
  const jobIdx = args.indexOf('--job');
  if (jobIdx < 0 || !args[jobIdx + 1]) {
    process.stderr.write('Usage: cold-switch-helper.js --job <job.json>\n');
    process.exit(2);
  }
  const jobPath = path.resolve(args[jobIdx + 1]);
  const job = readJsonSafe(jobPath);
  try { fs.unlinkSync(jobPath); } catch {}
  if (!job) {
    process.stderr.write(`Invalid job file: ${jobPath}\n`);
    process.exit(1);
  }
  const res = executeColdAccountJob(job);
  if (!res.ok) process.exit(1);
}

if (require.main === module) {
  runCli();
}

module.exports = {
  ACTIVE_KEYCHAIN_SERVICE,
  ACTIVE_KEYCHAIN_ACCOUNT,
  ACTIVE_UNIFIED_KEYCHAIN_ACCOUNT,
  UNIFIED_SESSION_FLAG_FILE_NAME,
  TOKEN_SLOT_LEGACY,
  TOKEN_SLOT_UNIFIED,
  VAULT_KEYCHAIN_SERVICE,
  PROFILES_FILE_NAME,
  PROFILES_SCHEMA_VERSION,
  COLD_RESULT_FILE_NAME,
  COLD_LOCK_FILE_NAME,
  COLD_HELPER_FILE_NAME,
  COLD_LOG_FILE_NAME,
  GO_KEYRING_B64_PREFIX,
  isSupportedPlatform,
  getDefaultStateDir,
  getDefaultUserDataDir,
  getDefaultAgDir,
  resolveGeminiDir,
  getUnifiedSessionFlagPath,
  normalizeTokenSlot,
  getKeychainSlotDescriptor,
  resolveActiveKeychainSlot,
  syncUnifiedSessionFlag,
  extractTokenSlotFromSecret,
  resolveTokenSlotForSecret,
  isOfficialAntigravityBundle,
  formatWinCredTarget,
  createWindowsCredentialAdapter,
  computeTokenFingerprint,
  extractEmailHintFromSecret,
  extractTierHintFromSecret,
  unwrapStoredTokenJson,
  cleanupAccountLocalResidue,
  findRunningHakimiPids,
  waitForZeroAliveAndStop,
  cleanupSingletonFiles,
  buildCleanRelaunchEnv,
  relaunchWindowsApp,
  executeColdAccountJob,
};
