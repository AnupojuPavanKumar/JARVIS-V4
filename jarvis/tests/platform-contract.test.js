'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  CAPABILITY_NAMES,
  assertPlatformAdapter,
  validatePlatformAdapter,
} = require('../platform/contract');
const { createWin32Platform } = require('../platform/adapters/win32');
const {
  createFakeApp,
  createFakeNotificationClass,
  createFakeSafeStorage,
  createFakeShell,
  createFakeSpawn,
} = require('./helpers/platform-fixtures');

function createAdapter({
  appFixture = createFakeApp(),
  processHandle = { platform: 'win32', execPath: path.join('C:', 'JARVIS.exe'), env: {} },
  osHandle = { homedir: () => path.join('C:', 'Users', 'Test'), platform: () => 'win32' },
  safeStorage = createFakeSafeStorage(),
  shell = createFakeShell(),
  Notification = createFakeNotificationClass(),
  spawn = createFakeSpawn(() => {}),
} = {}) {
  return createWin32Platform({
    app: appFixture.app,
    process: processHandle,
    os: osHandle,
    safeStorage,
    shell,
    Notification,
    spawn,
  });
}

test('platform contract: the win32 adapter implements every member', () => {
  const adapter = createAdapter();
  assert.deepEqual(validatePlatformAdapter(adapter), []);
  assert.doesNotThrow(() => assertPlatformAdapter(adapter));
  assert.equal(adapter.id, 'win32');
  assert.equal(adapter.supported, true);
  assert.equal(adapter.reason, '');
});

test('platform contract: an incomplete adapter is rejected with useful errors', () => {
  const errors = validatePlatformAdapter({});
  assert.ok(errors.length > 0);
  assert.throws(() => assertPlatformAdapter({}), /Invalid platform adapter/);
});

test('platform contract: every capability is a boolean and secure storage is live', () => {
  const adapter = createAdapter();
  for (const name of CAPABILITY_NAMES) {
    assert.equal(typeof adapter.capabilities[name], 'boolean', name);
  }
  assert.equal(adapter.capabilities.tray, true);
  assert.equal(adapter.capabilities.secureStorage, true);
});

test('platform contract: paths resolve through app.getPath with an adapter cache', () => {
  const appFixture = createFakeApp();
  const home = path.join('C:', 'Users', 'Test');
  const adapter = createAdapter({
    appFixture,
    osHandle: { homedir: () => home, platform: () => 'win32' },
  });

  assert.equal(adapter.paths.userData, appFixture.app.getPath('userData'));
  assert.equal(adapter.paths.temp, appFixture.app.getPath('temp'));
  assert.equal(adapter.paths.logs, path.join(appFixture.app.getPath('userData'), 'logs'));
  assert.equal(adapter.paths.cache, path.join(appFixture.app.getPath('userData'), 'cache'));
  assert.equal(adapter.paths.home, home);
  assert.equal(adapter.paths.downloads, appFixture.app.getPath('downloads'));
  assert.equal(adapter.paths.documents, appFixture.app.getPath('documents'));
});

test('platform contract: secrets fail closed when safeStorage is missing', () => {
  const adapter = createAdapter({ safeStorage: null });
  assert.equal(adapter.secrets.available(), false);
  assert.equal(adapter.secrets.backend(), 'unavailable');
  assert.throws(() => adapter.secrets.encrypt('value'), /unavailable/);
  assert.throws(() => adapter.secrets.decrypt(Buffer.from('value')), /unavailable/);
});

test('platform contract: the secureStorage capability is platform-level, not a runtime probe', () => {
  const adapter = createAdapter({ safeStorage: null });
  assert.equal(adapter.capabilities.secureStorage, true);
  assert.equal(adapter.secrets.available(), false);
});

test('platform contract: secrets reject the basic_text backend', () => {
  const adapter = createAdapter({
    safeStorage: createFakeSafeStorage({ backend: 'basic_text' }),
  });
  assert.equal(adapter.secrets.available(), false);
  assert.equal(adapter.secrets.backend(), 'basic_text');
  assert.throws(() => adapter.secrets.encrypt('value'), /unavailable/);
});

