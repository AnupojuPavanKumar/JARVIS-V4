'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { execFile } = require('node:child_process');

const { createAppLauncher } = require('../platform/apps');
const { createShell } = require('../platform/shell');
const {
  createPosixProcesses,
  createWindowsProcesses,
  normalizeProcessName,
  parsePosixPs,
} = require('../platform/processes');
const { createHostRuntime, detectHostPlatformId } = require('../platform/host');
const {
  createSecurityAudit,
  runWindowsSignatureAudit,
} = require('../platform/security-audit');
const { createFakeSpawn } = require('./helpers/platform-fixtures');

function recordingPosix({ psOutput = '', killError = null } = {}) {
  const killCalls = [];
  const waits = [];
  const spawn = createFakeSpawn(({ child }) => {
    child.stdout.emit('data', Buffer.from(psOutput));
    child.emit('close', 0);
  });
  const processes = createPosixProcesses({
    spawn,
    kill(pid, signal) {
      if (killError && killError(signal)) {
        const error = new Error('no such process');
        error.code = 'ESRCH';
        throw error;
      }
      killCalls.push([pid, signal]);
    },
    async wait(ms) {
      waits.push(ms);
    },
    graceMs: 25,
  });
  return { processes, spawn, killCalls, waits };
}

test('E0-03 shell.launch is argv-only and detached only on POSIX', () => {
  const spawn = createFakeSpawn(() => {});
  const windowsShell = createShell({
    kind: 'powershell',
    executable: 'powershell.exe',
    spawn,
    platformId: 'win32',
  });
  windowsShell.launch('ollama', ['serve'], { stdio: ['ignore', 'pipe', 'pipe'] });
  assert.equal(spawn.calls[0].file, 'ollama');
  assert.deepEqual(spawn.calls[0].args, ['serve']);
  assert.equal(spawn.calls[0].options.shell, false);
  assert.equal(spawn.calls[0].options.detached, false);

  const posixShell = createShell({
    kind: 'bash',
    executable: 'bash',
    spawn,
    platformId: 'linux',
  });
  posixShell.launch('ollama', ['serve']);
  assert.equal(spawn.calls[1].options.detached, true);
  assert.equal(spawn.calls[1].options.shell, false);
});

test('E0-03 shell.launch rejects a non-array argument vector', () => {
  const shell = createShell({
    kind: 'powershell',
    executable: 'powershell.exe',
    spawn: createFakeSpawn(() => {}),
    platformId: 'win32',
  });
  assert.throws(() => shell.launch('ollama', 'serve'), /array of string arguments/);
  assert.throws(() => shell.launch('', []), /executable/);
});

test('E0-03 Windows kill-tree uses taskkill /PID /T /F', async () => {
  const spawn = createFakeSpawn(({ child }) => child.emit('close', 0));
  const processes = createWindowsProcesses({ spawn });

  await processes.killTree(4321);
  assert.equal(spawn.calls[0].file, 'taskkill');
  assert.deepEqual(spawn.calls[0].args, ['/PID', '4321', '/T', '/F']);
  assert.equal(spawn.calls[0].options.shell, false);
});

test('E0-03 Windows killByName is argv-only and refuses protected names', async () => {
  const spawn = createFakeSpawn(({ child }) => child.emit('close', 0));
  const processes = createWindowsProcesses({ spawn });

  const killed = await processes.killByName('notepad.exe');
  assert.equal(killed.ok, true);
  assert.deepEqual(spawn.calls[0].args, ['/IM', 'notepad.exe', '/F']);

  const refused = await processes.killByName('lsass.exe');
  assert.equal(refused.ok, false);
  assert.match(refused.error, /protected/i);
  assert.equal(spawn.calls.length, 1, 'protected names never reach taskkill');
});

test('E0-03 Windows terminate is a tree kill', async () => {
  const spawn = createFakeSpawn(({ child }) => child.emit('close', 0));
  const processes = createWindowsProcesses({ spawn });
  await processes.terminate(99);
  assert.deepEqual(spawn.calls[0].args, ['/PID', '99', '/T', '/F']);
});

test('E0-03 POSIX kill-tree sends SIGTERM to the group, waits, then SIGKILL', async () => {
  const { processes, killCalls, waits } = recordingPosix();
  await processes.killTree(123);
  assert.deepEqual(killCalls, [[-123, 'SIGTERM'], [-123, 'SIGKILL']]);
  assert.deepEqual(waits, [25]);
});

