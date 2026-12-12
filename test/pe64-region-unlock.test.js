'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const WIN_ROOT = path.resolve(__dirname, '..');
const peUtils = require(path.join(WIN_ROOT, 'payload', 'dist', 'pe-utils.js'));
const regionUnlock = require(path.join(WIN_ROOT, 'payload', 'dist', 'meter-region-unlock.js'));
const cliUnlock = require(path.join(WIN_ROOT, 'payload', 'dist', 'meter-cli-unlock.js'));

/**
 * Construct a minimal valid PE64 (PE32+) executable with `.text` and `.rdata` (containing Go `.gopclntab`)
 * for unit testing x86-64 and ARM64 adaptive region unlock.
 */
function buildSyntheticGoPe64({ arch = 'x86-64', fnName, fnCode }) {
  const isArm64 = arch === 'arm64';
  const machine = isArm64 ? peUtils.IMAGE_FILE_MACHINE_ARM64 : peUtils.IMAGE_FILE_MACHINE_AMD64;
  const imageBase = 0x140000000n;
  const textRva = 0x1000;
  const textOff = 0x400;
  const textSize = Math.max(0x400, Math.ceil((fnCode.length + 0x40) / 0x200) * 0x200);
  const rdataRva = 0x1000 + Math.ceil(textSize / 0x1000) * 0x1000;
  const rdataOff = textOff + textSize;

  // Build Go 1.20+ .gopclntab (magic 0xFFFFFFF1)
  const nameBuf = Buffer.from(`${fnName}\0`, 'utf8');
  const minLC = isArm64 ? 4 : 1;
  const nfunc = 1;
  const headerSize = 0x80;
  const fnNameOff = headerSize;
  const funcTabOff = headerSize + Math.ceil(nameBuf.length / 8) * 8;
  // functab: [entry0, funcInfoOff0, entryEnd, 0] + funcInfo record [entryOff, nameOff]
  const pclnSize = funcTabOff + 64;
  const pcln = Buffer.alloc(pclnSize);
  pcln.writeUInt32LE(0xfffffff1, 0);
  pcln[4] = 0;
  pcln[5] = 0;
  pcln[6] = minLC;
  pcln[7] = 8;
  pcln.writeBigUInt64LE(BigInt(nfunc), 8);
  pcln.writeBigUInt64LE(imageBase + BigInt(textRva), 24); // textStart
  pcln.writeBigUInt64LE(BigInt(fnNameOff), 32); // funcnameOffset
  pcln.writeBigUInt64LE(BigInt(funcTabOff), 64); // pclnOffset (functab)
  nameBuf.copy(pcln, fnNameOff);

  const funcInfoRel = 16; // right after 2 functab entries (16 bytes)
  pcln.writeUInt32LE(0x20, funcTabOff); // fn entry offset from textStart
  pcln.writeUInt32LE(funcInfoRel, funcTabOff + 4);
  pcln.writeUInt32LE(0x20 + fnCode.length, funcTabOff + 8); // next entry offset
  pcln.writeUInt32LE(0, funcTabOff + 12);
  pcln.writeUInt32LE(0x20, funcTabOff + funcInfoRel);
  pcln.writeInt32LE(0, funcTabOff + funcInfoRel + 4); // name offset = 0

  const rdataSize = Math.ceil(pcln.length / 0x200) * 0x200;
  const totalSize = rdataOff + rdataSize;
  const buf = Buffer.alloc(totalSize);

  // DOS header
  buf.writeUInt16LE(peUtils.IMAGE_DOS_SIGNATURE, 0);
  const peOff = 0x80;
  buf.writeUInt32LE(peOff, 0x3c);

  // NT headers
  buf.writeUInt32LE(peUtils.IMAGE_NT_SIGNATURE, peOff);
  buf.writeUInt16LE(machine, peOff + 4);
  buf.writeUInt16LE(2, peOff + 6); // NumberOfSections
  const optSize = 240;
  buf.writeUInt16LE(optSize, peOff + 20);
  const optOff = peOff + 24;
  buf.writeUInt16LE(peUtils.IMAGE_NT_OPTIONAL_HDR64_MAGIC, optOff);
  buf.writeBigUInt64LE(imageBase, optOff + 24);

  // Section 0: .text
  const sec0 = optOff + optSize;
  Buffer.from('.text\0\0\0', 'ascii').copy(buf, sec0);
  buf.writeUInt32LE(textSize, sec0 + 8);
  buf.writeUInt32LE(textRva, sec0 + 12);
  buf.writeUInt32LE(textSize, sec0 + 16);
  buf.writeUInt32LE(textOff, sec0 + 20);
  buf.writeUInt32LE(0x60000020, sec0 + 36);

  // Section 1: .rdata
  const sec1 = sec0 + 40;
  Buffer.from('.rdata\0\0', 'ascii').copy(buf, sec1);
  buf.writeUInt32LE(rdataSize, sec1 + 8);
  buf.writeUInt32LE(rdataRva, sec1 + 12);
  buf.writeUInt32LE(rdataSize, sec1 + 16);
  buf.writeUInt32LE(rdataOff, sec1 + 20);
  buf.writeUInt32LE(0x40000040, sec1 + 36);

  fnCode.copy(buf, textOff + 0x20);
  pcln.copy(buf, rdataOff);
  return buf;
}

