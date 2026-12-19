#!/usr/bin/env node
'use strict';

/**
 * Temporary best-effort SSD write-amplification mitigation for official Antigravity
 * Go binaries (`language_server` & `agy` CLI, macOS ARM64 Mach-O).
 *
 * Targets 3 upstream write-amplification constants verified in Antigravity 2.35~2.40 / agy 1.5.28:
 *   1. `dbtrajectory.setPageSizeAndWAL`: `"PRAGMA page_size = 32768"` -> `"PRAGMA page_size =  4096"` (24B in-place)
 *   2. `tools.(*RunCommandTool).Execute`: `commandOutputStreamer.interval` 150ms -> 2s (2 ARM64 instructions)
 *   3. `tools.(*runningCommand).waitInBackground`: `time.NewTicker` 1s -> ~10s (2 ARM64 instructions)
 *
 * Design contract:
 * - Strictly best-effort & self-retiring: each site requires a unique 1-of-1 match and skips cleanly
 *   when upstream fixes or refactors the code, never blocking builds, self-updates, or region unlock.
 * - Strictly isolated in this single module so it can be deleted cleanly once Google fixes upstream.
 */

const fs = require('fs');
const { assertNotOfficialAntigravityApp } = require('./asar-engine');
const { scanGopclntabBySuffix, sha256Buffer } = require('./binary-utils');
const { parseMachOTextSection } = require('./meter-region-unlock');

const FUNC_SET_PAGE_SIZE = 'dbtrajectory.setPageSizeAndWAL';
const FUNC_WAIT_BG = 'tools.(*runningCommand).waitInBackground';
const FUNC_RUN_CMD_EXEC = 'tools.(*RunCommandTool).Execute';
const FUNC_NEW_TICKER = 'time.NewTicker';

const SSD_TARGET_FUNCS = [
  FUNC_SET_PAGE_SIZE,
  FUNC_WAIT_BG,
  FUNC_RUN_CMD_EXEC,
  FUNC_NEW_TICKER,
];

const OLD_PRAGMA_PAGE_SIZE = Buffer.from('PRAGMA page_size = 32768', 'utf8');
const NEW_PRAGMA_PAGE_SIZE = Buffer.from('PRAGMA page_size =  4096', 'utf8');

const ORIG_TASK_TICKER_NS = 1_000_000_000n;       // 1s (0x3b9aca00)
const PATCHED_TASK_TICKER_NS = 0x2_540c_0000n;    // 10.000007s (2-instruction exact ARM64 immediate)

const ORIG_STREAMER_NS = 150_000_000n;            // 150ms (0x08f0d180)
const PATCHED_STREAMER_NS = 2_000_000_000n;       // 2s (0x77359400)

function encodeMovz64(rd, imm16, hw) {
  return (0xd2800000 | ((hw & 3) << 21) | ((imm16 & 0xffff) << 5) | (rd & 0x1f)) >>> 0;
}

function encodeMovk64(rd, imm16, hw) {
  return (0xf2800000 | ((hw & 3) << 21) | ((imm16 & 0xffff) << 5) | (rd & 0x1f)) >>> 0;
}

function decodeMovzMovk64(w1, w2) {
  if (((w1 >>> 23) & 0x1ff) !== 0x1a5) return null; // MOVZ Xd
  if (((w2 >>> 23) & 0x1ff) !== 0x1e5) return null; // MOVK Xd
  const rd1 = w1 & 0x1f;
  const rd2 = w2 & 0x1f;
  if (rd1 !== rd2) return null;
  const hw1 = (w1 >>> 21) & 3;
  const hw2 = (w2 >>> 21) & 3;
  if (hw1 === hw2) return null;
  const imm1 = BigInt((w1 >>> 5) & 0xffff);
  const imm2 = BigInt((w2 >>> 5) & 0xffff);
  return {
    rd: rd1,
    val: (imm1 << BigInt(hw1 * 16)) | (imm2 << BigInt(hw2 * 16)),
  };
}

