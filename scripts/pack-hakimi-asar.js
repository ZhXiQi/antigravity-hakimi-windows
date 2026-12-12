#!/usr/bin/env node
'use strict';

const path = require('path');
const { packHakimiAsar } = require('../payload/dist/hakimi-asar-packer');

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--src' && argv[i + 1]) opts.srcAsar = argv[++i];
    else if (a === '--dest' && argv[i + 1]) opts.destAsar = argv[++i];
    else if (a === '--exe' && argv[i + 1]) opts.exePath = argv[++i];
    else if (a === '--hash-out' && argv[i + 1]) opts.hashOut = argv[++i];
    else if (a === '--icon-png' && argv[i + 1]) opts.iconPng = argv[++i];
    else if (a === '--client-lang' && argv[i + 1]) {
      opts.clientLang = argv[++i];
      opts.hasExplicitLang = true;
    } else if (a === '--state-dir' && argv[i + 1]) opts.stateDir = argv[++i];
    else if (a === '--force-config') opts.forceConfig = true;
    else if (a === '--skip-config') opts.skipConfig = true;
    else if (a === '--json') opts.json = true;
  }
  return opts;
}

if (require.main === module) {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.srcAsar || !opts.destAsar) {
    console.error('Usage: node scripts/pack-hakimi-asar.js --src <src.asar> --dest <dest.asar> [--exe <Antigravity.exe>] [--icon-png <icon.png>] [--client-lang zh-CN|en] [--skip-config]');
    process.exit(2);
  }
  try {
    const res = packHakimiAsar({
      ...opts,
      payloadDistDir: path.resolve(__dirname, '..', 'payload', 'dist'),
    });
    if (opts.json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(`[pack-hakimi-asar] OK sha256=${res.sha256}`);
    }
  } catch (err) {
    console.error(`[pack-hakimi-asar] ERROR: ${err.message}`);
    process.exit(1);
  }
}

module.exports = { packHakimiAsar };
