#!/usr/bin/env node
'use strict';

/**
 * Windows Google Antigravity VSCode extension backend (`~/.gemini/bin/agy.exe`)
 * PE64 adaptive region unlock CLI.
 */

const {
  detectVscodeExtensionBackend,
  analyzeAgyCli,
  applyAgyCliUnlock,
  restoreAgyCliBackup,
} = require('../payload/dist/meter-cli-unlock');

function parseArgs(argv) {
  const opts = { mode: 'apply', binaryPath: null, dryRun: false, force: false, json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--apply') opts.mode = 'apply';
    else if (a === '--analyze') opts.mode = 'analyze';
    else if (a === '--restore') opts.mode = 'restore';
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--force') opts.force = true;
    else if (a === '--json') opts.json = true;
    else if (a === '--binary' && argv[i + 1]) opts.binaryPath = argv[++i];
  }
  return opts;
}

if (require.main === module) {
  const opts = parseArgs(process.argv.slice(2));
  try {
    const detected = detectVscodeExtensionBackend({ binaryPath: opts.binaryPath });
    if (!detected.found) {
      const out = {
        ok: false,
        found: false,
        binaryPath: detected.binaryPath,
        error: detected.error || `未找到 VSCode 扩展后端: ${detected.binaryPath}`,
      };
      console.log(opts.json ? JSON.stringify(out, null, 2) : `[vscode-unlock] ${out.error}`);
      process.exit(1);
    }

    let res;
    if (opts.mode === 'analyze') {
      res = analyzeAgyCli(detected.realPath);
    } else if (opts.mode === 'restore') {
      res = restoreAgyCliBackup({ binaryPath: detected.realPath, force: opts.force });
    } else {
      res = applyAgyCliUnlock({ binaryPath: detected.realPath, dryRun: opts.dryRun });
    }

    if (opts.json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(`[vscode-unlock] mode=${opts.mode} ok=${res.ok} status=${res.status || ''} path=${detected.realPath}`);
      if (!res.ok && res.error) console.error(`  error: ${res.error}`);
    }
    process.exit(res.ok ? 0 : 1);
  } catch (err) {
    console.error(`[vscode-unlock] ERROR: ${err.message}`);
    process.exit(1);
  }
}

module.exports = { detectVscodeExtensionBackend };
