#!/usr/bin/env node
'use strict';

const { replaceAsarIcon } = require('../payload/dist/hakimi-icon-manager');

if (require.main === module) {
  const args = process.argv.slice(2);
  const opts = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--asar' && args[i + 1]) opts.asarPath = args[++i];
    else if (a === '--icon-png' && args[i + 1]) opts.iconPngPath = args[++i];
    else if (a === '--exe' && args[i + 1]) opts.exePath = args[++i];
  }
  if (!opts.asarPath || !opts.iconPngPath) {
    console.error('Usage: node scripts/replace-asar-icon.js --asar <app.asar> --icon-png <icon.png> [--exe <Antigravity.exe>]');
    process.exit(2);
  }
  try {
    const res = replaceAsarIcon(opts);
    console.log(JSON.stringify(res, null, 2));
  } catch (err) {
    console.error(`[replace-asar-icon] ERROR: ${err.message}`);
    process.exit(1);
  }
}

module.exports = { replaceAsarIcon };
