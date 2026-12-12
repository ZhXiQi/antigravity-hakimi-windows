'use strict';

/**
 * Adaptive Windows PE64 (`x86-64` & `arm64`) region unlock engine for 哈基米 (Windows).
 *
 * Dynamically parses PE32+ `.text` and Go `.gopclntab` (`0xFFFFFFF1` / `0xFFFFFFF0`),
 * locates `authclient.checkFreeTierEligibility` (1.5.28+) or legacy
 * `authclient.ValidateAndOnboardAccount`, and patches the `"free-tier"` restriction
 * branch into an unconditional jump without hardcoded hashes or fixed offsets.
 *
 * Security invariants:
 * - Strictly refuses official Antigravity paths via `assertNotOfficialAntigravityApp`.
 * - Never touches system prompts, tool schemas, or outbound request hooks.
 */

const fs = require('fs');
const path = require('path');
const {
  assertNotOfficialAntigravityApp,
  getHakimiAppPath,
  writeAtomicBuffer,
} = require('./asar-engine');
const {
  REGION_FUNC_CANDIDATES,
  isCheckFreeTierFn,
  sha256Buffer,
  selectRegionUnlockCandidate,
  analyzeArm64RegionInRange,
} = require('./binary-utils');
const { parsePe64, findPeGoFunctions } = require('./pe-utils');

const FREE_TIE_BYTES = Buffer.from('free-tie', 'ascii');

function decodeX64CondOrJmp(buf, off, fnEnd, jccOp) {
  if (off + 2 > fnEnd) return null;
  const b0 = buf[off];
  const b1 = buf[off + 1];
  const shortOp = jccOp - 0x10;
  if (b0 === 0x0f && b1 === jccOp && off + 6 <= fnEnd) {
    const rel32 = buf.readInt32LE(off + 2);
    const patched = Buffer.alloc(6);
    patched[0] = 0x90;
    patched[1] = 0xe9;
    patched.writeInt32LE(rel32, 2);
    return { len: 6, state: 'unpatched', target: off + 6 + rel32, patched };
  }
  if (b0 === 0x90 && b1 === 0xe9 && off + 6 <= fnEnd) {
    const rel32 = buf.readInt32LE(off + 2);
    return { len: 6, state: 'patched', target: off + 6 + rel32, patched: Buffer.from(buf.subarray(off, off + 6)) };
  }
  if (b0 === 0xe9 && off + 6 <= fnEnd && buf[off + 5] === 0x90) {
    const rel32 = buf.readInt32LE(off + 1);
    return { len: 6, state: 'patched', target: off + 5 + rel32, patched: Buffer.from(buf.subarray(off, off + 6)) };
  }
  if (b0 === shortOp) {
    const rel8 = buf.readInt8(off + 1);
    return { len: 2, state: 'unpatched', target: off + 2 + rel8, patched: Buffer.from([0xeb, buf[off + 1]]) };
  }
  if (b0 === 0xeb) {
    const rel8 = buf.readInt8(off + 1);
    return { len: 2, state: 'patched', target: off + 2 + rel8, patched: Buffer.from(buf.subarray(off, off + 2)) };
  }
  return null;
}

function skipX64AlignNops(buf, off, limit, allowSingle90 = false) {
  let pos = off;
  while (pos < limit) {
    let p = pos;
    let has66 = false;
    while (p < limit && buf[p] === 0x66) {
      has66 = true;
      p++;
    }
    if (p < limit && buf[p] === 0x90 && (has66 || allowSingle90)) {
      pos = p + 1;
      continue;
    }
    if (p + 2 < limit && buf[p] === 0x0f && buf[p + 1] === 0x1f) {
      const modrm = buf[p + 2];
      const mod = (modrm >> 6) & 3;
      const rm = modrm & 7;
      const len = 3 + (mod !== 3 && rm === 4 ? 1 : 0) + (mod === 1 ? 1 : mod === 2 ? 4 : 0);
      if (p + len <= limit) {
        pos = p + len;
        continue;
      }
    }
    break;
  }
  return pos;
}