function decodeBlTarget(word, instrOff) {
  if (((word >>> 26) & 0x3f) !== 0x25) return null;
  let imm26 = word & 0x03ffffff;
  if (imm26 & 0x02000000) imm26 -= 0x04000000;
  return instrOff + imm26 * 4;
}

function isStr64UnsignedOffset(word, expectedRt) {
  return ((word & 0xffc00000) >>> 0) === 0xf9000000 && (word & 0x1f) === expectedRt;
}

function decodeAdrpAddTargetVA(wAdrp, wAdd, instrVA) {
  if (((wAdrp & 0x9f000000) >>> 0) !== 0x90000000) return null;
  if (((wAdd & 0xff800000) >>> 0) !== 0x91000000) return null;
  const rd1 = wAdrp & 0x1f;
  const rn2 = (wAdd >>> 5) & 0x1f;
  const rd2 = wAdd & 0x1f;
  if (rd1 !== rn2 || rd1 !== rd2) return null;
  const immlo = (wAdrp >>> 29) & 0x3;
  const immhi = (wAdrp >>> 5) & 0x7ffff;
  let imm21 = (immhi << 2) | immlo;
  if (imm21 & 0x100000) imm21 -= 0x200000;
  const pageVA = (BigInt(instrVA) & ~0xfffn) + (BigInt(imm21) << 12n);
  const imm12 = BigInt((wAdd >>> 10) & 0xfff);
  const shift = ((wAdd >>> 22) & 1) ? 12n : 0n;
  return Number(pageVA + (imm12 << shift));
}

function analyzeSqlitePageSizeSite(buf, macho, fn) {
  if (!fn) {
    return { status: 'skipped', reason: 'symbol_not_found' };
  }
  const fnStart = Math.max(macho.textOff, fn.fnStart);
  const fnEnd = Math.min(buf.length, fn.fnEnd);
  const vaBias = macho.textVA - macho.textOff;
  const hits = [];

  for (let off = fnStart; off + 8 <= fnEnd; off += 4) {
    const targetVA = decodeAdrpAddTargetVA(buf.readUInt32LE(off), buf.readUInt32LE(off + 4), off + vaBias);
    if (targetVA === null) continue;
    const strOff = targetVA - vaBias;
    if (strOff < 0 || strOff + OLD_PRAGMA_PAGE_SIZE.length > buf.length) continue;
    const slice = buf.subarray(strOff, strOff + OLD_PRAGMA_PAGE_SIZE.length);
    if (slice.equals(OLD_PRAGMA_PAGE_SIZE)) {
      hits.push({ status: 'unpatched', adrpOff: off, strOff });
    } else if (slice.equals(NEW_PRAGMA_PAGE_SIZE)) {
      hits.push({ status: 'patched', adrpOff: off, strOff });
    }
  }

  if (hits.length !== 1) {
    return {
      status: 'skipped',
      reason: hits.length === 0 ? 'upstream_changed_or_fixed' : 'ambiguous_match',
      matches: hits.length,
    };
  }

  return {
    status: hits[0].status,
    fnName: fn.name,
    adrpOffset: hits[0].adrpOff,
    offset: hits[0].strOff,
    oldBytes: OLD_PRAGMA_PAGE_SIZE,
    newBytes: NEW_PRAGMA_PAGE_SIZE,
  };
}

