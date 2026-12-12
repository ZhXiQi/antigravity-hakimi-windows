#!/usr/bin/env node
'use strict';

/**
 * CLI helper to fetch, SHA-512 verify, Authenticode verify, and extract
 * the latest official Windows Antigravity package into the single-slot clean-base cache.
 */

const { fetchAndPrepareOfficialCleanBase } = require('../payload/dist/hakimi-builder');

async function main() {
  const args = process.argv.slice(2);
  const json = args.includes('--json');
  const feedIdx = args.indexOf('--feed-url');
  const feedUrl = feedIdx >= 0 && args[feedIdx + 1] ? args[feedIdx + 1] : undefined;

  try {
    const res = await fetchAndPrepareOfficialCleanBase({ feedUrl });
    if (json) {
      console.log(JSON.stringify(res));
    } else {
      console.log(`[fetch-official] OK version=${res.version} cached=${res.cached} dir=${res.cleanDir}`);
    }
  } catch (err) {
    if (json) {
      console.log(JSON.stringify({ ok: false, error: err?.message || String(err) }));
    } else {
      console.error(`[fetch-official] ERROR: ${err?.message || String(err)}`);
    }
    process.exit(1);
  }
}

if (require.main === module) {
  void main();
}