function isX64EarlyReturnNil(buf, pos, fnEnd) {
  if (!Number.isInteger(pos) || pos < 0 || pos >= fnEnd) return false;
  const limit = Math.min(fnEnd, pos + 0x20);
  let i = pos;
  let hasZeroEax = false;
  while (i < limit) {
    const b0 = buf[i];
    if (b0 === 0xc3) return hasZeroEax;
    if (b0 === 0xc9 || b0 === 0x5d || b0 === 0x90) {
      i += 1;
    } else if (b0 === 0x66 && i + 1 < limit && buf[i + 1] === 0x90) {
      i += 2;
    } else if ((b0 === 0x31 || b0 === 0x33) && i + 1 < limit && buf[i + 1] === 0xc0) {
      hasZeroEax = true;
      i += 2;
    } else if (b0 === 0xb8 && i + 5 <= limit && buf.readUInt32LE(i + 1) === 0) {
      hasZeroEax = true;
      i += 5;
    } else if (b0 === 0x48 && i + 4 <= limit && buf[i + 1] === 0x83 && buf[i + 2] === 0xc4) {
      i += 4;
    } else if (b0 === 0x48 && i + 7 <= limit && buf[i + 1] === 0x81 && buf[i + 2] === 0xc4) {
      i += 7;
    } else if (b0 === 0x48 && i + 5 <= limit && buf[i + 1] === 0x8b && buf[i + 2] === 0x6c && buf[i + 3] === 0x24) {
      i += 5;
    } else if (b0 === 0x48 && i + 8 <= limit && buf[i + 1] === 0x8b && buf[i + 2] === 0xac && buf[i + 3] === 0x24) {
      i += 8;
    } else {
      return false;
    }
  }
  return false;
}

function matchX64CmpR(buf, q) {
  if (buf[q] === 0x80 && (buf[q + 1] & 0xf8) === 0x78 && buf[q + 2] === 0x08 && buf[q + 3] === 0x72) return q + 4;
  if (buf[q] === 0x80 && buf[q + 1] === 0x7c && buf[q + 3] === 0x08 && buf[q + 4] === 0x72) return q + 5;
  return -1;
}

function findX64LoopExits(buf, loopTop, limitOff, minDest, fnEnd) {
  const exits = [];
  const end = Math.min(limitOff, loopTop + 0x48) - 2;
  for (let r = loopTop; r < end; r++) {
    let dest = null;
    if (buf[r] === 0x0f && buf[r + 1] >= 0x80 && buf[r + 1] <= 0x8f && r + 6 <= fnEnd) {
      dest = r + 6 + buf.readInt32LE(r + 2);
    } else if (buf[r] >= 0x70 && buf[r] <= 0x7f) {
      dest = r + 2 + buf.readInt8(r + 1);
    }
    if (dest !== null && dest >= minDest && dest < fnEnd) exits.push(dest);
  }
  return exits;
}

function buildX64RegionResult(buf, fnName, fnStart, fnEnd, cmpOffset, jOff, jLen, state, targetOffset, patched, allowedCount, hasFreeTieConst) {
  return {
    ok: true,
    arch: 'x86-64',
    status: state,
    fnName,
    fnStart,
    fnEnd,
    cmpOffset,
    branchOffset: jOff,
    branchLength: jLen,
    targetOffset,
    currentBytes: Buffer.from(buf.subarray(jOff, jOff + jLen)),
    patchedBytes: patched,
    allowedTiersCount: allowedCount,
    hasFreeTieConst,
  };
}