function analyzeTaskLogTickerSite(buf, macho, waitFn, tickerFn) {
  if (!waitFn || !tickerFn) {
    return { status: 'skipped', reason: 'symbol_not_found' };
  }
  const fnStart = Math.max(macho.textOff, waitFn.fnStart);
  const fnEnd = Math.min(buf.length, waitFn.fnEnd);
  const hits = [];

  for (let off = fnStart; off + 12 <= fnEnd; off += 4) {
    const w0 = buf.readUInt32LE(off);
    const w1 = buf.readUInt32LE(off + 4);
    const w2 = buf.readUInt32LE(off + 8);
    if (decodeBlTarget(w2, off + 8) !== tickerFn.fnStart) continue;
    const pair = decodeMovzMovk64(w0, w1);
    if (!pair || pair.rd !== 0) continue;
    if (pair.val === ORIG_TASK_TICKER_NS) {
      hits.push({ status: 'unpatched', offset: off, origWords: [w0, w1] });
    } else if (pair.val === PATCHED_TASK_TICKER_NS) {
      hits.push({ status: 'patched', offset: off, origWords: [w0, w1] });
    }
  }

  if (hits.length !== 1) {
    return {
      status: 'skipped',
      reason: hits.length === 0 ? 'upstream_changed_or_fixed' : 'ambiguous_match',
      matches: hits.length,
    };
  }

  return {
    status: hits[0].status,
    fnName: waitFn.name,
    offset: hits[0].offset,
    currentWords: hits[0].origWords,
    patchedWords: [
      encodeMovz64(0, 0x540c, 1),
      encodeMovk64(0, 0x0002, 2),
    ],
  };
}

function analyzeCommandStreamerSite(buf, macho, execFn) {
  if (!execFn) {
    return { status: 'skipped', reason: 'symbol_not_found' };
  }
  const fnStart = Math.max(macho.textOff, execFn.fnStart);
  const fnEnd = Math.min(buf.length, execFn.fnEnd);
  const hits = [];

  for (let off = fnStart; off + 12 <= fnEnd; off += 4) {
    const w0 = buf.readUInt32LE(off);
    const w1 = buf.readUInt32LE(off + 4);
    const w2 = buf.readUInt32LE(off + 8);
    const pair = decodeMovzMovk64(w0, w1);
    if (!pair) continue;
    if (!isStr64UnsignedOffset(w2, pair.rd)) continue;
    if (pair.val === ORIG_STREAMER_NS) {
      hits.push({ status: 'unpatched', offset: off, rd: pair.rd, origWords: [w0, w1] });
    } else if (pair.val === PATCHED_STREAMER_NS) {
      hits.push({ status: 'patched', offset: off, rd: pair.rd, origWords: [w0, w1] });
    }
  }

  if (hits.length !== 1) {
    return {
      status: 'skipped',
      reason: hits.length === 0 ? 'upstream_changed_or_fixed' : 'ambiguous_match',
      matches: hits.length,
    };
  }

  const rd = hits[0].rd;
  return {
    status: hits[0].status,
    fnName: execFn.name,
    offset: hits[0].offset,
    rd,
    currentWords: hits[0].origWords,
    patchedWords: [
      encodeMovz64(rd, 0x9400, 0),
      encodeMovk64(rd, 0x7735, 1),
    ],
  };
}

function summarizeSites(sites) {
  const names = Object.keys(sites);
  const patchedSites = [];
  const unpatchedSites = [];
  const skippedSites = [];
  for (const name of names) {
    const st = sites[name]?.status;
    if (st === 'patched') patchedSites.push(name);
    else if (st === 'unpatched') unpatchedSites.push(name);
    else skippedSites.push(name);
  }
  let status = 'skipped';
  if (unpatchedSites.length > 0 && patchedSites.length > 0) status = 'partial';
  else if (unpatchedSites.length > 0) status = 'unpatched';
  else if (patchedSites.length > 0) status = 'patched';
  return { status, patchedSites, unpatchedSites, skippedSites };
}

/**
 * Analyze a macOS ARM64 Mach-O Go binary for the 3 temporary SSD write-mitigation sites.
 * @param {string|Buffer} filePathOrBuf
 */
