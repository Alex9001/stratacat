import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, copyFileSync, cpSync, writeFileSync, readFileSync, existsSync, readdirSync, rmSync, symlinkSync } from 'node:fs';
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

function seedBranding(dest) {
  const real = join(repository, 'overlay/browser/branding/stratacat');
  const legacy = join(repository, 'overlay/browser/branding/brandbrowser');
  if (existsSync(real)) {
    cpSync(real, dest, { recursive: true });
    return;
  }
  if (existsSync(legacy)) {
    cpSync(legacy, dest, { recursive: true });
    return;
  }
  mkdirSync(join(dest, 'content'), { recursive: true });
  for (const size of sizes) {
    writeFileSync(join(dest, `default${size}.png`), `png-${size}`);
  }
  writeFileSync(join(dest, 'content/about-logo.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
}

test('installs and refreshes desktop integration in an isolated environment', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'stratacat-desktop-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const home = join(root, 'home');
  const data = join(root, 'data');
  const cache = join(root, 'cache');
  const bin = join(root, 'bin');
  const log = join(root, 'calls');
  for (const dir of [repo, home, data, cache, bin, join(repo, 'packaging'), join(repo, 'overlay/browser/branding')]) mkdirSync(dir, { recursive: true });
  copyFileSync(join(repository, 'stratacat.sh'), join(repo, 'stratacat.sh'));
  copyFileSync(join(repository, 'packaging/stratacat.desktop'), join(repo, 'packaging/stratacat.desktop'));
  const overlay = join(repo, 'overlay/browser/branding/stratacat');
  seedBranding(overlay);
  linkCommands(bin, ['bash', 'dirname', 'mkdir', 'install', 'mktemp', 'chmod', 'mv', 'rm', 'touch', 'cmp', 'uname']);
  for (const command of ['gtk-update-icon-cache', 'update-desktop-database', 'kbuildsycoca6', 'dbus-send']) {
    writeFileSync(join(bin, command), `#!/bin/bash\nprintf '%s\\n' '${command} '"$*" >> "$TEST_LOG"\n`, { mode: 0o755 });
  }
  const env = { HOME: home, XDG_DATA_HOME: data, XDG_CACHE_HOME: cache, XDG_CONFIG_HOME: join(root, 'config'), PATH: bin, TEST_LOG: log, DBUS_SESSION_BUS_ADDRESS: 'test:address' };
  const run = (...args) => {
    const result = spawnSync(join(bin, 'bash'), [join(repo, 'stratacat.sh'), ...args], { env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  };
  const staleCache = join(cache, 'icon-cache.kcache');
  writeFileSync(staleCache, 'stale');
  mkdirSync(join(data, 'applications'), { recursive: true });
  writeFileSync(join(data, 'applications/brand-browser.desktop'), 'obsolete\n');
  run('--install-desktop');
  const icons = join(data, 'icons/hicolor');
  for (const size of sizes) {
    assert.deepEqual(readFileSync(join(icons, `${size}x${size}/apps/stratacat.png`)), readFileSync(join(overlay, `default${size}.png`)));
  }
  assert.deepEqual(readFileSync(join(icons, 'scalable/apps/stratacat.svg')), readFileSync(join(overlay, 'content/about-logo.svg')));
  const template = readFileSync(join(repo, 'packaging/stratacat.desktop'), 'utf8');
  const expected = template.replace(/^Exec=stratacat/gm, `Exec="${join(repo, 'stratacat.sh')}"`);
  assert.equal(readFileSync(join(data, 'applications/stratacat.desktop'), 'utf8'), expected);
  assert.equal(existsSync(join(data, 'applications/brand-browser.desktop')), false);
  assert.equal(existsSync(staleCache), false);
  const calls = readFileSync(log, 'utf8').trim().split('\n');
  assert.ok(calls.includes(`gtk-update-icon-cache -f -t -q ${icons}`));
  assert.ok(calls.includes(`update-desktop-database ${join(data, 'applications')}`));
  assert.ok(calls.includes('kbuildsycoca6 --noincremental'));
  for (let group = 0; group < 6; group++) assert.ok(calls.includes(`dbus-send --session --type=signal /KIconLoader org.kde.KIconLoader.iconChanged int32:${group}`));

  const browser = join(repo, 'build/obj-stratacat/dist/bin/stratacat');
  mkdirSync(join(repo, 'build/obj-stratacat/dist/bin'), { recursive: true });
  writeFileSync(browser, '#!/bin/bash\nexit 0\n', { mode: 0o755 });
  writeFileSync(join(icons, '48x48/apps/stratacat.png'), 'outdated');
  run();
  assert.deepEqual(readFileSync(join(icons, '48x48/apps/stratacat.png')), readFileSync(join(overlay, 'default48.png')));
});

test('launcher marks the Gecko cache for purging on each fresh extraction', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'stratacat-extraction-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const bin = join(root, 'bin');
  const payload = join(root, 'payload');
  const dist = join(repo, 'dist');
  for (const dir of [bin, dist, join(payload, 'stratacat', 'browser')]) {
    mkdirSync(dir, { recursive: true });
  }
  copyFileSync(join(repository, 'stratacat.sh'), join(repo, 'stratacat.sh'));
  linkCommands(bin, ['bash', 'dirname', 'mkdir', 'mktemp', 'mv', 'rm', 'touch', 'uname', 'tar', 'xz', 'sha256sum', 'awk', 'cat']);

  const env = { HOME: '', PATH: bin };
  const arch = execFileSync(join(bin, 'uname'), ['-m'], { env, encoding: 'utf8' }).trim();
  const tarball = join(dist, `stratacat-1.0-linux-${arch}.tar.xz`);
  const marker = join(dist, 'app', 'stratacat', 'browser', '.purgecaches');
  const pack = version => {
    writeFileSync(join(payload, 'stratacat', 'stratacat'), `#!/bin/bash\nprintf '%s\\n' '${version}'\n`, { mode: 0o755 });
    execFileSync(join(bin, 'tar'), ['-cJf', tarball, '-C', payload, 'stratacat'], { env });
  };
  const launch = () => execFileSync(join(bin, 'bash'), [join(repo, 'stratacat.sh')], { env, encoding: 'utf8' }).trim();

  const wrapper = readFileSync(join(repository, 'brandbrowser.sh'), 'utf8');
  assert.match(wrapper, /exec "\$\(cd -- "\$\(dirname -- "\$\{BASH_SOURCE\[0\]\}"\)" && pwd\)\/stratacat\.sh" "\$@"/);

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

test('stratacat.sh auto-migrates a legacy brandbrowser profile once', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'stratacat-migrate-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const home = join(root, 'home');
  const config = join(root, 'xdg-config');
  const bin = join(root, 'bin');
  const legacy = join(config, 'mozilla/brandbrowser/profile');
  mkdirSync(home, { recursive: true });
  mkdirSync(legacy, { recursive: true });
  mkdirSync(join(repo, 'build/obj-stratacat/dist/bin'), { recursive: true });
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(legacy, 'compatibility.ini'), 'stale-compat');
  mkdirSync(join(legacy, 'startupCache'));
  writeFileSync(join(legacy, 'startupCache/cache.txt'), 'stale-cache');
  writeFileSync(join(legacy, 'prefs.js'), 'user_pref("ok", true);\n');
  copyFileSync(join(repository, 'stratacat.sh'), join(repo, 'stratacat.sh'));
  const browser = join(repo, 'build/obj-stratacat/dist/bin/stratacat');
  writeFileSync(browser, "#!/bin/bash\nprintf '%s\\n' migrated\n", { mode: 0o755 });
  linkCommands(bin, ['bash', 'dirname', 'mkdir', 'install', 'mktemp', 'chmod', 'mv', 'rm', 'touch', 'cmp', 'uname', 'cp', 'find']);

  const env = { HOME: home, XDG_CONFIG_HOME: config, XDG_DATA_HOME: join(root, 'data'), PATH: bin };
  const launch = (...args) => execFileSync(join(bin, 'bash'), [join(repo, 'stratacat.sh'), ...args], { env, encoding: 'utf8' }).trim();
  const migrated = join(config, 'mozilla/stratacat/profile');

  assert.equal(launch(), 'migrated');
  assert.equal(readFileSync(join(migrated, 'prefs.js'), 'utf8'), 'user_pref("ok", true);\n');
  assert.equal(existsSync(join(migrated, 'compatibility.ini')), false);
  assert.equal(existsSync(join(migrated, 'startupCache')), false);
  assert.equal(readFileSync(join(legacy, 'compatibility.ini'), 'utf8'), 'stale-compat');
  assert.equal(existsSync(join(legacy, 'startupCache/cache.txt')), true);
  assert.equal(readdirSync(join(config, 'mozilla')).some(name => name.startsWith('stratacat.migrating.')), false);

  writeFileSync(join(migrated, 'prefs.js'), 'user_pref("kept", true);\n');
  assert.equal(launch(), 'migrated');
  assert.equal(readFileSync(join(migrated, 'prefs.js'), 'utf8'), 'user_pref("kept", true);\n');

  const mozLegacy = join(home, '.mozilla/brandbrowser');
  mkdirSync(mozLegacy, { recursive: true });
  writeFileSync(join(mozLegacy, 'prefs.js'), 'legacy-home');
  writeFileSync(join(mozLegacy, 'compatibility.ini'), 'home-stale');
  const isolated = join(root, 'isolated-profile');
  assert.equal(launch('--profile', isolated), 'migrated');
  assert.equal(launch('--profile=' + isolated), 'migrated');
  assert.equal(launch('-profile', isolated), 'migrated');
  assert.equal(existsSync(join(home, '.mozilla/stratacat')), false);
  assert.equal(launch(), 'migrated');
  assert.equal(readFileSync(join(home, '.mozilla/stratacat/prefs.js'), 'utf8'), 'legacy-home');
  assert.equal(existsSync(join(home, '.mozilla/stratacat/compatibility.ini')), false);
  assert.equal(readFileSync(join(mozLegacy, 'prefs.js'), 'utf8'), 'legacy-home');
});

test('stratacat.sh rebinds dedicated installs.ini and profiles.ini to the migrated default profile', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'stratacat-rebind-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const home = join(root, 'home');
  const config = join(root, 'xdg-config');
  const bin = join(root, 'bin');
  const legacyRoot = join(config, 'mozilla/brandbrowser');
  const prof0 = join(legacyRoot, 'aaaa.default');
  const prof1 = join(legacyRoot, 'bbbb.default-esr');
  for (const dir of [home, prof0, prof1, join(repo, 'build/obj-stratacat/dist/bin'), bin]) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(join(legacyRoot, 'installs.ini'), '[OLDHASH1234]\nDefault=bbbb.default-esr\nLocked=1\n');
  writeFileSync(
    join(legacyRoot, 'profiles.ini'),
    '[InstallOLDHASH1234]\nDefault=bbbb.default-esr\nLocked=1\n\n[Profile0]\nName=default\nIsRelative=1\nPath=aaaa.default\nDefault=1\n\n[Profile1]\nName=default-esr\nIsRelative=1\nPath=bbbb.default-esr\n\n[General]\nStartWithLastProfile=1\nVersion=2\n',
  );
  writeFileSync(join(prof1, 'compatibility.ini'), '[Compatibility]\nLastVersion=153.8.0\nLastPlatformDir=/old/brand-browser\n');
  writeFileSync(join(prof1, 'prefs.js'), 'user_pref("keep", true);\n');
  copyFileSync(join(repository, 'stratacat.sh'), join(repo, 'stratacat.sh'));
  const browser = join(repo, 'build/obj-stratacat/dist/bin/stratacat');
  writeFileSync(browser, "#!/bin/bash\nprintf '%s\\n' rebound\n", { mode: 0o755 });
  linkCommands(bin, ['bash', 'dirname', 'mkdir', 'install', 'mktemp', 'chmod', 'mv', 'rm', 'touch', 'cmp', 'uname', 'cp', 'find']);

  const env = { HOME: home, XDG_CONFIG_HOME: config, XDG_DATA_HOME: join(root, 'data'), PATH: bin };
  const out = execFileSync(join(bin, 'bash'), [join(repo, 'stratacat.sh')], { env, encoding: 'utf8' }).trim();
  assert.equal(out, 'rebound');

  const destRoot = join(config, 'mozilla/stratacat');
  assert.equal(existsSync(join(destRoot, 'installs.ini')), false, 'stale installs.ini is dropped');
  assert.equal(existsSync(join(legacyRoot, 'installs.ini')), true, 'original backup stays untouched');
  const reboundIni = readFileSync(join(destRoot, 'profiles.ini'), 'utf8');
  assert.doesNotMatch(reboundIni, /\[InstallOLDHASH1234\]/);
  assert.match(reboundIni, /\[Profile1\][\s\S]*Path=bbbb\.default-esr[\s\S]*Default=1/);
  assert.doesNotMatch(reboundIni, /\[Profile0\][\s\S]*Default=1[\s\S]*\[Profile1\]/);
  const compat = readFileSync(join(destRoot, 'bbbb.default-esr/compatibility.ini'), 'utf8');
  assert.equal(compat, '[Compatibility]\nLastVersion=0\n');
  assert.equal(readFileSync(join(destRoot, 'bbbb.default-esr/prefs.js'), 'utf8'), 'user_pref("keep", true);\n');
});