test('platform contract: secrets round-trip through an OS-backed backend', () => {
  const adapter = createAdapter();
  const encrypted = adapter.secrets.encrypt('token-value');
  assert.ok(Buffer.isBuffer(encrypted));
  assert.equal(adapter.secrets.decrypt(encrypted), 'token-value');
  assert.equal(adapter.secrets.backend(), 'dpapi');
});

test('platform contract: tasklist output is parsed without a shell', async () => {
  const spawn = createFakeSpawn(({ child }) => {
    child.stdout.emit('data', Buffer.from(
      '"chrome.exe","1234","Console","1","100,000 K"\r\n'
      + '"notepad.exe","5678","Console","1","20,000 K"\r\n'
    ));
    child.emit('close', 0);
  });
  const adapter = createAdapter({ spawn });

  const processes = await adapter.processes.list();
  assert.deepEqual(processes, [
    { pid: 1234, name: 'chrome.exe' },
    { pid: 5678, name: 'notepad.exe' },
  ]);
  assert.equal(spawn.calls[0].file, 'tasklist');
  assert.deepEqual(spawn.calls[0].args, ['/FO', 'CSV', '/NH']);
  assert.equal(spawn.calls[0].options.shell, false);
});

test('platform contract: killTree uses taskkill with tree and force flags', async () => {
  const spawn = createFakeSpawn(({ child }) => child.emit('close', 0));
  const adapter = createAdapter({ spawn });

  await adapter.processes.killTree(4321);
  assert.equal(spawn.calls[0].file, 'taskkill');
  assert.deepEqual(spawn.calls[0].args, ['/PID', '4321', '/T', '/F']);
  assert.equal(spawn.calls[0].options.shell, false);
});

test('platform contract: killTree treats exit 128 as already gone and rejects bad pids', async () => {
  const spawn = createFakeSpawn(({ child }) => child.emit('close', 128));
  const adapter = createAdapter({ spawn });

  await assert.doesNotReject(adapter.processes.killTree(7));
  await assert.rejects(adapter.processes.killTree(0), /positive integer/);
});

test('platform contract: protected process checks normalize .exe and default to deny', () => {
  const adapter = createAdapter();
  assert.equal(adapter.processes.isProtected('LSASS.exe'), true);
  assert.equal(adapter.processes.isProtected('explorer'), true);
  assert.equal(adapter.processes.isProtected('jarvis.exe'), true);
  assert.equal(adapter.processes.isProtected('C:\\Windows\\System32\\lsass.exe'), true);
  assert.equal(adapter.processes.isProtected('notepad.exe'), false);
  assert.equal(adapter.processes.isProtected(''), true);
});

test('platform contract: shell.run captures bounded output with shell disabled', async () => {
  const spawn = createFakeSpawn(({ child }) => {
    child.stdout.emit('data', Buffer.from('out'));
    child.stderr.emit('data', Buffer.from('err'));
    child.emit('close', 0);
  });
  const adapter = createAdapter({ spawn });

  const result = await adapter.shell.run('node', ['-e', 'process.stdout.write("out")']);
  assert.equal(result.ok, true);
  assert.equal(result.stdout, 'out');
  assert.equal(result.stderr, 'err');
  assert.equal(result.exitCode, 0);
  assert.equal(spawn.calls[0].options.shell, false);
  assert.equal(spawn.calls[0].options.windowsHide, true);
});

test('platform contract: shell.run times out and kills the child', async () => {
  const spawn = createFakeSpawn(() => {});
  const adapter = createAdapter({ spawn });

  const result = await adapter.shell.run('node', [], { timeoutMs: 10 });
  assert.equal(result.ok, false);
  assert.equal(result.timedOut, true);
  assert.match(result.error, /timed out/);
  assert.equal(spawn.calls[1].file, 'taskkill');
  assert.deepEqual(spawn.calls[1].args, ['/PID', '4242', '/T', '/F']);
});

test('platform contract: shell.run terminates on excess output', async () => {
  const spawn = createFakeSpawn(({ child }) => {
    child.stdout.emit('data', Buffer.from('1234567890'));
  });
  const adapter = createAdapter({ spawn });

  const result = await adapter.shell.run('node', [], { maxOutputBytes: 5 });
  assert.equal(result.ok, false);
  assert.equal(result.outputLimitExceeded, true);
  assert.equal(result.stdout, '12345');
});