function analyzeSsdMitigation(filePathOrBuf) {
  let buf;
  if (Buffer.isBuffer(filePathOrBuf)) {
    buf = filePathOrBuf;
  } else {
    const targetPath = String(filePathOrBuf || '');
    if (!targetPath || !fs.existsSync(targetPath)) {
      return { ok: false, supported: false, status: 'missing_file', error: `找不到目标文件: ${targetPath}` };
    }
    buf = fs.readFileSync(targetPath);
  }

  let macho;
  try {
    macho = parseMachOTextSection(buf);
  } catch (err) {
    return { ok: true, supported: false, status: 'unsupported', reason: err.message, sites: {} };
  }

  const goInfo = scanGopclntabBySuffix(buf, SSD_TARGET_FUNCS, {
    minLC: 0x04,
    textOff: macho.textOff,
    textVA: macho.textVA,
  });
  if (!goInfo.foundPcln) {
    return { ok: true, supported: false, status: 'skipped', reason: 'pclntab_missing', sites: {} };
  }

  const sites = {
    sqlitePageSize: analyzeSqlitePageSizeSite(buf, macho, goInfo.funcs[FUNC_SET_PAGE_SIZE]),
    commandStreamerInterval: analyzeCommandStreamerSite(buf, macho, goInfo.funcs[FUNC_RUN_CMD_EXEC]),
    taskLogTicker: analyzeTaskLogTickerSite(buf, macho, goInfo.funcs[FUNC_WAIT_BG], goInfo.funcs[FUNC_NEW_TICKER]),
  };

  const summary = summarizeSites(sites);
  return {
    ok: true,
    supported: true,
    format: macho.format,
    arch: macho.arch,
    sha256: sha256Buffer(buf),
    ...summary,
    sites,
  };
}

/**
 * Apply all matched unpatched SSD mitigation sites in-place on a Buffer (transactional:
 * verifies on a clone before copying into `buf` so partial failures never corrupt `buf`).
 * @param {Buffer} buf
 */
function applySsdMitigationToBuffer(buf) {
  const pre = analyzeSsdMitigation(buf);
  if (!pre.ok || !pre.supported) {
    return {
      ok: true,
      supported: false,
      changed: false,
      appliedSites: [],
      alreadyPatchedSites: [],
      skippedSites: [],
      analysis: pre,
    };
  }

  if (pre.unpatchedSites.length === 0) {
    return {
      ok: true,
      supported: true,
      changed: false,
      appliedSites: [],
      alreadyPatchedSites: pre.patchedSites,
      skippedSites: pre.skippedSites,
      analysis: pre,
    };
  }

  const staged = Buffer.from(buf);
  const attempted = [];

  const pageSite = pre.sites.sqlitePageSize;
  if (pageSite && pageSite.status === 'unpatched') {
    pageSite.newBytes.copy(staged, pageSite.offset);
    attempted.push('sqlitePageSize');
  }

  const streamerSite = pre.sites.commandStreamerInterval;
  if (streamerSite && streamerSite.status === 'unpatched') {
    staged.writeUInt32LE(streamerSite.patchedWords[0], streamerSite.offset);
    staged.writeUInt32LE(streamerSite.patchedWords[1], streamerSite.offset + 4);
    attempted.push('commandStreamerInterval');
  }

  const tickerSite = pre.sites.taskLogTicker;
  if (tickerSite && tickerSite.status === 'unpatched') {
    staged.writeUInt32LE(tickerSite.patchedWords[0], tickerSite.offset);
    staged.writeUInt32LE(tickerSite.patchedWords[1], tickerSite.offset + 4);
    attempted.push('taskLogTicker');
  }

  const verified = analyzeSsdMitigation(staged);
  for (const name of attempted) {
    if (!verified.ok || verified.sites[name]?.status !== 'patched') {
      return {
        ok: false,
        supported: true,
        changed: false,
        appliedSites: [],
        alreadyPatchedSites: pre.patchedSites,
        skippedSites: pre.skippedSites,
        error: `SSD 缓解补丁内存复检失败: ${name}`,
        analysis: verified,
      };
    }
  }

  staged.copy(buf);
  return {
    ok: true,
    supported: true,
    changed: true,
    appliedSites: attempted,
    alreadyPatchedSites: pre.patchedSites,
    skippedSites: verified.skippedSites,
    analysis: verified,
  };
}