function analyzeX64RegionInRange(buf, fnStart, fnEnd, fnName) {
  const hasFreeTieConst = buf.indexOf(FREE_TIE_BYTES, fnStart) >= fnStart && buf.indexOf(FREE_TIE_BYTES, fnStart) < fnEnd;
  const checkFn = isCheckFreeTierFn(fnName);
  const candidates = [];
  const forwardLoops = [];
  const seenJOff = new Set();

  for (let p = fnStart; p < fnEnd - 24; p++) {
    let cmpLen = 0;
    if ((buf[p] === 0x48 || buf[p] === 0x49) && buf[p + 1] === 0x83 && (buf[p + 2] & 0xf8) === 0xf8 && buf[p + 3] === 0x09) {
      cmpLen = 4;
    } else if (buf[p] === 0x83 && (buf[p + 1] & 0xf8) === 0xf8 && buf[p + 2] === 0x09 && !(p > fnStart && (buf[p - 1] === 0x48 || buf[p - 1] === 0x49))) {
      cmpLen = 3;
    } else {
      continue;
    }

    const jOff = p + cmpLen;
    if (seenJOff.has(jOff)) continue;
    const br = decodeX64CondOrJmp(buf, jOff, fnEnd, 0x85);
    if (!br) continue;

    const afterBr = jOff + br.len;
    const freeIdx = buf.indexOf(FREE_TIE_BYTES, afterBr);
    if (freeIdx < 0 || freeIdx > afterBr + 16) continue;

    if (checkFn && br.state === 'unpatched' && br.target > afterBr && br.target <= Math.min(fnEnd - 2, p + 0x60)) {
      const F = br.target;
      let loopBack = null;
      let loopAfter = null;
      for (let q = freeIdx + 8; q < Math.min(fnEnd - 6, F); q++) {
        let nextQ = matchX64CmpR(buf, q);
        if (nextQ < 0 || nextQ + 2 > fnEnd) continue;
        nextQ = skipX64AlignNops(buf, nextQ, Math.min(fnEnd, F), true);
        if (nextQ + 2 > fnEnd) continue;
        const jeT = buf[nextQ] === 0x0f && buf[nextQ + 1] === 0x84 && nextQ + 6 <= fnEnd
          ? nextQ + 6 + buf.readInt32LE(nextQ + 2)
          : buf[nextQ] === 0x74 ? nextQ + 2 + buf.readInt8(nextQ + 1) : null;
        const jneF = buf[nextQ] === 0x0f && buf[nextQ + 1] === 0x85 && nextQ + 6 <= fnEnd
          ? nextQ + 6 + buf.readInt32LE(nextQ + 2)
          : buf[nextQ] === 0x75 ? nextQ + 2 + buf.readInt8(nextQ + 1) : null;
        for (let r = F; r <= Math.min(fnEnd - 2, F + 0x18); r++) {
          let bt = null;
          let bend = null;
          if (buf[r] === 0xe9 && r + 5 <= fnEnd) {
            bt = r + 5 + buf.readInt32LE(r + 1);
            bend = r + 5;
          } else if (buf[r] === 0xeb && r + 2 <= fnEnd) {
            bt = r + 2 + buf.readInt8(r + 1);
            bend = r + 2;
          }
          if (bt !== null && ((jeT !== null && jeT >= fnStart && jeT < p && bt === jeT) || (jneF === F && bt >= fnStart && bt < p))) {
            loopBack = bt;
            loopAfter = bend;
            break;
          }
        }
        if (loopBack !== null) break;
      }
      if (loopBack !== null) {
        const exits = findX64LoopExits(buf, loopBack, p, loopAfter, fnEnd);
        if (exits.length > 0) {
          seenJOff.add(jOff);
          forwardLoops.push(Math.min(...exits));
        }
      }
      continue;
    }

    let tailEnd = null;
    let loopTop = null;
    for (let q = freeIdx + 8; q < Math.min(fnEnd - 6, freeIdx + 0x30); q++) {
      const nextQ = matchX64CmpR(buf, q);
      if (nextQ < 0 || nextQ + 2 > fnEnd) continue;
      let tTarget = null;
      let tEnd = null;
      if (buf[nextQ] === 0x0f && buf[nextQ + 1] === 0x85 && nextQ + 6 <= fnEnd) {
        tTarget = nextQ + 6 + buf.readInt32LE(nextQ + 2);
        tEnd = nextQ + 6;
      } else if (buf[nextQ] === 0x75) {
        tTarget = nextQ + 2 + buf.readInt8(nextQ + 1);
        tEnd = nextQ + 2;
      }
      if (tTarget !== null && tTarget >= fnStart && tTarget < p) {
        loopTop = tTarget;
        tailEnd = tEnd;
        break;
      }
    }
    if (tailEnd === null || loopTop === null) continue;

    const exits = findX64LoopExits(buf, loopTop, p, tailEnd, fnEnd);
    if (exits.length === 0) continue;

    const immediateBreakTarget = tailEnd + 2 <= fnEnd && buf[tailEnd] === 0xeb
      ? tailEnd + 2 + buf.readInt8(tailEnd + 1)
      : tailEnd + 5 <= fnEnd && buf[tailEnd] === 0xe9 ? tailEnd + 5 + buf.readInt32LE(tailEnd + 1) : null;
    const isBreakOnly = immediateBreakTarget !== null && exits.includes(immediateBreakTarget);
    const isAllowedExit = isBreakOnly || isX64EarlyReturnNil(buf, immediateBreakTarget ?? tailEnd, fnEnd);
    const hasMatchBody = !isAllowedExit && br.target === loopTop && exits.some((d) => d > tailEnd + 0x10);

    seenJOff.add(jOff);
    candidates.push({ p, jOff, jLen: br.len, state: br.state, target: br.target, patched: br.patched, hasMatchBody, isAllowedExit });
  }

  const ineligible = candidates.filter((c) => c.hasMatchBody);
  const allowed = candidates.filter((c) => c.isAllowedExit && !c.hasMatchBody);

  if (ineligible.length === 0 && forwardLoops.length > 0 && checkFn) {
    if (forwardLoops.length > 1) {
      return { ok: false, status: 'ambiguous', code: 'AMBIGUOUS_MATCH', fnName, error: `在 ${fnName} 中命中 ${forwardLoops.length} 处 x86-64 前向 free-tier 候选循环` };
    }
    const loopEnd = forwardLoops[0];
    const gates = [];
    const seenGate = new Set();
    for (let q = loopEnd; q < Math.min(fnEnd - 5, loopEnd + 0x120); q++) {
      if ((buf[q] !== 0x48 && buf[q] !== 0x4d) || buf[q + 1] !== 0x85) continue;
      const modrm = buf[q + 2];
      if ((modrm & 0xc0) !== 0xc0 || ((modrm >> 3) & 7) !== (modrm & 7)) continue;
      let jOff = q + 3;
      let br = decodeX64CondOrJmp(buf, jOff, fnEnd, 0x84);
      if (!br) {
        jOff = skipX64AlignNops(buf, jOff, Math.min(fnEnd, jOff + 16), false);
        br = decodeX64CondOrJmp(buf, jOff, fnEnd, 0x84);
      }
      if (!br || seenGate.has(jOff) || br.target <= jOff + br.len + 0x10 || br.target >= fnEnd) continue;
      if (!isX64EarlyReturnNil(buf, br.target, fnEnd)) continue;
      seenGate.add(jOff);
      gates.push({ q, jOff, jLen: br.len, state: br.state, target: br.target, patched: br.patched });
    }
    if (gates.length > 1) {
      return { ok: false, status: 'ambiguous', code: 'AMBIGUOUS_MATCH', fnName, error: `在 ${fnName} 中命中 ${gates.length} 处 x86-64 selected-tier 门控候选分支` };
    }
    if (gates.length === 1) {
      if (allowed.some((c) => c.state !== 'unpatched')) {
        return { ok: false, status: 'corrupted_allowed_tiers', code: 'ALLOWED_TIERS_MODIFIED', fnName, error: '检测到 allowedTiers 循环被意外修改' };
      }
      const g = gates[0];
      return buildX64RegionResult(buf, fnName, fnStart, fnEnd, g.q, g.jOff, g.jLen, g.state, g.target, g.patched, allowed.length, hasFreeTieConst);
    }
  }

  if (ineligible.length === 0) {
    return { ok: false, status: 'pattern_missing', code: 'PATTERN_NOT_FOUND', fnName, hasFreeTieConst, allowedTiersCount: allowed.length, error: '未找到 x86-64 free-tier 地区限制分支' };
  }
  if (ineligible.length > 1) {
    return { ok: false, status: 'ambiguous', code: 'AMBIGUOUS_MATCH', fnName, error: `在 ${fnName || 'ValidateAndOnboardAccount'} 中命中 ${ineligible.length} 处 x86-64 候选分支` };
  }
  if (allowed.some((c) => c.state !== 'unpatched')) {
    return { ok: false, status: 'corrupted_allowed_tiers', code: 'ALLOWED_TIERS_MODIFIED', fnName, error: '检测到 allowedTiers 循环被意外修改' };
  }

  const hit = ineligible[0];
  return buildX64RegionResult(buf, fnName, fnStart, fnEnd, hit.p, hit.jOff, hit.jLen, hit.state, hit.target, hit.patched, allowed.length, hasFreeTieConst);
}

