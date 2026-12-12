'use strict';

/**
 * Windows PE64 (PE32+) binary parser, Go `.gopclntab` symbol resolver,
 * Electron Fuse inspector/patcher, and embedded ASAR integrity updater.
 *
 * Supports:
 * - PE64 x86-64 (`IMAGE_FILE_MACHINE_AMD64 = 0x8664`)
 * - PE64 ARM64 (`IMAGE_FILE_MACHINE_ARM64 = 0xAA64`)
 * - Go 1.18+ (`0xFFFFFFF0`) and Go 1.20+ (`0xFFFFFFF1`) `.gopclntab`
 * - Electron FuseV1 (`EnableEmbeddedAsarIntegrityValidation`, fuse index 4)
 * - Embedded Windows PE `ElectronAsarIntegrity` JSON hash (UTF-8 & UTF-16LE)
 */

const fs = require('fs');
const path = require('path');
const { assertNotOfficialAntigravityApp, writeAtomicBuffer } = require('./asar-engine');
const { scanGopclntabBySuffix } = require('./binary-utils');

const IMAGE_DOS_SIGNATURE = 0x5a4d; // 'MZ'
const IMAGE_NT_SIGNATURE = 0x00004550; // 'PE\0\0'
const IMAGE_FILE_MACHINE_AMD64 = 0x8664;
const IMAGE_FILE_MACHINE_ARM64 = 0xaa64;
const IMAGE_NT_OPTIONAL_HDR64_MAGIC = 0x20b;

// Electron Fuse V1 wire sentinel & option indices
const ELECTRON_FUSE_SENTINEL = Buffer.from('dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX', 'ascii');
const FUSE_V1_OPTIONS = {
  RunAsNode: 0,
  EnableCookieEncryption: 1,
  EnableNodeOptionsEnvironmentVariable: 2,
  EnableNodeCliInspectArguments: 3,
  EnableEmbeddedAsarIntegrityValidation: 4,
  OnlyLoadAppFromAsar: 5,
  LoadBrowserProcessSpecificV8Snapshot: 6,
  GrantFileProtocolExtraPrivileges: 7,
};

function isPe64Buffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 0x100) return false;
  if (buf.readUInt16LE(0) !== IMAGE_DOS_SIGNATURE) return false;
  const peOff = buf.readUInt32LE(0x3c);
  if (peOff < 0x40 || peOff + 24 + 24 > buf.length) return false;
  if (buf.readUInt32LE(peOff) !== IMAGE_NT_SIGNATURE) return false;
  const machine = buf.readUInt16LE(peOff + 4);
  if (machine !== IMAGE_FILE_MACHINE_AMD64 && machine !== IMAGE_FILE_MACHINE_ARM64) return false;
  const optMagic = buf.readUInt16LE(peOff + 24);
  return optMagic === IMAGE_NT_OPTIONAL_HDR64_MAGIC;
}