test('E0-03 POSIX kill-tree stops when the group is already gone', async () => {
  const { processes, killCalls, spawn } = recordingPosix({
    killError: signal => signal === 'SIGTERM',
  });
  await processes.killTree(321);
  assert.deepEqual(killCalls, []);
  assert.equal(spawn.calls.length, 0);
});

test('E0-03 POSIX terminate targets a single pid with SIGTERM then SIGKILL', async () => {
  const { processes, killCalls } = recordingPosix();
  const result = await processes.terminate(77);
  assert.deepEqual(result, { ok: true });
  assert.deepEqual(killCalls, [[77, 'SIGTERM'], [77, 'SIGKILL']]);
});

test('E0-03 POSIX killByName resolves exact names from ps output', async () => {
  const { processes, killCalls, spawn } = recordingPosix({
    psOutput: '  111 chrome\n  222 chrome\n  333 firefox\n',
  });
  const result = await processes.killByName('chrome');
  assert.equal(result.ok, true);
  assert.deepEqual(result.killed, [
    { pid: 111, name: 'chrome' },
    { pid: 222, name: 'chrome' },
  ]);
  assert.equal(spawn.calls[0].file, 'ps');
  assert.deepEqual(spawn.calls[0].args, ['-A', '-o', 'pid=,comm=']);
  assert.deepEqual(killCalls, [
    [111, 'SIGTERM'], [111, 'SIGKILL'],
    [222, 'SIGTERM'], [222, 'SIGKILL'],
  ]);
});

test('E0-03 POSIX protected list covers init, desktop, and the JARVIS runtime', () => {
  const { processes } = recordingPosix();
  assert.equal(processes.isProtected('launchd'), true);
  assert.equal(processes.isProtected('systemd'), true);
  assert.equal(processes.isProtected('WindowServer'), true);
  assert.equal(processes.isProtected('electron'), true);
  assert.equal(processes.isProtected('notepad'), false);
  assert.equal(processes.isProtected(''), true);
});

test('E0-03 process names and ps output are normalized defensively', () => {
  assert.equal(normalizeProcessName('C:\\Windows\\System32\\LSASS.EXE'), 'lsass');
  assert.equal(normalizeProcessName(' /usr/lib/electron '), 'electron');
  assert.deepEqual(parsePosixPs('  10 /usr/bin/node\nbad line\n  11 bash\n'), [
    { pid: 10, name: 'node' },
    { pid: 11, name: 'bash' },
  ]);
});

test('E0-03 app allowlist is default-deny and resolves per OS', async () => {
  const spawned = [];
  const spawn = createFakeSpawn(({ child }) => child.emit('spawn'));

  const win = createAppLauncher({
    platformId: 'win32',
    spawn,
    openPath: async target => {
      spawned.push(target);
      return '';
    },
  });
  assert.equal(win.isAllowed('chrome'), true);
  assert.equal(win.isAllowed('powershell'), false);
  assert.equal(win.isAllowed('cmd'), false);
  assert.equal(win.isAllowed('terminal'), false);
  assert.equal(win.isAllowed('definitely-not-an-app'), false);
  const refused = await win.open('definitely-not-an-app');
  assert.equal(refused.ok, false);
  assert.equal(spawned.length, 0, 'unknown apps are refused before launch');
  const opened = await win.open('Chrome');
  assert.equal(opened.ok, true);
  assert.deepEqual(spawned, ['chrome']);

  const winStandalone = createAppLauncher({ platformId: 'win32', spawn });
  const standaloneOpen = await winStandalone.open('chrome');
  assert.equal(standaloneOpen.ok, true);
  assert.equal(spawn.calls[0].file, 'cmd.exe');
  assert.deepEqual(spawn.calls[0].args, ['/d', '/c', 'start', '', 'chrome']);
  assert.equal(spawn.calls[0].options.shell, false);

  const mac = createAppLauncher({ platformId: 'darwin', spawn });
  const macOpen = await mac.open('chrome');
  assert.equal(macOpen.ok, true);
  assert.equal(spawn.calls[1].file, 'open');
  assert.deepEqual(spawn.calls[1].args, ['-a', 'Google Chrome']);

  const linux = createAppLauncher({ platformId: 'linux', spawn });
  const linuxOpen = await linux.open('firefox');
  assert.equal(linuxOpen.ok, true);
  assert.equal(spawn.calls[2].file, 'firefox');
});