/**
 * Build realistic x86-64 machine code for `authclient.ValidateAndOnboardAccount`
 * containing a free-tier ineligibleTiers loop with `cmp rax, 9; jne loopTop; movabs "free-tie"; cmp byte [rcx+8], 'r'; jne loopTop; <match body>`.
 */
function buildSyntheticX64FreeTierCode() {
  const code = Buffer.alloc(0x80, 0x90);
  // 0x00: loopTop (exit check: jge 0x60)
  code[0x00] = 0x7d; // jge short
  code[0x01] = 0x5e; // target = 0x02 + 0x5e = 0x60
  // 0x10: cmp rax, 9 -> 48 83 f8 09
  Buffer.from([0x48, 0x83, 0xf8, 0x09]).copy(code, 0x10);
  // 0x14: jne short 0x00 -> 75 ea (0x16 - 0x16 = 0x00)
  code[0x14] = 0x75;
  code[0x15] = (-0x16) & 0xff;
  // 0x16: movabs rdx, "free-tie" -> 48 ba "free-tie"
  code[0x16] = 0x48;
  code[0x17] = 0xba;
  Buffer.from('free-tie', 'ascii').copy(code, 0x18);
  // 0x20: cmp byte ptr [rcx+8], 'r' -> 80 79 08 72
  Buffer.from([0x80, 0x79, 0x08, 0x72]).copy(code, 0x20);
  // 0x24: jne short 0x00 -> 75 da (0x26 - 0x26 = 0x00)
  code[0x24] = 0x75;
  code[0x25] = (-0x26) & 0xff;
  // 0x26..0x5f: non-trivial match body (not early return nil)
  code[0x26] = 0x48;
  code[0x27] = 0x89;
  code[0x28] = 0xc3;
  // 0x60: loop exit
  code[0x60] = 0xc3;
  return code;
}

