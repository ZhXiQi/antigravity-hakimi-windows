#!/usr/bin/env node
'use strict';

const { buildWindowsIcon } = require('../payload/dist/hakimi-icon-manager');

if (require.main === module) {
  const args = process.argv.slice(2);
  const opts = { rawIcon: false };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--input' && args[i + 1]) opts.srcPath = args[++i];
    else if (a === '--out-ico' && args[i + 1]) opts.outIco = args[++i];
    else if (a === '--out-png' && args[i + 1]) opts.outPng = args[++i];
    else if (a === '--raw-icon') opts.rawIcon = true;
  }
  if (!opts.srcPath || (!opts.outIco && !opts.outPng)) {
    console.error('Usage: node scripts/build-win-icon.js --input <img_path> [--out-ico <icon.ico>] [--out-png <icon.png>] [--raw-icon]');
    process.exit(2);
  }
  try {
    const res = buildWindowsIcon(opts);
    console.log(JSON.stringify(res, null, 2));
  } catch (err) {
    console.error(`[build-win-icon] ERROR: ${err.message}`);
    process.exit(1);
  }
}

module.exports = { buildWindowsIcon };
