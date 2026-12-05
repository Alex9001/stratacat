import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, copyFileSync, readdirSync, rmSync, existsSync, symlinkSync } from 'node:fs';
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

function buildFixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'brandbrowser-build-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const objDir = join(dir, 'build', 'obj');
  const binDir = join(objDir, 'dist', 'bin');
  const marker = join(binDir, 'browser', '.purgecaches');
  mkdirSync(join(binDir, 'browser'), { recursive: true });
  mkdirSync(join(dir, 'scripts'));
  for (const file of ['build.sh', 'package.sh']) {
    copyFileSync(join(root, 'scripts', file), join(dir, 'scripts', file));
  }
  // Stub Mach and unrelated asset installs so the cache behavior runs without a Gecko checkout.
  writeFileSync(join(dir, 'scripts', 'common.sh'), `
repo_dir=$PWD
build_dir="$repo_dir/build"
obj_dir="$build_dir/obj"
UBLOCK_ORIGIN_XPI=fixture.xpi
ublock_xpi="$build_dir/$UBLOCK_ORIGIN_XPI"
die() { printf '%s\\n' "$*" >&2; exit 1; }
enter_source() { :; }
require_build() { :; }
ensure_ublock_xpi() { :; }
install() { :; }
run_mach() {
    if [[ $1 == package && -e "$obj_dir/dist/bin/browser/.purgecaches" ]]; then
        die "Cache marker survived until Mach packaging"
    fi
    if [[ $* == build ]]; then
        bash -c 'printf "build %s\\n" "$MOZ_BUILD_DATE"'
    else
        printf '%s\\n' "$*"
    fi
}
`);
  const env = { ...process.env, BRANDBROWSER_PREBUILT_AGENT: '1', BRANDBROWSER_PREBUILT_VPN_BRIDGE: '1' };
  delete env.MOZ_BUILD_DATE;
  const run = (args, overrides = {}) => execFileSync('bash', args, {
    cwd: dir,
    env: { ...env, ...overrides },
    encoding: 'utf8',
  }).trim().split('\n');
  return { dir, objDir, binDir, marker, run };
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
  for (const file of ['common.sh', 'fetch-upstream.sh', 'build.sh', 'package.sh']) {
    execFileSync('bash', ['-n', join(root, 'scripts', file)]);
  }
});

test('faster builds mark the Gecko cache for purging and full builds clear the marker', t => {
  const { marker, run } = buildFixture(t);
  assert.deepEqual(run(['scripts/build.sh', '--faster']), ['build faster']);
  assert.ok(existsSync(marker));
  const [build] = run(['scripts/build.sh']);
  assert.match(build, /^build [0-9]{14}$/);
  assert.equal(existsSync(marker), false);
  const buildDate = '20261205010101';
  assert.deepEqual(run(['scripts/build.sh'], { MOZ_BUILD_DATE: buildDate }), [`build ${buildDate}`]);
});

test('packaging checks embedded BuildIDs and excludes the Gecko cache marker from the release', async t => {
  const buildId = '20261205010101';
  const olderId = '20261204010101';
  for (const [name, options] of Object.entries({
    'matching BuildIDs': {},
    'application.ini fallback': { omitHeader: true },
    'cache marker': { markCache: true, rebuild: true },
    'stale executable': { staleBinary: 'brand-browser', rebuild: true },
    'stale libxul with a caller-supplied build date': {
      staleBinary: 'libxul.so', rebuild: true, buildDate: '20261201010101',
    },
    'missing BuildID': { omitHeader: true, omitIniId: true, rebuild: true },
    'missing BuildID files': { omitHeader: true, omitIni: true, rebuild: true },
  })) {
    await t.test(name, t => {
      const { dir, objDir, binDir, marker, run } = buildFixture(t);
      const applicationIni = options.omitIniId ? '[App]\n' : `[App]\nBuildID=${buildId}\n`;
      if (!options.omitIni) {
        writeFileSync(join(binDir, 'application.ini'), applicationIni);
      }
      if (!options.omitHeader) {
        writeFileSync(join(objDir, 'buildid.h'), `#define MOZ_BUILDID ${buildId}\n`);
      }
      for (const binary of ['brand-browser', 'libxul.so']) {
        writeFileSync(join(binDir, binary), `\0${binary === options.staleBinary ? olderId : buildId}\0`);
      }
      if (options.markCache) {
        writeFileSync(marker, '');
      }

      symlinkSync(join(root, 'overlay'), join(dir, 'overlay'), 'dir');
      mkdirSync(join(dir, 'build', 'bin'));
      for (const binary of ['brandbrowser-agent', 'brandbrowser-vpn-bridge']) {
        writeFileSync(join(dir, 'build', 'bin', binary), '');
      }
      const payload = join(dir, 'payload');
      const app = join(payload, 'brand-browser');
      mkdirSync(join(app, 'browser'), { recursive: true });
      writeFileSync(join(app, 'application.ini'), applicationIni);
      writeFileSync(join(app, 'browser', '.purgecaches'), '');
      const inputTarball = join(objDir, 'dist', 'brand-browser-fixture.tar.xz');
      execFileSync('tar', ['-cJf', inputTarball, '-C', payload, 'brand-browser']);

      const overrides = options.buildDate ? { MOZ_BUILD_DATE: options.buildDate } : {};
      const output = run(['scripts/package.sh'], overrides);
      const artifact = output.pop();
      if (options.rebuild) {
        const build = output.shift();
        if (options.buildDate) {
          assert.equal(build, `build ${options.buildDate}`);
        } else {
          assert.match(build, /^build [0-9]{14}$/);
        }
      }
      assert.deepEqual(output, ['package']);
      assert.equal(existsSync(marker), false);
      const files = execFileSync('tar', ['-tJf', artifact], { encoding: 'utf8' }).trim().split('\n');
      assert.ok(files.includes('brand-browser/application.ini'));
      assert.ok(!files.includes('brand-browser/browser/.purgecaches'));
    });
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