function isPe64File(filePath) {
  let fd = null;
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size < 0x100) return false;
    fd = fs.openSync(filePath, 'r');
    const dos = Buffer.alloc(64);
    if (fs.readSync(fd, dos, 0, 64, 0) < 64) return false;
    if (dos.readUInt16LE(0) !== IMAGE_DOS_SIGNATURE) return false;
    const peOff = dos.readUInt32LE(0x3c);
    if (peOff < 0x40 || peOff + 28 > st.size) return false;
    const nt = Buffer.alloc(28);
    if (fs.readSync(fd, nt, 0, 28, peOff) < 28) return false;
    if (nt.readUInt32LE(0) !== IMAGE_NT_SIGNATURE) return false;
    const machine = nt.readUInt16LE(4);
    if (machine !== IMAGE_FILE_MACHINE_AMD64 && machine !== IMAGE_FILE_MACHINE_ARM64) return false;
    return nt.readUInt16LE(24) === IMAGE_NT_OPTIONAL_HDR64_MAGIC;
  } catch {
    return false;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

/**
 * Parse a 64-bit Windows PE (PE32+) executable buffer.
 */
function parsePe64(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 0x100) {
    throw new Error('Buffer too small to be a valid PE64 binary');
  }
  if (buf.readUInt16LE(0) !== IMAGE_DOS_SIGNATURE) {
    throw new Error('Missing MZ DOS signature (not a Windows PE binary)');
  }
  const peOff = buf.readUInt32LE(0x3c);
  if (peOff < 0x40 || peOff + 24 > buf.length) {
    throw new Error(`Invalid PE header offset: 0x${peOff.toString(16)}`);
  }
  if (buf.readUInt32LE(peOff) !== IMAGE_NT_SIGNATURE) {
    throw new Error('Missing PE\\0\\0 NT signature');
  }

  const machine = buf.readUInt16LE(peOff + 4);
  const arch =
    machine === IMAGE_FILE_MACHINE_AMD64
      ? 'x86-64'
      : machine === IMAGE_FILE_MACHINE_ARM64
        ? 'arm64'
        : null;
  if (!arch) {
    throw new Error(`Unsupported PE machine type: 0x${machine.toString(16)}`);
  }

  const numSections = buf.readUInt16LE(peOff + 6);
  const sizeOfOptionalHeader = buf.readUInt16LE(peOff + 20);
  const optOff = peOff + 24;
  if (optOff + sizeOfOptionalHeader > buf.length || sizeOfOptionalHeader < 112) {
    throw new Error('Truncated PE optional header');
  }
  const optMagic = buf.readUInt16LE(optOff);
  if (optMagic !== IMAGE_NT_OPTIONAL_HDR64_MAGIC) {
    throw new Error(`Only PE32+ (64-bit) executables are supported (magic=0x${optMagic.toString(16)})`);
  }

  const imageBaseBig = buf.readBigUInt64LE(optOff + 24);
  const imageBase = Number(imageBaseBig);
  const sectionTableOff = optOff + sizeOfOptionalHeader;
  const sections = [];
  const byName = new Map();

  for (let i = 0; i < numSections; i++) {
    const off = sectionTableOff + i * 40;
    if (off + 40 > buf.length) break;
    const rawName = buf.subarray(off, off + 8);
    const zeroIdx = rawName.indexOf(0);
    const name = rawName.subarray(0, zeroIdx >= 0 ? zeroIdx : 8).toString('utf8');
    const virtualSize = buf.readUInt32LE(off + 8);
    const virtualAddress = buf.readUInt32LE(off + 12);
    const sizeOfRawData = buf.readUInt32LE(off + 16);
    const pointerToRawData = buf.readUInt32LE(off + 20);
    const characteristics = buf.readUInt32LE(off + 36);
    const sec = {
      name,
      virtualSize,
      virtualAddress,
      va: imageBase + virtualAddress,
      vaBig: imageBaseBig + BigInt(virtualAddress),
      sizeOfRawData,
      pointerToRawData,
      characteristics,
    };
    sections.push(sec);
    if (name && !byName.has(name)) {
      byName.set(name, sec);
    }
  }

  const textSec =
    byName.get('.text') ||
    sections.find((s) => (s.characteristics & 0x20000020) === 0x20000020 && s.sizeOfRawData > 0);
  if (!textSec || textSec.sizeOfRawData <= 0) {
    throw new Error('PE64 executable missing .text code section');
  }

  return {
    format: 'PE64',
    arch,
    machine,
    imageBase,
    imageBaseBig,
    peOff,
    sections,
    byName,
    textVA: textSec.va,
    textRva: textSec.virtualAddress,
    textOff: textSec.pointerToRawData,
    textSize: textSec.sizeOfRawData,
    textVirtualSize: textSec.virtualSize,
  };
}

function fileOffsetToVa(pe, fileOff) {
  for (const sec of pe.sections) {
    if (
      sec.sizeOfRawData > 0 &&
      fileOff >= sec.pointerToRawData &&
      fileOff < sec.pointerToRawData + sec.sizeOfRawData
    ) {
      return pe.imageBase + sec.virtualAddress + (fileOff - sec.pointerToRawData);
    }
  }
  return pe.textVA - pe.textOff + fileOff;
}

/**
 * Resolve Go `.gopclntab` text base in a PE64 binary.
 * Handles:
 * 1. Direct `textStart` inside `[textVA, textVA + textSize)` (most Go PE binaries).
 * 2. Relative RVA `textStart` inside `[textRva, textRva + textSize)`.
 * 3. Go `firstmoduledata` pointer scan in `.data` / `.noptrdata` / `.rdata` when `textStart === 0`.
 * 4. Fallback to `.text` section start.
 */