const LANGUAGE_SERVER_FILENAMES = [
  'language_server_windows_x64.exe',
  'language_server_windows_arm64.exe',
  'language_server.exe',
];

function findLanguageServerInAppDir(appDir) {
  if (!appDir) return null;
  const root = path.resolve(String(appDir));
  const subdirs = [
    path.join(root, 'resources', 'bin'),
    path.join(root, 'resources', 'app.asar.unpacked', 'bin'),
    path.join(root, 'resources', 'app', 'extensions', 'antigravity', 'bin'),
    path.join(root, 'resources'),
    root,
  ];
  for (const dir of subdirs) {
    for (const name of LANGUAGE_SERVER_FILENAMES) {
      const cand = path.join(dir, name);
      try {
        if (fs.existsSync(cand) && fs.statSync(cand).isFile()) {
          return cand;
        }
      } catch {}
    }
  }
  return null;
}

function getDefaultLanguageServerPath(appDir) {
  const targetDir = appDir ? path.resolve(String(appDir)) : getHakimiAppPath();
  return (
    findLanguageServerInAppDir(targetDir) ||
    path.join(targetDir, 'resources', 'bin', 'language_server_windows_x64.exe')
  );
}

/**
 * Analyze a PE64 binary buffer for the adaptive `"free-tier"` region restriction branch.
 */
