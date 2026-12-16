#!/usr/bin/env node
//
// Syntax-check every client module.
//
// `app.js` reaches for the DOM, so Node cannot import it and no other test
// here touches it. A syntax error in it would leave a blank page, caught only
// by opening a browser. Parsing is cheap, so do it on every run.
//
// Usage:  node scripts/check-syntax.mjs

import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const staticDir = join(here, '..', 'sync-server', 'src', 'static');

const modules = [
  'app.js',
  'handshake.js',
  'negotiation.js',
  'pairing.js',
  'peer.js',
  'rendezvous.js',
  'settings.js',
  'latency.js',
  'log.js',
  'shortcuts.js',
  'room-state.js',
  'screen.js',
  'sync-math.js',
  'transport.js',
  'update.js',
];

// `node --check` treats .js as CommonJS and chokes on `import`, so each file
// is checked through a .mjs copy.
const scratch = mkdtempSync(join(tmpdir(), 'wwf-syntax-'));
let failures = 0;

try {
  for (const name of modules) {
    const copy = join(scratch, `${name.replace(/\.js$/, '')}.mjs`);
    copyFileSync(join(staticDir, name), copy);

    try {
      execFileSync(process.execPath, ['--check', copy], { stdio: 'pipe' });
      console.log(`  ok   ${name}`);
    } catch (err) {
      failures += 1;
      console.log(` FAIL  ${name}`);
      console.log(String(err.stderr ?? err.message).trim().split('\n').slice(0, 5).join('\n'));
    }
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

console.log(failures === 0 ? '\nevery client module parses' : `\n${failures} module(s) failed to parse`);
process.exit(failures === 0 ? 0 : 1);
