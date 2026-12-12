'use strict';

/**
 * Windows Authenticode verification helper & cross-platform codesign shim.
 *
 * On Windows, isolated copies of `Antigravity.exe` do not require Apple `codesign`,
 * while official upstream downloads ARE verified via PowerShell `Get-AuthenticodeSignature`
 * to confirm valid Google LLC Authenticode signing before staging.
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { assertNotOfficialAntigravityApp } = require('./asar-engine');

const GOOGLE_SUBJECT_RE = /CN=Google LLC/i;

function verifyAuthenticodeSignature(filePath, options = {}) {
  const resolved = path.resolve(String(filePath || ''));
  if (!fs.existsSync(resolved)) {
    return { ok: false, status: 'NotFound', error: `File not found: ${resolved}` };
  }

  if (typeof options.execFn === 'function') {
    return options.execFn(resolved);
  }

  if (process.platform !== 'win32') {
    return {
      ok: false,
      status: 'UnsupportedPlatform',
      error: 'Authenticode verification requires Windows',
    };
  }

  const psScript = [
    "$ErrorActionPreference = 'Stop'",
    "$sig = Get-AuthenticodeSignature -LiteralPath $env:HAKIMI_VERIFY_PATH",
    "$out = [ordered]@{",
    "  status = [string]$sig.Status",
    "  statusMessage = [string]$sig.StatusMessage",
    "  subject = if ($sig.SignerCertificate) { [string]$sig.SignerCertificate.Subject } else { '' }",
    "  issuer = if ($sig.SignerCertificate) { [string]$sig.SignerCertificate.Issuer } else { '' }",
    "  thumbprint = if ($sig.SignerCertificate) { [string]$sig.SignerCertificate.Thumbprint } else { '' }",
    "}",
    "$out | ConvertTo-Json -Compress",
  ].join('\n');

  const res = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', psScript],
    {
      env: { ...process.env, HAKIMI_VERIFY_PATH: resolved },
      encoding: 'utf8',
      timeout: options.timeoutMs || 15000,
      windowsHide: true,
    }
  );

  if (res.error || res.status !== 0) {
    return {
      ok: false,
      status: 'Error',
      error: (res.stderr || res.error?.message || 'Get-AuthenticodeSignature failed').trim(),
    };
  }

  try {
    const parsed = JSON.parse(String(res.stdout || '').trim());
    const statusOk = String(parsed.status || '').toLowerCase() === 'valid';
    const isGoogle = GOOGLE_SUBJECT_RE.test(String(parsed.subject || ''));
    return {
      ok: statusOk && (!options.requireGoogle || isGoogle),
      valid: statusOk,
      isGoogle,
      ...parsed,
    };
  } catch (err) {
    return { ok: false, status: 'ParseError', error: err.message };
  }
}

function inspectSignature(targetPath) {
  return verifyAuthenticodeSignature(targetPath);
}

function resolveSigningIdentity() {
  return { mode: 'windows-unsigned', identity: null, persistent: false };
}

function signBundle(targetPath) {
  assertNotOfficialAntigravityApp(targetPath, 'sign Windows app directory');
  return { ok: true, skipped: true, mode: 'windows-unsigned', targetPath };
}

function verifyBundleSignature(targetPath) {
  const exePath = fs.existsSync(path.join(targetPath, 'Antigravity.exe'))
    ? path.join(targetPath, 'Antigravity.exe')
    : targetPath;
  return {
    ok: fs.existsSync(exePath),
    mode: 'windows-unsigned',
    exePath,
  };
}

module.exports = {
  GOOGLE_SUBJECT_RE,
  verifyAuthenticodeSignature,
  inspectSignature,
  resolveSigningIdentity,
  signBundle,
  verifyBundleSignature,
};