function resolvePeGoTextBase(buf, pe, pclnOff, textStart) {
  const tva = pe.textVA;
  const toff = pe.textOff;
  const tsz = pe.textSize;

  if (textStart >= tva && textStart < tva + tsz) {
    return {
      goTextVA: textStart,
      goTextOff: toff + (textStart - tva),
      source: 'pclntab_header',
    };
  }
  if (textStart >= pe.textRva && textStart < pe.textRva + tsz) {
    return {
      goTextVA: pe.imageBase + textStart,
      goTextOff: toff + (textStart - pe.textRva),
      source: 'pclntab_rva',
    };
  }

  // Fallback: locate runtime.firstmoduledata where field[0] == VA(pclnOff)
  const pclnVa = fileOffsetToVa(pe, pclnOff);
  if (Number.isSafeInteger(pclnVa) && pclnVa > 0) {
    const needle = Buffer.alloc(8);
    needle.writeBigUInt64LE(BigInt(pclnVa), 0);
    for (const sec of pe.sections) {
      if (sec.name === '.text' || sec.sizeOfRawData < 0x160) continue;
      const start = sec.pointerToRawData;
      const end = Math.min(buf.length, start + sec.sizeOfRawData);
      let pos = start;
      while (pos < end - 0x100) {
        const hit = buf.indexOf(needle, pos);
        if (hit < 0 || hit >= end - 0x100) break;
        pos = hit + 8;
        // Scan following 0x160 bytes for repeated pointers into .text (minpc / text)
        const cands = new Map();
        for (let q = hit + 8; q + 8 <= Math.min(end, hit + 0x160); q += 8) {
          const valBig = buf.readBigUInt64LE(q);
          const val = Number(valBig);
          if (val >= tva && val < tva + tsz) {
            cands.set(val, (cands.get(val) || 0) + 1);
          }
        }
        if (cands.size > 0) {
          const bestVa = [...cands.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0][0];
          return {
            goTextVA: bestVa,
            goTextOff: toff + (bestVa - tva),
            source: 'pe_firstmoduledata',
          };
        }
      }
    }
  }

  return {
    goTextVA: tva,
    goTextOff: toff,
    source: 'text_section_start',
  };
}

/**
 * Find Go functions by suffix inside a parsed PE64 binary's `.gopclntab`.
 */
function findPeGoFunctions(buf, pe, targetSuffixes) {
  const minLC = pe.arch === 'arm64' ? 4 : 1;
  return scanGopclntabBySuffix(buf, targetSuffixes, {
    minLC,
    resolveBase: (pclnOff, textStart) => resolvePeGoTextBase(buf, pe, pclnOff, textStart),
  });
}

/**
 * Inspect Electron FuseV1 bytes embedded inside an Electron executable (`Antigravity.exe`).
 */
function inspectElectronFuses(buf) {
  if (!Buffer.isBuffer(buf)) return { found: false, reason: 'invalid_buffer' };
  const idx = buf.indexOf(ELECTRON_FUSE_SENTINEL);
  if (idx < 0) return { found: false, reason: 'sentinel_not_found' };
  const headerOff = idx + ELECTRON_FUSE_SENTINEL.length;
  if (headerOff + 2 > buf.length) return { found: false, reason: 'truncated' };
  const version = buf[headerOff];
  const fuseCount = buf[headerOff + 1];
  const fusesOff = headerOff + 2;
  if (version !== 1 || fuseCount < 1 || fusesOff + fuseCount > buf.length) {
    return { found: false, reason: 'unsupported_fuse_version', version, fuseCount };
  }

  const values = {};
  for (const [name, fuseIdx] of Object.entries(FUSE_V1_OPTIONS)) {
    if (fuseIdx < fuseCount) {
      const b = buf[fusesOff + fuseIdx];
      values[name] = b === 0x31 ? true : b === 0x30 ? false : null;
    }
  }

  return {
    found: true,
    sentinelOffset: idx,
    version,
    fuseCount,
    fusesOffset: fusesOff,
    values,
  };
}

/**
 * Flip Electron FuseV1 `EnableEmbeddedAsarIntegrityValidation` (index 4) to disabled (`'0'`),
 * allowing modified `resources\app.asar` to boot cleanly in the isolated Hakimi copy.
 */
function patchElectronAsarIntegrityFuse(buf, options = {}) {
  const info = inspectElectronFuses(buf);
  if (!info.found) {
    return { ok: true, found: false, modified: false, reason: info.reason };
  }
  const idx = FUSE_V1_OPTIONS.EnableEmbeddedAsarIntegrityValidation;
  if (idx >= info.fuseCount) {
    return { ok: true, found: true, modified: false, reason: 'fuse_index_absent' };
  }
  const targetByteOff = info.fusesOffset + idx;
  const cur = buf[targetByteOff];
  const desired = options.enable === true ? 0x31 : 0x30;
  if (cur === desired) {
    return {
      ok: true,
      found: true,
      modified: false,
      offset: targetByteOff,
      previous: cur === 0x31,
      current: desired === 0x31,
    };
  }
  buf[targetByteOff] = desired;
  return {
    ok: true,
    found: true,
    modified: true,
    offset: targetByteOff,
    previous: cur === 0x31,
    current: desired === 0x31,
  };
}

