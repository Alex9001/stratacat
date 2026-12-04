import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, copyFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const digest = value => createHash('sha256').update(value).digest('hex');
const expected = {
  UBLOCK_ORIGIN_ID: 'uBlock0@raymondhill.net',
  UBLOCK_ORIGIN_VERSION: '1.77.4',
  UBLOCK_ORIGIN_XPI: 'uBlock0@raymondhill.net.xpi',
  UBLOCK_ORIGIN_URL: 'https://addons.mozilla.org/firefox/downloads/file/5316374/ublock_origin-1.77.4.xpi',
  UBLOCK_ORIGIN_SHA256: '5ffd52b863d5a02a639423e90252f7a7f8866c5599e360970f4d1f69dfc4b74a',
};

function fixture(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'ublock-packaging-'));
  try {
    mkdirSync(join(dir, 'scripts'));
    mkdirSync(join(dir, 'bin'));
    for (const file of ['common.sh', 'fetch-upstream.sh']) {
      copyFileSync(join(root, 'scripts', file), join(dir, 'scripts', file));
    }
    const lock = readFileSync(join(root, 'upstream.lock'), 'utf8')
      .replace(/^UBLOCK_ORIGIN_SHA256=.*$/m, `UBLOCK_ORIGIN_SHA256="${digest('valid xpi')}"`)
      .replace(/^UPSTREAM_SHA256=.*$/m, `UPSTREAM_SHA256=${digest('valid archive')}`);
    writeFileSync(join(dir, 'upstream.lock'), lock);
    const env = { ...process.env, PATH: `${join(dir, 'bin')}:${process.env.PATH}` };
    fn(dir, env);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function bash(dir, env, script) {
  return spawnSync('bash', ['-c', script], { cwd: dir, env, encoding: 'utf8' });
}

test('lock pins the official uBlock release', () => {
  const lock = readFileSync(join(root, 'upstream.lock'), 'utf8');
  for (const [name, value] of Object.entries(expected)) {
    assert.match(lock, new RegExp(`^${name}="${value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"$`, 'm'));
  }
  assert.match(expected.UBLOCK_ORIGIN_SHA256, /^[a-f0-9]{64}$/);
  assert.equal(expected.UBLOCK_ORIGIN_XPI, `${expected.UBLOCK_ORIGIN_ID}.xpi`);
});

test('packaging scripts have valid bash syntax', () => {
  for (const file of ['common.sh', 'fetch-upstream.sh', 'package.sh']) {
    execFileSync('bash', ['-n', join(root, 'scripts', file)]);
  }
});

test('verification accepts only matching content and cached XPI works offline', () => fixture((dir, env) => {
  const downloads = join(dir, 'build', 'downloads');
  mkdirSync(downloads, { recursive: true });
  const xpi = join(downloads, expected.UBLOCK_ORIGIN_XPI);
  writeFileSync(xpi, 'valid xpi');
  writeFileSync(join(dir, 'bin', 'curl'), '#!/bin/sh\nexit 99\n', { mode: 0o755 });
  let result = bash(dir, env, 'source scripts/common.sh; verify_ublock_xpi "$ublock_xpi"; ensure_ublock_xpi');
  assert.equal(result.status, 0, result.stderr);
  writeFileSync(xpi, 'wrong');
  result = bash(dir, env, 'source scripts/common.sh; verify_ublock_xpi "$ublock_xpi"');
  assert.notEqual(result.status, 0);
}));

test('mismatched and failed downloads leave no partial files', () => fixture((dir, env) => {
  const curl = join(dir, 'bin', 'curl');
  writeFileSync(curl, '#!/bin/sh\nwhile [ "$1" != "--output" ]; do shift; done\nprintf wrong > "$2"\n', { mode: 0o755 });
  let result = bash(dir, env, 'source scripts/common.sh; ensure_ublock_xpi');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /SHA-256 mismatch/);
  assert.deepEqual(readdirSync(join(dir, 'build', 'downloads')), []);
  writeFileSync(curl, '#!/bin/sh\nwhile [ "$1" != "--output" ]; do shift; done\nprintf partial > "$2"\nexit 1\n', { mode: 0o755 });
  result = bash(dir, env, 'source scripts/common.sh; ensure_ublock_xpi');
  assert.notEqual(result.status, 0);
  assert.deepEqual(readdirSync(join(dir, 'build', 'downloads')), []);
}));

test('fetch checks uBlock even when the Firefox archive is cached', () => fixture((dir, env) => {
  const downloads = join(dir, 'build', 'downloads');
  mkdirSync(downloads, { recursive: true });
  writeFileSync(join(downloads, 'firefox-153.8.0esr.source.tar.xz'), 'valid archive');
  writeFileSync(join(dir, 'bin', 'curl'), '#!/bin/sh\nwhile [ "$1" != "--output" ]; do shift; done\nprintf "valid xpi" > "$2"\n', { mode: 0o755 });
  const result = bash(dir, env, 'bash scripts/fetch-upstream.sh');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(join(downloads, expected.UBLOCK_ORIGIN_XPI), 'utf8'), 'valid xpi');
  assert.deepEqual(result.stdout.trim().split('\n'), [join(downloads, 'firefox-153.8.0esr.source.tar.xz'), join(downloads, expected.UBLOCK_ORIGIN_XPI)]);
}));

test('package installs the XPI into distribution extensions', () => {
  const script = readFileSync(join(root, 'scripts', 'package.sh'), 'utf8');
  assert.match(script, /^ensure_ublock_xpi$/m);
  assert.match(script, /^install -Dm644 -- "\$ublock_xpi" "\$app_dir\/distribution\/extensions\/\$UBLOCK_ORIGIN_XPI"$/m);
});