function analyzePeRegionUnlock(buf) {
  let pe;
  try {
    pe = parsePe64(buf);
  } catch (err) {
    return {
      ok: false,
      status: 'invalid_binary',
      code: 'INVALID_PE64',
      error: err.message,
    };
  }

  let fnRes;
  try {
    fnRes = findPeGoFunctions(buf, pe, REGION_FUNC_CANDIDATES);
  } catch (err) {
    return {
      ok: false,
      arch: pe.arch,
      status: 'symbol_missing',
      code: 'GOPCLNTAB_NOT_FOUND',
      error: err.message,
    };
  }

  if (!fnRes || !fnRes.foundPcln) {
    return {
      ok: false,
      arch: pe.arch,
      status: 'symbol_missing',
      code: 'GOPCLNTAB_NOT_FOUND',
      error: '未找到 Go .gopclntab 符号表',
    };
  }

  const hits = [];
  for (const suffix of REGION_FUNC_CANDIDATES) {
    const fn = fnRes.funcs && fnRes.funcs[suffix];
    if (!fn) continue;
    const fnStart = fn.fnStart;
    const fnEnd = Math.min(buf.length, fn.fnEnd);
    if (fnStart < 0 || fnEnd <= fnStart + 16 || fnStart >= buf.length) {
      hits.push({
        suffix,
        result: {
          ok: false,
          arch: pe.arch,
          status: 'pattern_missing',
          code: 'FUNCTION_TOO_SMALL',
          fnName: fn.name,
          error: `函数 ${fn.name} 体积异常`,
        },
      });
      continue;
    }
    const analyzed =
      pe.arch === 'arm64'
        ? analyzeArm64RegionInRange(buf, fnStart, fnEnd, fn.name)
        : analyzeX64RegionInRange(buf, fnStart, fnEnd, fn.name);
    hits.push({
      suffix,
      result: {
        ...analyzed,
        format: 'PE64',
        arch: pe.arch,
        goTextSource: fnRes.goTextSource,
        nfunc: fnRes.nfunc,
      },
    });
  }

  if (hits.length === 0) {
    return {
      ok: false,
      arch: pe.arch,
      status: 'symbol_missing',
      code: 'SYMBOL_NOT_FOUND',
      error: `在 .gopclntab 中未找到 ${REGION_FUNC_CANDIDATES.join(' 或 ')}`,
    };
  }

  return selectRegionUnlockCandidate(hits);
}