/**
 * Locate and update embedded Windows ElectronAsarIntegrity JSON hash (UTF-8 or UTF-16LE)
 * for `resources\app.asar` / `resources/app.asar` in-place (preserving exact byte length).
 */
function patchEmbeddedAsarIntegrityHash(buf, newSha256Hex) {
  const cleanHash = String(newSha256Hex || '').trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(cleanHash)) {
    throw new Error(`Invalid SHA-256 hex digest: ${newSha256Hex}`);
  }
  let replacements = 0;

  // 1. UTF-8 scan for `"app.asar"` followed nearby by `"value":"<64-hex>"`
  const utf8Anchor = Buffer.from('app.asar', 'utf8');
  let pos = 0;
  while (pos < buf.length) {
    const hit = buf.indexOf(utf8Anchor, pos);
    if (hit < 0) break;
    pos = hit + utf8Anchor.length;
    const winEnd = Math.min(buf.length, hit + 256);
    const sliceStr = buf.subarray(hit, winEnd).toString('latin1');
    const m = /"value"\s*:\s*"([0-9a-fA-F]{64})"/.exec(sliceStr);
    if (m) {
      const hexRel = m.index + m[0].indexOf(m[1]);
      const absOff = hit + hexRel;
      Buffer.from(cleanHash, 'ascii').copy(buf, absOff);
      replacements++;
    }
  }

  // 2. UTF-16LE scan (Windows PE .rsrc STRINGTABLE / RCDATA format)
  const utf16Anchor = Buffer.from('app.asar', 'utf16le');
  pos = 0;
  while (pos < buf.length) {
    const hit = buf.indexOf(utf16Anchor, pos);
    if (hit < 0) break;
    pos = hit + utf16Anchor.length;
    const winEnd = Math.min(buf.length, hit + 512);
    const sliceStr = buf.subarray(hit, winEnd).toString('utf16le');
    const m = /"value"\s*:\s*"([0-9a-fA-F]{64})"/.exec(sliceStr);
    if (m) {
      const charIdx = m.index + m[0].indexOf(m[1]);
      const absOff = hit + charIdx * 2;
      Buffer.from(cleanHash, 'utf16le').copy(buf, absOff);
      replacements++;
    }
  }

  return { ok: true, replacements };
}

/**
 * Synchronize Electron executable ASAR integrity on an isolated Hakimi copy:
 * - Updates any embedded `ElectronAsarIntegrity` SHA-256 hash in PE resources
 * - Disables `EnableEmbeddedAsarIntegrityValidation` fuse if enabled so repacked ASAR never blocks boot
 * Strictly refuses official Antigravity paths.
 */
function syncExeAsarIntegrity(exePath, asarSha256Hex, options = {}) {
  const resolved = path.resolve(String(exePath || ''));
  assertNotOfficialAntigravityApp(resolved, 'sync Electron executable ASAR integrity');
  if (!fs.existsSync(resolved)) {
    return { ok: false, error: `Executable not found: ${resolved}` };
  }
  const buf = fs.readFileSync(resolved);
  const hashRes = asarSha256Hex
    ? patchEmbeddedAsarIntegrityHash(buf, asarSha256Hex)
    : { ok: true, replacements: 0 };
  const fuseRes = options.keepFuseEnabled
    ? { ok: true, found: false, modified: false }
    : patchElectronAsarIntegrityFuse(buf, { enable: false });

  const modified = hashRes.replacements > 0 || Boolean(fuseRes.modified);
  if (modified) {
    writeAtomicBuffer(resolved, buf);
  }
  return {
    ok: true,
    exePath: resolved,
    modified,
    hashReplacements: hashRes.replacements,
    fuse: fuseRes,
  };
}

module.exports = {
  IMAGE_DOS_SIGNATURE,
  IMAGE_NT_SIGNATURE,
  IMAGE_FILE_MACHINE_AMD64,
  IMAGE_FILE_MACHINE_ARM64,
  IMAGE_NT_OPTIONAL_HDR64_MAGIC,
  ELECTRON_FUSE_SENTINEL,
  FUSE_V1_OPTIONS,
  isPe64Buffer,
  isPe64File,
  parsePe64,
  fileOffsetToVa,
  resolvePeGoTextBase,
  findPeGoFunctions,
  inspectElectronFuses,
  patchElectronAsarIntegrityFuse,
  patchEmbeddedAsarIntegrityHash,
  syncExeAsarIntegrity,
};