test('E0-03 openUrl is http(s)-only and argv-only', async () => {
  const spawn = createFakeSpawn(({ child }) => child.emit('spawn'));
  const win = createAppLauncher({ platformId: 'win32', spawn });

  const rejected = await win.openUrl('file:///etc/passwd');
  assert.equal(rejected.ok, false);
  assert.equal(spawn.calls.length, 0);

  const opened = await win.openUrl('https://example.com/page');
  assert.equal(opened.ok, true);
  assert.equal(spawn.calls[0].file, 'rundll32');
  assert.deepEqual(spawn.calls[0].args, ['url.dll,FileProtocolHandler', 'https://example.com/page']);
  assert.equal(spawn.calls[0].options.shell, false);
});

test('E0-03 the windows signature audit keeps user input in the environment', async () => {
  const spawn = createFakeSpawn(({ child }) => {
    child.stdout.emit('data', Buffer.from('[{"ProcessName":"chrome"}]'));
    child.emit('close', 0);
  });
  const audit = createSecurityAudit({ platformId: 'win32', spawn, env: { PATH: 'x' } });

  const result = await audit.signedProcesses('chrome');
  assert.equal(result.ok, true);
  assert.deepEqual(result.data, [{ ProcessName: 'chrome' }]);
  assert.equal(spawn.calls[0].file, 'powershell');
  assert.equal(spawn.calls[0].args[0], '-NoProfile');
  assert.ok(spawn.calls[0].args.includes('-EncodedCommand'));
  assert.equal(spawn.calls[0].options.env.JV_PROC, 'chrome');
  assert.equal(spawn.calls[0].options.shell, false);
});

test('E0-03 the signature audit rejects invalid filters and non-Windows hosts', async () => {
  const spawn = createFakeSpawn(() => {});
  const invalid = await runWindowsSignatureAudit({ spawn, processName: 'bad name; rm -rf /' });
  assert.equal(invalid.ok, false);
  assert.equal(spawn.calls.length, 0);

  const posix = createSecurityAudit({ platformId: 'linux', spawn });
  const unavailable = await posix.signedProcesses('chrome');
  assert.equal(unavailable.ok, false);
  assert.match(unavailable.error, /only available on Windows/);
});

test('E0-03 unknown hosts fail closed instead of guessing process commands', async () => {
  assert.equal(detectHostPlatformId({ platform: 'win32' }), 'win32');
  assert.equal(detectHostPlatformId({ platform: 'aix' }), 'unknown');

  const runtime = createHostRuntime({ platformId: 'unknown' });
  assert.equal(runtime.apps.isAllowed('chrome'), false);
  assert.equal(runtime.processes.isProtected('anything'), true);
  await assert.rejects(runtime.processes.killTree(1), /unsupported/i);
  await assert.rejects(runtime.processes.list(), /unsupported/i);
  assert.equal((await runtime.apps.open('chrome')).ok, false);
});

test('E0-03 the kill_process skill refuses protected names without spawning anything', async () => {
  const script = path.join(__dirname, '..', 'skills', 'kill_process.js');
  const stdout = await new Promise((resolve, reject) => {
    execFile(process.execPath, [script, JSON.stringify({ name: 'lsass.exe' })], {
      timeout: 10000,
    }, (error, out) => {
      if (error) reject(error);
      else resolve(out);
    });
  });
  const parsed = JSON.parse(stdout);
  assert.equal(parsed.ok, false);
  assert.match(parsed.error, /protected/i);
});

test('E0-03 openUrl uses injected openExternal when provided and POSIX killTree falls back to direct pid on ESRCH group', async () => {
  const externalUrls = [];
  const winWithShell = createAppLauncher({
    platformId: 'win32',
    openExternal: async url => externalUrls.push(url),
  });
  const res = await winWithShell.openUrl('https://example.com/safe');
  assert.equal(res.ok, true);
  assert.deepEqual(externalUrls, ['https://example.com/safe']);

  const killCalls = [];
  const processes = createPosixProcesses({
    spawn: createFakeSpawn(() => {}),
    kill(pid, signal) {
      if (pid < 0) {
        const err = new Error('no group');
        err.code = 'ESRCH';
        throw err;
      }
      killCalls.push([pid, signal]);
    },
    async wait() {},
    graceMs: 1,
  });
  await processes.killTree(456);
  assert.deepEqual(killCalls, [[456, 'SIGTERM'], [456, 'SIGKILL']]);
});