function analyzeRegionUnlock(binaryPath) {
  const resolved = path.resolve(String(binaryPath || getDefaultLanguageServerPath()));
  if (!fs.existsSync(resolved)) {
    return {
      ok: false,
      status: 'missing',
      code: 'FILE_NOT_FOUND',
      binaryPath: resolved,
      error: `未找到目标二进制: ${resolved}`,
    };
  }
  const buf = fs.readFileSync(resolved);
  const res = analyzePeRegionUnlock(buf);
  return {
    ...res,
    binaryPath: resolved,
    sha256: sha256Buffer(buf),
    fileSize: buf.length,
  };
}

function applyRegionUnlock(binaryPath, options = {}) {
  const resolved = path.resolve(String(binaryPath || getDefaultLanguageServerPath()));
  assertNotOfficialAntigravityApp(resolved, 'region-unlock PE64 binary');

  if (!fs.existsSync(resolved)) {
    return {
      ok: false,
      status: 'missing',
      code: 'FILE_NOT_FOUND',
      binaryPath: resolved,
      error: `未找到目标二进制: ${resolved}`,
    };
  }

  const buf = fs.readFileSync(resolved);
  const beforeSha = sha256Buffer(buf);
  const analysis = analyzePeRegionUnlock(buf);
  if (!analysis.ok) {
    return {
      ...analysis,
      binaryPath: resolved,
      beforeSha256: beforeSha,
    };
  }

  if (analysis.status === 'patched') {
    return {
      ok: true,
      changed: false,
      status: 'already_patched',
      arch: analysis.arch,
      fnName: analysis.fnName,
      branchOffset: analysis.branchOffset,
      branchLength: analysis.branchLength,
      binaryPath: resolved,
      beforeSha256: beforeSha,
      afterSha256: beforeSha,
    };
  }

  if (options.dryRun) {
    return {
      ok: true,
      changed: false,
      dryRun: true,
      status: 'would_patch',
      arch: analysis.arch,
      fnName: analysis.fnName,
      branchOffset: analysis.branchOffset,
      branchLength: analysis.branchLength,
      currentBytesHex: analysis.currentBytes.toString('hex'),
      patchedBytesHex: analysis.patchedBytes.toString('hex'),
      binaryPath: resolved,
      beforeSha256: beforeSha,
    };
  }

  const nextBuf = Buffer.from(buf);
  analysis.patchedBytes.copy(nextBuf, analysis.branchOffset);

  const verify = analyzePeRegionUnlock(nextBuf);
  if (!verify.ok || verify.status !== 'patched') {
    return {
      ok: false,
      status: 'verify_failed',
      code: 'POST_PATCH_VERIFY_FAILED',
      binaryPath: resolved,
      error: `补丁后自检失败: ${verify.error || verify.status}`,
    };
  }

  writeAtomicBuffer(resolved, nextBuf);
  const afterSha = sha256Buffer(nextBuf);

  return {
    ok: true,
    changed: true,
    status: 'patched',
    arch: analysis.arch,
    fnName: analysis.fnName,
    branchOffset: analysis.branchOffset,
    branchLength: analysis.branchLength,
    beforeBytesHex: analysis.currentBytes.toString('hex'),
    afterBytesHex: analysis.patchedBytes.toString('hex'),
    binaryPath: resolved,
    beforeSha256: beforeSha,
    afterSha256: afterSha,
  };
}

module.exports = {
  LANGUAGE_SERVER_FILENAMES,
  findLanguageServerInAppDir,
  getDefaultLanguageServerPath,
  analyzePeRegionUnlock,
  analyzeRegionUnlock,
  applyRegionUnlock,
};
