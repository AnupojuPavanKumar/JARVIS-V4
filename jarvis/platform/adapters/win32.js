'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn: defaultSpawn } = require('node:child_process');

const { createAppLauncher } = require('../apps');
const { createAutostartAdapter } = require('../autostart');
const { createPathResolver } = require('../binaries');
const { createCapabilities } = require('../contract');
const { createWindowsProcesses } = require('../processes');
const { createShell } = require('../shell');

function errorMessage(error) {
  const message = error instanceof Error ? error.message : String(error);
  return message.slice(0, 300);
}

function readAppPath(app, name) {
  if (!app || typeof app.getPath !== 'function') {
    throw new Error('The win32 platform adapter requires an Electron app handle');
  }
  const value = app.getPath(name);
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`app.getPath('${name}') returned no path`);
  }
  return value;
}

/**
 * Create the Windows adapter.
 *
 * `app`, `process`, and `os` are injected so tests can use fakes. `safeStorage`,
 * `shell`, `Notification`, and `spawn` are optional seams for the same reason;
 * production passes Electron's real objects from `main.js`.
 */
function createWin32Platform({
  app,
  process: processHandle = process,
  os: osHandle = os,
  safeStorage = null,
  shell = null,
  Notification = null,
  spawn = defaultSpawn,
} = {}) {
  if (!app || typeof app.getPath !== 'function') {
    throw new Error('The win32 platform adapter requires an Electron app handle');
  }
  if (!processHandle || typeof processHandle !== 'object') {
    throw new Error('The win32 platform adapter requires a process handle');
  }
  if (!osHandle || typeof osHandle.homedir !== 'function') {
    throw new Error('The win32 platform adapter requires an os handle');
  }
  if (typeof spawn !== 'function') {
    throw new Error('The win32 platform adapter requires a spawn function');
  }

  const userDataPath = readAppPath(app, 'userData');
  const tempPath = readAppPath(app, 'temp');
  const homePath = osHandle.homedir();
  if (typeof homePath !== 'string' || homePath.length === 0) {
    throw new Error('The win32 platform adapter requires a home directory');
  }

  const paths = Object.freeze({
    userData: userDataPath,
    cache: path.join(userDataPath, 'cache'),
    logs: path.join(userDataPath, 'logs'),
    temp: tempPath,
    home: homePath,
    downloads: readAppPath(app, 'downloads'),
    documents: readAppPath(app, 'documents'),
  });

  function hasSafeStorage() {
    return Boolean(safeStorage && typeof safeStorage.isEncryptionAvailable === 'function');
  }

  function encryptionAvailable() {
    if (!hasSafeStorage()) return false;
    try {
      return safeStorage.isEncryptionAvailable() === true;
    } catch (_) {
      return false;
    }
  }

  function selectedBackend() {
    if (!hasSafeStorage()) return 'unavailable';
    if (typeof safeStorage.getSelectedStorageBackend !== 'function') return 'unknown';
    try {
      return String(safeStorage.getSelectedStorageBackend() || 'unknown');
    } catch (_) {
      return 'unknown';
    }
  }

  function secureStorageUsable() {
    return encryptionAvailable() && selectedBackend() !== 'basic_text';
  }

  function assertSecretsUsable() {
    if (!secureStorageUsable()) {
      throw new Error('OS-backed secret encryption is unavailable');
    }
  }

  const secrets = Object.freeze({
    available: secureStorageUsable,
    backend: selectedBackend,
    encrypt(value) {
      if (typeof value !== 'string') {
        throw new TypeError('secrets.encrypt requires a string');
      }
      assertSecretsUsable();
      if (typeof safeStorage.encryptString !== 'function') {
        throw new Error('safeStorage.encryptString is unavailable');
      }
      return safeStorage.encryptString(value);
    },
    decrypt(buffer) {
      if (!Buffer.isBuffer(buffer)) {
        throw new TypeError('secrets.decrypt requires a Buffer');
      }
      assertSecretsUsable();
      if (typeof safeStorage.decryptString !== 'function') {
        throw new Error('safeStorage.decryptString is unavailable');
      }
      return safeStorage.decryptString(buffer);
    },
  });

  // The capability describes what Windows can provide. secrets.available()
  // is the runtime gate and may still be false when safeStorage is missing,
  // unavailable, or using the weak basic_text backend.
  const capabilities = createCapabilities({
    tray: true,
    globalShortcut: true,
    autostart: true,
    secureStorage: true,
    processControl: true,
    shell: true,
    voice: true,
    faceUnlock: true,
  });

  const processes = createWindowsProcesses({ spawn });
  const shellApi = createShell({
    kind: 'powershell',
    executable: 'powershell.exe',
    spawn,
    platformId: 'win32',
    terminate: processes.terminateChild,
  });
  const apps = createAppLauncher({
    platformId: 'win32',
    spawn,
    openPath: shell && typeof shell.openPath === 'function'
      ? target => shell.openPath(target)
      : null,
    openExternal: shell && typeof shell.openExternal === 'function'
      ? target => shell.openExternal(target)
      : null,
  });

  const autostart = createAutostartAdapter({
    app,
    platformId: 'win32',
    execPath: processHandle.execPath,
  });

  const binaries = createPathResolver({
    platformId: 'win32',
    arch: processHandle.arch || process.arch,
    app,
    env: processHandle.env,
    fsImpl: fs,
  });

  const desktop = Object.freeze({
    setAppId(id) {
      if (typeof id !== 'string' || id.trim().length === 0) {
        throw new TypeError('desktop.setAppId requires a non-empty string');
      }
      if (typeof app.setAppUserModelId !== 'function') {
        throw new Error('AppUserModelId is unavailable');
      }
      app.setAppUserModelId(id);
    },
    async openPath(target) {
      if (typeof target !== 'string' || target.length === 0) {
        throw new TypeError('desktop.openPath requires a path');
      }
      if (!shell || typeof shell.openPath !== 'function') {
        throw new Error('desktop shell is unavailable');
      }
      const error = await shell.openPath(target);
      if (error) throw new Error(error);
    },
    reveal(target) {
      if (typeof target !== 'string' || target.length === 0) {
        throw new TypeError('desktop.reveal requires a path');
      }
      if (!shell || typeof shell.showItemInFolder !== 'function') {
        throw new Error('desktop shell is unavailable');
      }
      shell.showItemInFolder(target);
    },
    notify(title, body) {
      if (!Notification || typeof Notification !== 'function') return;
      try {
        if (typeof Notification.isSupported === 'function' && Notification.isSupported() !== true) return;
        let icon;
        if (typeof app.getAppPath === 'function') {
          const appPath = app.getAppPath();
          if (typeof appPath === 'string' && appPath.length > 0) {
            icon = path.join(appPath, 'assets', 'icon.png');
          }
        }
        const notification = new Notification({
          title: String(title || ''),
          body: String(body || ''),
          ...(icon ? { icon } : {}),
        });
        notification.show();
      } catch (_) {
        // Native notifications are best-effort and must never break the caller.
      }
    },
  });

  return Object.freeze({
    id: 'win32',
    supported: true,
    reason: '',
    capabilities,
    paths,
    shell: shellApi,
    processes,
    apps,
    autostart,
    binaries,
    secrets,
    desktop,
  });
}

module.exports = {
  createWin32Platform,
};
