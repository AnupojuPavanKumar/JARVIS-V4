'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { createPlatform, detectPlatformId } = require('../platform');
const { CAPABILITY_NAMES } = require('../platform/contract');
const {
  createFakeApp,
  createFakeNotificationClass,
  createFakeSafeStorage,
  createFakeShell,
} = require('./helpers/platform-fixtures');

function win32Options(overrides = {}) {
  const appFixture = overrides.appFixture || createFakeApp();
  return {
    app: appFixture.app,
    process: {
      platform: 'win32',
      execPath: path.join('C:', 'JARVIS.exe'),
      env: {},
    },
    os: { homedir: () => path.join('C:', 'Users', 'Test'), platform: () => 'win32' },
    safeStorage: createFakeSafeStorage(),
    shell: createFakeShell(),
    Notification: createFakeNotificationClass(),
    ...overrides,
  };
}

test('platform factory: win32 selects the win32 adapter', () => {
  const platform = createPlatform(win32Options());
  assert.equal(platform.id, 'win32');
  assert.equal(platform.supported, true);
  assert.equal(platform.capabilities.tray, true);
  assert.equal(platform.shell.kind, 'powershell');
});

test('platform factory: darwin fails closed until its adapter lands', async () => {
  const platform = createPlatform({
    process: { platform: 'darwin' },
    os: { platform: () => 'darwin' },
  });

  assert.equal(platform.id, 'darwin');
  assert.equal(platform.supported, false);
  assert.match(platform.reason, /darwin/);
  for (const name of CAPABILITY_NAMES) {
    assert.equal(platform.capabilities[name], false, name);
  }
  assert.deepEqual(await platform.autostart.get(), {
    enabled: false,
    reason: platform.reason,
  });
  assert.deepEqual(await platform.autostart.set(true), {
    ok: false,
    reason: platform.reason,
  });
  assert.equal(platform.secrets.available(), false);
  assert.throws(() => platform.secrets.encrypt('value'), /darwin/);
  assert.equal(platform.processes.isProtected('anything'), true);
  assert.equal(platform.binaries.resolve('piper'), null);
  await assert.rejects(platform.shell.run('sh', []), /darwin/);
  await assert.rejects(platform.desktop.openPath('/tmp/file'), /darwin/);
  assert.doesNotThrow(() => platform.desktop.setAppId('JARVIS'));
});

test('platform factory: linux fails closed until its adapter lands', () => {
  const platform = createPlatform({
    process: { platform: 'linux' },
    os: { platform: () => 'linux' },
  });

  assert.equal(platform.id, 'linux');
  assert.equal(platform.supported, false);
  assert.match(platform.reason, /linux/);
  assert.equal(platform.capabilities.shell, false);
});

test('platform factory: an unsupported platform still exposes safe path values', () => {
  const appFixture = createFakeApp();
  const home = path.join('C:', 'Users', 'Test');
  const platform = createPlatform({
    app: appFixture.app,
    process: { platform: 'darwin' },
    os: { platform: () => 'darwin', homedir: () => home },
  });

  assert.equal(platform.paths.userData, appFixture.app.getPath('userData'));
  assert.equal(platform.paths.cache, path.join(appFixture.app.getPath('userData'), 'cache'));
  assert.equal(platform.paths.logs, path.join(appFixture.app.getPath('userData'), 'logs'));
  assert.equal(platform.paths.temp, appFixture.app.getPath('temp'));
  assert.equal(platform.paths.home, home);
  assert.equal(platform.paths.downloads, appFixture.app.getPath('downloads'));
  assert.equal(platform.paths.documents, appFixture.app.getPath('documents'));
});

test('platform factory: POSIX path values pass through unchanged', () => {
  for (const id of ['darwin', 'linux']) {
    const appFixture = createFakeApp({
      userData: '/Users/Test/Library/Application Support/jarvis-ai-os',
      temp: '/tmp',
      downloads: '/Users/Test/Downloads',
      documents: '/Users/Test/Documents',
    });
    const platform = createPlatform({
      app: appFixture.app,
      process: { platform: id },
      os: { platform: () => id, homedir: () => '/Users/Test' },
    });

    assert.equal(platform.paths.userData, '/Users/Test/Library/Application Support/jarvis-ai-os');
    assert.equal(platform.paths.temp, '/tmp');
    assert.equal(platform.paths.home, '/Users/Test');
    assert.equal(platform.paths.downloads, '/Users/Test/Downloads');
    assert.equal(platform.paths.documents, '/Users/Test/Documents');
    assert.equal(
      platform.paths.cache,
      path.join('/Users/Test/Library/Application Support/jarvis-ai-os', 'cache')
    );
    assert.equal(
      platform.paths.logs,
      path.join('/Users/Test/Library/Application Support/jarvis-ai-os', 'logs')
    );
  }
});

test('platform factory: an unknown OS is labeled unknown and fails closed', () => {
  const platform = createPlatform({
    process: { platform: 'aix' },
    os: { platform: () => 'aix' },
  });

  assert.equal(platform.id, 'unknown');
  assert.equal(platform.supported, false);
  assert.match(platform.reason, /aix/);
  assert.equal(platform.capabilities.processControl, false);
});

test('platform factory: win32 without an app handle is a programming error', () => {
  assert.throws(
    () => createPlatform({
      process: { platform: 'win32' },
      os: { platform: () => 'win32' },
    }),
    /app handle/
  );
});

test('platform factory: process.platform wins over the os fallback', () => {
  assert.equal(
    detectPlatformId({ platform: 'win32' }, { platform: () => 'linux' }),
    'win32'
  );
  assert.equal(
    detectPlatformId({}, { platform: () => 'linux' }),
    'linux'
  );
  assert.equal(detectPlatformId({}, {}), 'unknown');
});