test('PE64 x86-64 parser and adaptive region unlock patches free-tier branch cleanly and idempotently', () => {
  const peBuf = buildSyntheticGoPe64({
    arch: 'x86-64',
    fnName: 'google3/antigravity/authclient.ValidateAndOnboardAccount',
    fnCode: buildSyntheticX64FreeTierCode(),
  });

  const pe = peUtils.parsePe64(peBuf);
  assert.equal(pe.arch, 'x86-64');
  assert.equal(pe.format, 'PE64');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-win-pe-test-'));
  try {
    const binPath = path.join(tmpDir, 'language_server_windows_x64.exe');
    fs.writeFileSync(binPath, peBuf);

    const before = regionUnlock.analyzeRegionUnlock(binPath);
    assert.equal(before.ok, true);
    assert.equal(before.arch, 'x86-64');
    assert.equal(before.status, 'unpatched');
    assert.equal(before.currentBytes[0], 0x75); // jne
    assert.equal(before.patchedBytes[0], 0xeb); // jmp

    const dry = regionUnlock.applyRegionUnlock(binPath, { dryRun: true });
    assert.equal(dry.ok, true);
    assert.equal(dry.status, 'would_patch');
    assert.equal(dry.changed, false);

    const applied = regionUnlock.applyRegionUnlock(binPath);
    assert.equal(applied.ok, true);
    assert.equal(applied.changed, true);
    assert.equal(applied.status, 'patched');
    assert.notEqual(applied.beforeSha256, applied.afterSha256);

    // Idempotent second run
    const second = regionUnlock.applyRegionUnlock(binPath);
    assert.equal(second.ok, true);
    assert.equal(second.changed, false);
    assert.equal(second.status, 'already_patched');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('meter-cli-unlock creates backup, patches agy.exe, and restores verified original', () => {
  const peBuf = buildSyntheticGoPe64({
    arch: 'x86-64',
    fnName: 'authclient.ValidateAndOnboardAccount',
    fnCode: buildSyntheticX64FreeTierCode(),
  });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-win-cli-test-'));
  const stateDir = path.join(tmpDir, 'state');
  const agyPath = path.join(tmpDir, 'agy.exe');
  try {
    fs.writeFileSync(agyPath, peBuf);
    const origBytes = Buffer.from(peBuf);

    const res = cliUnlock.applyAgyCliUnlock({ binaryPath: agyPath, stateDir });
    assert.equal(res.ok, true);
    assert.equal(res.changed, true);
    assert.equal(res.status, 'patched');
    assert.ok(res.backupPath && fs.existsSync(res.backupPath));

    const restoreRes = cliUnlock.restoreAgyCliBackup({ binaryPath: agyPath, stateDir });
    assert.equal(restoreRes.ok, true);
    assert.equal(restoreRes.restored.length, 1);
    assert.equal(fs.readFileSync(agyPath).equals(origBytes), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Electron FuseV1 EnableEmbeddedAsarIntegrityValidation and embedded UTF-8/UTF-16LE hashes patch cleanly', () => {
  const oldHash = 'a'.repeat(64);
  const newHash = '0123456789abcdef'.repeat(4);

  const fuseWire = Buffer.concat([
    peUtils.ELECTRON_FUSE_SENTINEL,
    Buffer.from([1, 8]), // version=1, fuseCount=8
    Buffer.from('11111100', 'ascii'), // index 4 (EnableEmbeddedAsarIntegrityValidation) = '1'
  ]);
  const utf8Res = Buffer.from(`{"resources\\\\app.asar":{"algorithm":"SHA256","value":"${oldHash}"}}`, 'utf8');
  const utf16Res = Buffer.from(`{"resources\\\\app.asar":{"algorithm":"SHA256","value":"${oldHash}"}}`, 'utf16le');
  const fakeExe = Buffer.concat([Buffer.alloc(64, 0), fuseWire, Buffer.alloc(32, 0), utf8Res, Buffer.alloc(32, 0), utf16Res]);

  const inspected = peUtils.inspectElectronFuses(fakeExe);
  assert.equal(inspected.found, true);
  assert.equal(inspected.values.EnableEmbeddedAsarIntegrityValidation, true);

  const fusePatch = peUtils.patchElectronAsarIntegrityFuse(fakeExe, { enable: false });
  assert.equal(fusePatch.ok, true);
  assert.equal(fusePatch.modified, true);
  assert.equal(fusePatch.current, false);
  assert.equal(peUtils.inspectElectronFuses(fakeExe).values.EnableEmbeddedAsarIntegrityValidation, false);

  const hashPatch = peUtils.patchEmbeddedAsarIntegrityHash(fakeExe, newHash);
  assert.equal(hashPatch.ok, true);
  assert.equal(hashPatch.replacements, 2);
  assert.ok(fakeExe.includes(Buffer.from(newHash, 'ascii')));
  assert.ok(fakeExe.includes(Buffer.from(newHash, 'utf16le')));
});
