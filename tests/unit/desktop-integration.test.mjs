import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, copyFileSync, cpSync, writeFileSync, readFileSync, existsSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

const repository = resolve(import.meta.dirname, '../..');
const sizes = [16, 22, 24, 32, 48, 64, 128, 256];

function linkCommands(bin, commands) {
  for (const command of commands) {
    const result = spawnSync('sh', ['-c', 'command -v "$1"', 'sh', command], { encoding: 'utf8' });
    assert.equal(result.status, 0, `missing test prerequisite ${command}`);
    symlinkSync(result.stdout.trim(), join(bin, command));
  }
}

test('installs and refreshes desktop integration in an isolated environment', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'brandbrowser-desktop-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const home = join(root, 'home');
  const data = join(root, 'data');
  const cache = join(root, 'cache');
  const bin = join(root, 'bin');
  const log = join(root, 'calls');
  for (const dir of [repo, home, data, cache, bin, join(repo, 'packaging'), join(repo, 'overlay/browser/branding')]) mkdirSync(dir, { recursive: true });
  copyFileSync(join(repository, 'brandbrowser.sh'), join(repo, 'brandbrowser.sh'));
  copyFileSync(join(repository, 'packaging/brand-browser.desktop'), join(repo, 'packaging/brand-browser.desktop'));
  cpSync(join(repository, 'overlay/browser/branding/brandbrowser'), join(repo, 'overlay/browser/branding/brandbrowser'), { recursive: true });
  linkCommands(bin, ['bash', 'dirname', 'mkdir', 'install', 'mktemp', 'chmod', 'mv', 'rm', 'touch', 'cmp', 'uname']);
  for (const command of ['gtk-update-icon-cache', 'update-desktop-database', 'kbuildsycoca6', 'dbus-send']) {
    writeFileSync(join(bin, command), `#!/bin/bash\nprintf '%s\\n' '${command} '"$*" >> "$TEST_LOG"\n`, { mode: 0o755 });
  }
  const env = { HOME: home, XDG_DATA_HOME: data, XDG_CACHE_HOME: cache, PATH: bin, TEST_LOG: log, DBUS_SESSION_BUS_ADDRESS: 'test:address' };
  const run = (...args) => {
    const result = spawnSync(join(bin, 'bash'), [join(repo, 'brandbrowser.sh'), ...args], { env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  };
  const staleCache = join(cache, 'icon-cache.kcache');
  writeFileSync(staleCache, 'stale');
  run('--install-desktop');
  const overlay = join(repo, 'overlay/browser/branding/brandbrowser');
  const icons = join(data, 'icons/hicolor');
  for (const size of sizes) {
    assert.deepEqual(readFileSync(join(icons, `${size}x${size}/apps/brand-browser.png`)), readFileSync(join(overlay, `default${size}.png`)));
  }
  assert.deepEqual(readFileSync(join(icons, 'scalable/apps/brand-browser.svg')), readFileSync(join(overlay, 'content/about-logo.svg')));
  const template = readFileSync(join(repo, 'packaging/brand-browser.desktop'), 'utf8');
  const expected = template.replace(/^Exec=brand-browser/gm, `Exec="${join(repo, 'brandbrowser.sh')}"`);
  assert.equal(readFileSync(join(data, 'applications/brand-browser.desktop'), 'utf8'), expected);
  assert.equal(existsSync(staleCache), false);
  const calls = readFileSync(log, 'utf8').trim().split('\n');
  assert.ok(calls.includes(`gtk-update-icon-cache -f -t -q ${icons}`));
  assert.ok(calls.includes(`update-desktop-database ${join(data, 'applications')}`));
  assert.ok(calls.includes('kbuildsycoca6 --noincremental'));
  for (let group = 0; group < 6; group++) assert.ok(calls.includes(`dbus-send --session --type=signal /KIconLoader org.kde.KIconLoader.iconChanged int32:${group}`));

  const browser = join(repo, 'build/obj-brandbrowser/dist/bin/brand-browser');
  mkdirSync(join(repo, 'build/obj-brandbrowser/dist/bin'), { recursive: true });
  writeFileSync(browser, '#!/bin/bash\nexit 0\n', { mode: 0o755 });
  writeFileSync(join(icons, '48x48/apps/brand-browser.png'), 'outdated');
  run();
  assert.deepEqual(readFileSync(join(icons, '48x48/apps/brand-browser.png')), readFileSync(join(overlay, 'default48.png')));
});

test('launcher marks the Gecko cache for purging on each fresh extraction', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'brandbrowser-extraction-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const bin = join(root, 'bin');
  const payload = join(root, 'payload');
  const dist = join(repo, 'dist');
  for (const dir of [bin, dist, join(payload, 'brand-browser', 'browser')]) {
    mkdirSync(dir, { recursive: true });
  }
  copyFileSync(join(repository, 'brandbrowser.sh'), join(repo, 'brandbrowser.sh'));
  linkCommands(bin, ['bash', 'dirname', 'mkdir', 'mktemp', 'mv', 'rm', 'touch', 'uname', 'tar', 'xz', 'sha256sum', 'awk', 'cat']);

  const env = { HOME: '', PATH: bin };
  const arch = execFileSync(join(bin, 'uname'), ['-m'], { env, encoding: 'utf8' }).trim();
  const tarball = join(dist, `brand-browser-1.0-linux-${arch}.tar.xz`);
  const marker = join(dist, 'app', 'brand-browser', 'browser', '.purgecaches');
  const pack = version => {
    writeFileSync(join(payload, 'brand-browser', 'brand-browser'), `#!/bin/bash\nprintf '%s\\n' '${version}'\n`, { mode: 0o755 });
    execFileSync(join(bin, 'tar'), ['-cJf', tarball, '-C', payload, 'brand-browser'], { env });
  };
  const launch = () => execFileSync(join(bin, 'bash'), [join(repo, 'brandbrowser.sh')], { env, encoding: 'utf8' }).trim();

  pack('first');
  assert.equal(launch(), 'first');
  assert.ok(existsSync(marker));

  rmSync(marker);
  assert.equal(launch(), 'first');
  assert.equal(existsSync(marker), false);

  pack('updated');
  assert.equal(launch(), 'updated');
  assert.ok(existsSync(marker));
});