test('platform contract: shell.run rejects invalid arguments', async () => {
  const adapter = createAdapter();
  await assert.rejects(adapter.shell.run('', []), /executable/);
  await assert.rejects(adapter.shell.run('node', [1]), /string arguments/);
  await assert.rejects(adapter.shell.run('node', [], 'nope'), /options/);
  await assert.rejects(adapter.shell.run('node', [], { timeoutMs: 0 }), /positive integer/);
});

test('platform contract: auto-start writes and reads the login item', async () => {
  const appFixture = createFakeApp({
    packaged: false,
    appPath: path.join('C:', 'Jarvis', 'app'),
  });
  const adapter = createAdapter({
    appFixture,
    processHandle: {
      platform: 'win32',
      execPath: path.join('C:', 'JARVIS.exe'),
      env: {},
    },
  });

  assert.deepEqual(await adapter.autostart.set(true), { ok: true });
  assert.deepEqual(appFixture.app.calls.loginSettings[0], {
    openAtLogin: true,
    enabled: true,
    path: path.join('C:', 'JARVIS.exe'),
    args: [path.join('C:', 'Jarvis', 'app'), '--jarvis-autostart'],
  });
  assert.deepEqual(await adapter.autostart.get(), { enabled: true });
});

test('platform contract: packaged auto-start omits the app path', async () => {
  const appFixture = createFakeApp({ packaged: true });
  const adapter = createAdapter({ appFixture });

  await adapter.autostart.set(true);
  assert.deepEqual(appFixture.app.calls.loginSettings[0].args, ['--jarvis-autostart']);
});

test('platform contract: auto-start rejects a non-boolean value', async () => {
  const adapter = createAdapter();
  assert.deepEqual(await adapter.autostart.set('yes'), {
    ok: false,
    reason: 'enabled must be a boolean',
  });
});