/**
 * Apply best-effort SSD write mitigation atomically to a target binary file.
 * Strictly blocks official Antigravity.app paths.
 * @param {string} targetPath
 */
function applySsdMitigation(targetPath) {
  assertNotOfficialAntigravityApp(targetPath, 'apply SSD write mitigation');
  if (!targetPath || !fs.existsSync(targetPath)) {
    return { ok: false, changed: false, error: `找不到目标文件: ${targetPath}` };
  }
  const stat = fs.statSync(targetPath);
  const buf = Buffer.from(fs.readFileSync(targetPath));
  const beforeSha = sha256Buffer(buf);
  const res = applySsdMitigationToBuffer(buf);
  if (!res.ok || !res.changed) {
    return { ...res, targetPath, beforeSha256: beforeSha, afterSha256: beforeSha };
  }

  const tmpPath = `${targetPath}.ssd_mit_tmp_${process.pid}`;
  try {
    fs.writeFileSync(tmpPath, buf);
    fs.chmodSync(tmpPath, stat.mode & 0o777);
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch {}
    return { ok: false, changed: false, targetPath, error: err.message || String(err) };
  }

  return {
    ...res,
    targetPath,
    beforeSha256: beforeSha,
    afterSha256: sha256Buffer(buf),
  };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  let mode = null;
  let target = null;
  let jsonOut = false;

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--analyze') {
      mode = 'analyze';
      target = args[++i];
    } else if (args[i] === '--apply') {
      mode = 'apply';
      target = args[++i];
    } else if (args[i] === '--json') {
      jsonOut = true;
    } else if (args[i] === '-h' || args[i] === '--help') {
      console.log('Usage: node payload/dist/hakimi-ssd-mitigation.js <--analyze|--apply> <binary> [--json]');
      process.exit(0);
    }
  }

  if (!mode || !target) {
    console.error('Usage: node payload/dist/hakimi-ssd-mitigation.js <--analyze|--apply> <binary> [--json]');
    process.exit(2);
  }

  try {
    const res = mode === 'apply' ? applySsdMitigation(target) : analyzeSsdMitigation(target);
    if (jsonOut) {
      console.log(JSON.stringify(res, null, 2));
    } else if (mode === 'apply') {
      const applied = (res.appliedSites || []).join(', ');
      const already = (res.alreadyPatchedSites || []).join(', ');
      const skipped = (res.skippedSites || []).join(', ');
      if (res.changed) {
        console.log(`✅ SSD 写入缓解补丁已生效: [${applied}]${skipped ? ` (已跳过: ${skipped})` : ''}`);
      } else if (already) {
        console.log(`✅ SSD 写入缓解补丁已处于生效状态: [${already}]${skipped ? ` (已跳过: ${skipped})` : ''}`);
      } else {
        console.log(`ℹ️  SSD 写入缓解补丁未命中可修位点（上游可能已修复或格式变更，已安全跳过）`);
      }
    } else {
      console.log(
        `[${res.status}] patched=[${(res.patchedSites || []).join(',')}] unpatched=[${(res.unpatchedSites || []).join(',')}] skipped=[${(res.skippedSites || []).join(',')}]`
      );
    }
    process.exit(res.ok ? 0 : 1);
  } catch (err) {
    if (jsonOut) console.log(JSON.stringify({ ok: false, error: err.message }, null, 2));
    else console.error(err.message);
    process.exit(1);
  }
}

module.exports = {
  SSD_TARGET_FUNCS,
  OLD_PRAGMA_PAGE_SIZE,
  NEW_PRAGMA_PAGE_SIZE,
  ORIG_TASK_TICKER_NS,
  PATCHED_TASK_TICKER_NS,
  ORIG_STREAMER_NS,
  PATCHED_STREAMER_NS,
  encodeMovz64,
  encodeMovk64,
  analyzeSsdMitigation,
  applySsdMitigationToBuffer,
  applySsdMitigation,
};
