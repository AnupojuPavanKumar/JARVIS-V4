'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const { startOllama } = require('../backend/controllers/AIController');
const { createPathResolver } = require('../platform/binaries');
const { createHostRuntime } = require('../platform/host');
const { createFakeSpawn } = require('./helpers/platform-fixtures');

function fakeFs(files) {
  return {
    statSync(file) {
      if (!files.has(file)) {
        const error = new Error(`ENOENT: ${file}`);
        error.code = 'ENOENT';
        throw error;
      }
      return files.get(file);
    },
    accessSync() {},
    constants: fs.constants,
  };
}

function fakePlatform({ resolve = () => null, launch = null } = {}) {
  const launches = [];
  const platform = {
    binaries: {
      resolve(name) {
        return resolve(name);
      },
    },
    shell: {
      launch(file, args, options) {
        launches.push({ file, args, options });
        if (launch) return launch(file, args, options);
        const child = new EventEmitter();
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.pid = 1234;
        return child;
      },
    },
    processes: {
      terminateChild() {},
    },
  };
  return { platform, launches };
}

function recorder() {
  const entries = [];
  const record = level => text => entries.push({ level, text: String(text) });
  return {
    entries,
    logger: { log: record('log'), error: record('error'), warn: record('warn') },
  };
}

test('E0-03 Ollama starts with `ollama serve`, never a PowerShell script', () => {
  const { platform, launches } = fakePlatform({
    resolve: name => (name === 'ollama' ? 'C:\\Program Files\\Ollama\\ollama.exe' : null),
  });
  const app = { onceCalls: [], once(event, handler) { this.onceCalls.push({ event, handler }); } };
  const { logger } = recorder();

  const result = startOllama({ platform, app, env: {}, logger });

  assert.equal(result.started, true);
  assert.equal(result.executable, 'C:\\Program Files\\Ollama\\ollama.exe');
  assert.equal(launches.length, 1);
  assert.deepEqual(launches[0].args, ['serve']);
  assert.equal(launches[0].file, 'C:\\Program Files\\Ollama\\ollama.exe');
  assert.equal(app.onceCalls[0].event, 'before-quit');
  assert.deepEqual(app.onceCalls[0].handler(), undefined);
});

test('E0-03 a missing Ollama binary is a diagnostic, not a crash', () => {
  const { platform, launches } = fakePlatform({ resolve: () => null });
  const { entries, logger } = recorder();

  const result = startOllama({ platform, env: {}, logger });

  assert.equal(result.started, false);
  assert.match(result.reason, /not found on PATH/);
  assert.equal(launches.length, 0);
  assert.ok(entries.some(entry => entry.level === 'log' && /ollama/i.test(entry.text)));
});

test('E0-03 a missing binary resolver is reported instead of throwing', () => {
  const result = startOllama({ platform: {}, env: {} });
  assert.equal(result.started, false);
  assert.match(result.reason, /binary resolver unavailable/);
});

test('E0-03 a failed launch is reported instead of crashing the app', () => {
  const { platform } = fakePlatform({
    resolve: () => '/usr/local/bin/ollama',
    launch: () => {
      throw new Error('spawn ENOENT');
    },
  });
  const { entries, logger } = recorder();

  const result = startOllama({ platform, env: {}, logger });

  assert.equal(result.started, false);
  assert.match(result.reason, /ENOENT/);
  assert.ok(entries.some(entry => entry.level === 'error' && /ENOENT/.test(entry.text)));
});

test('E0-03 Ollama auto-start honours the disable switches', () => {
  const { platform, launches } = fakePlatform({ resolve: () => 'ollama' });

  assert.deepEqual(
    startOllama({ platform, testMode: true, env: {} }),
    { started: false, reason: 'disabled' }
  );
  assert.deepEqual(
    startOllama({ platform, env: { JARVIS_OLLAMA_AUTOSTART: '0' } }),
    { started: false, reason: 'disabled' }
  );
  assert.equal(launches.length, 0);
});

test('E0-03 the host runtime resolves a real ollama executable and launches serve', () => {
  const hostId = process.platform;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-ollama-host-'));
  const executable = path.join(dir, hostId === 'win32' ? 'ollama.exe' : 'ollama');
  fs.writeFileSync(executable, '');
  try { fs.chmodSync(executable, 0o755); } catch (_) {}
  const spawn = createFakeSpawn(() => {});
  const runtime = createHostRuntime({ platformId: hostId, env: { PATH: dir }, spawn, async wait() {} });

  try {
    assert.equal(runtime.binaries.resolve('ollama'), executable);
    const result = startOllama({ platform: runtime, env: {} });
    assert.equal(result.started, true);
    assert.equal(spawn.calls[0].file, executable);
    assert.deepEqual(spawn.calls[0].args, ['serve']);
    assert.equal(spawn.calls[0].options.shell, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('E0-03 the shared resolver applies the target OS path and extension rules', () => {
  const winFiles = new Map([['C:\\Ollama\\ollama.exe', { isFile: () => true }]]);
  const win = createPathResolver({
    platformId: 'win32',
    env: { PATH: 'C:\\Tools;C:\\Ollama' },
    fsImpl: fakeFs(winFiles),
    pathImpl: path,
  });
  assert.equal(win.resolve('ollama'), 'C:\\Ollama\\ollama.exe');

  const posixFiles = new Map([['/usr/local/bin/ollama', { isFile: () => true }]]);
  const posix = createPathResolver({
    platformId: 'linux',
    env: { PATH: '/usr/bin:/usr/local/bin' },
    fsImpl: fakeFs(posixFiles),
    pathImpl: path,
  });
  assert.equal(posix.resolve('ollama'), '/usr/local/bin/ollama');
});

test('E0-03 the host binary resolver refuses paths and missing executables', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-ollama-missing-'));
  try {
    const runtime = createHostRuntime({ platformId: 'linux', env: { PATH: dir } });
    assert.equal(runtime.binaries.resolve('ollama'), null);
    assert.equal(runtime.binaries.resolve(''), null);
    assert.equal(runtime.binaries.resolve('../../bin/sh'), null);
    assert.equal(runtime.binaries.resolve('C:\\Windows\\cmd.exe'), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