test('platform contract: bundled binaries resolve only when the file exists', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-platform-binaries-'));
  try {
    const appFixture = createFakeApp({ appPath: directory });
    const piper = path.join(directory, 'bin', 'piper', 'piper', 'piper.exe');
    fs.mkdirSync(path.dirname(piper), { recursive: true });
    fs.writeFileSync(piper, '');

    const adapter = createAdapter({ appFixture });
    assert.equal(adapter.binaries.resolve('piper'), piper);
    assert.equal(adapter.binaries.resolve('whisper'), null);
    assert.equal(adapter.binaries.resolve('unknown'), null);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('platform contract: ollama resolves from PATH when present', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-platform-ollama-'));
  try {
    const appFixture = createFakeApp({ appPath: directory });
    const ollama = path.join(directory, 'ollama.exe');
    fs.writeFileSync(ollama, '');

    const adapter = createAdapter({
      appFixture,
      processHandle: {
        platform: 'win32',
        execPath: path.join('C:', 'JARVIS.exe'),
        env: { PATH: directory },
      },
    });
    assert.equal(adapter.binaries.resolve('ollama'), ollama);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('platform contract: binaries.verify checks presence, size, and hash', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-platform-verify-'));
  try {
    const appFixture = createFakeApp({ appPath: directory });
    const file = path.join(directory, 'bin', 'asset.bin');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'abc');

    const manifest = {
      root: 'bin',
      files: [{
        relativePath: 'bin/asset.bin',
        bytes: 3,
        sha256: crypto.createHash('sha256').update('abc').digest('hex'),
      }],
    };
    const adapter = createAdapter({ appFixture });

    assert.deepEqual(await adapter.binaries.verify(manifest), { ok: true });

    fs.writeFileSync(file, 'abd');
    const invalid = await adapter.binaries.verify(manifest);
    assert.equal(invalid.ok, false);
    assert.deepEqual(invalid.invalid, ['bin/asset.bin']);

    fs.rmSync(file);
    const missing = await adapter.binaries.verify(manifest);
    assert.equal(missing.ok, false);
    assert.deepEqual(missing.missing, ['bin/asset.bin']);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('platform contract: binaries.verify rejects paths that escape the app root', async () => {
  const adapter = createAdapter();
  const result = await adapter.binaries.verify({
    files: [
      { relativePath: '../secret.bin' },
      { relativePath: 'C:\\Windows\\System32\\config\\SAM' },
    ],
  });
  assert.equal(result.ok, false);
  assert.deepEqual(result.invalid, [
    '../secret.bin',
    'C:\\Windows\\System32\\config\\SAM',
  ]);
});

test('platform contract: desktop calls the injected Electron surfaces', async () => {
  const appFixture = createFakeApp();
  const shell = createFakeShell();
  const Notification = createFakeNotificationClass();
  const adapter = createAdapter({ appFixture, shell, Notification });

  adapter.desktop.setAppId('JARVIS');
  assert.deepEqual(appFixture.app.calls.appIds, ['JARVIS']);

  await adapter.desktop.openPath('C:\\report.txt');
  adapter.desktop.reveal('C:\\report.txt');
  adapter.desktop.notify('Title', 'Body');

  assert.deepEqual(shell.calls.opened, ['C:\\report.txt']);
  assert.deepEqual(shell.calls.revealed, ['C:\\report.txt']);
  assert.equal(Notification.shown.length, 1);
  assert.equal(Notification.shown[0].title, 'Title');
  assert.equal(Notification.shown[0].body, 'Body');
});

test('platform contract: desktop openPath surfaces an Electron error string', async () => {
  const shell = createFakeShell({ openPathError: 'no such file' });
  const adapter = createAdapter({ shell });
  await assert.rejects(adapter.desktop.openPath('C:\\missing.txt'), /no such file/);
});

test('platform contract: unsupported notifications are a no-op', () => {
  const Notification = createFakeNotificationClass({ supported: false });
  const adapter = createAdapter({ Notification });
  assert.doesNotThrow(() => adapter.desktop.notify('Title', 'Body'));
  assert.equal(Notification.shown.length, 0);
});

test('platform contract: a notification probe failure never breaks the caller', () => {
  class ThrowingNotification {
    static isSupported() {
      throw new Error('probe failed');
    }
  }
  const adapter = createAdapter({ Notification: ThrowingNotification });
  assert.doesNotThrow(() => adapter.desktop.notify('Title', 'Body'));
});

test('platform contract: per-OS binary resolver matrix maps bundled executables by platform-arch', () => {
  const { createPathResolver } = require('../platform/binaries');
  const winFiles = new Set(['C:\\app\\bin\\piper\\piper\\piper.exe', 'C:\\app\\bin\\whisper\\whisper-cli.exe']);
  const winResolver = createPathResolver({
    platformId: 'win32',
    arch: 'x64',
    app: { getAppPath: () => 'C:\\app' },
    fsImpl: { statSync: p => ({ isFile: () => winFiles.has(p) }), promises: fs.promises },
  });
  assert.match(winResolver.resolve('piper'), /piper\.exe$/);
  assert.match(winResolver.resolve('whisper'), /whisper-cli\.exe$/);

  const macFiles = new Set(['/app/bin/piper/piper/piper', '/app/bin/whisper/whisper-cli']);
  const macResolver = createPathResolver({
    platformId: 'darwin',
    arch: 'arm64',
    app: { getAppPath: () => '/app' },
    pathImpl: path.posix,
    fsImpl: { statSync: p => ({ isFile: () => macFiles.has(p) }), promises: fs.promises },
  });
  assert.match(macResolver.resolve('piper'), /\/piper$/);
  assert.match(macResolver.resolve('whisper'), /\/whisper-cli$/);

  const mixedCasePath = '/opt/bin/MyTool';
  const caseResolver = createPathResolver({
    platformId: 'linux',
    arch: 'x64',
    env: { PATH: '/opt/bin' },
    pathImpl: path.posix,
    fsImpl: {
      statSync: p => {
        if (p === mixedCasePath) return { isFile: () => true };
        throw new Error('ENOENT');
      },
      accessSync: () => {},
    },
  });
  assert.equal(caseResolver.resolve('MyTool'), mixedCasePath);
});

test('platform contract: binaries.verify rejects entries missing bytes or sha256', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-platform-unhashed-'));
  try {
    const file = path.join(dir, 'bin', 'app.bin');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'abc');
    const adapter = createAdapter({ appFixture: createFakeApp({ appPath: dir }) });
    const missingHash = await adapter.binaries.verify({ files: [{ relativePath: 'bin/app.bin' }] });
    assert.equal(missingHash.ok, false);
    assert.deepEqual(missingHash.invalid, ['bin/app.bin']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
