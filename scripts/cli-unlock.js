#!/usr/bin/env node
'use strict';

const {
  analyzeAgyCli,
  applyAgyCliUnlock,
  restoreAgyCliBackup,
} = require('../payload/dist/meter-cli-unlock');

function parseArgs(argv) {
  const opts = { mode: 'analyze', binaryPath: null, dryRun: false, force: false, json: false, optional: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--apply') opts.mode = 'apply';
    else if (a === '--analyze') opts.mode = 'analyze';
    else if (a === '--restore') opts.mode = 'restore';
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--force') opts.force = true;
    else if (a === '--json') opts.json = true;
    else if (a === '--optional') opts.optional = true;
    else if (a === '--binary' && argv[i + 1]) opts.binaryPath = argv[++i];
  }
  return opts;
}

if (require.main === module) {
  const opts = parseArgs(process.argv.slice(2));
  try {
    let res;
    if (opts.mode === 'apply') {
      res = applyAgyCliUnlock({ binaryPath: opts.binaryPath, dryRun: opts.dryRun });
    } else if (opts.mode === 'restore') {
      res = restoreAgyCliBackup({ binaryPath: opts.binaryPath, force: opts.force });
    } else {
      res = analyzeAgyCli(opts.binaryPath);
    }
    if (opts.optional && !res.found && res.status === 'not_found') {
      if (opts.json) {
        console.log(JSON.stringify({ ...res, ok: true, skipped: true }, null, 2));
      } else {
        console.log('[cli-unlock] 未检测到本机 agy.exe CLI，已跳过（可选）');
      }
      process.exit(0);
    }
    if (opts.json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(`[cli-unlock] mode=${opts.mode} ok=${res.ok} status=${res.status || ''} path=${res.realPath || res.binaryPath || 'none'}`);
      if (!res.ok && res.error) console.error(`  error: ${res.error}`);
    }
    process.exit(res.ok ? 0 : 1);
  } catch (err) {
    console.error(`[cli-unlock] ERROR: ${err.message}`);
    process.exit(1);
  }
}

module.exports = { analyzeAgyCli, applyAgyCliUnlock, restoreAgyCliBackup };
