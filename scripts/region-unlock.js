#!/usr/bin/env node
'use strict';

const {
  analyzeRegionUnlock,
  applyRegionUnlock,
  getDefaultLanguageServerPath,
} = require('../payload/dist/meter-region-unlock');

function parseArgs(argv) {
  const opts = { mode: 'analyze', binary: null, appDir: null, dryRun: false, json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--apply') opts.mode = 'apply';
    else if (a === '--analyze') opts.mode = 'analyze';
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--json') opts.json = true;
    else if (a === '--binary' && argv[i + 1]) opts.binary = argv[++i];
    else if (a === '--app' && argv[i + 1]) opts.appDir = argv[++i];
  }
  return opts;
}

if (require.main === module) {
  const opts = parseArgs(process.argv.slice(2));
  const target = opts.binary || getDefaultLanguageServerPath(opts.appDir);
  try {
    const res =
      opts.mode === 'apply'
        ? applyRegionUnlock(target, { dryRun: opts.dryRun })
        : analyzeRegionUnlock(target);
    if (opts.json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(`[region-unlock] status=${res.status} arch=${res.arch || 'n/a'} fn=${res.fnName || 'n/a'} path=${res.binaryPath}`);
      if (!res.ok && res.error) console.error(`  error: ${res.error}`);
    }
    process.exit(res.ok ? 0 : 1);
  } catch (err) {
    console.error(`[region-unlock] ERROR: ${err.message}`);
    process.exit(1);
  }
}

module.exports = { analyzeRegionUnlock, applyRegionUnlock };
