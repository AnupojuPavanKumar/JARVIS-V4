'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn: defaultSpawn } = require('node:child_process');

const { appAssetPath } = require('../../backend/asar-paths');
const { createAppLauncher } = require('../apps');
const { createCapabilities } = require('../contract');
const { createWindowsProcesses } = require('../processes');
const { createShell } = require('../shell');

const AUTOSTART_ARG = '--jarvis-autostart';
const HIDDEN_ARG = '--jarvis-hidden';

const BUNDLED_BINARIES = Object.freeze({
  piper: Object.freeze(['bin', 'piper', 'piper', 'piper.exe']),
  whisper: Object.freeze(['bin', 'whisper', 'whisper-cli.exe']),
  'whisper-cli': Object.freeze(['bin', 'whisper', 'whisper-cli.exe']),
});

function errorMessage(error) {
  const message = error instanceof Error ? error.message : String(error);
  return message.slice(0, 300);
}

function normalizeProcessName(value) {
  const raw = String(value || '').trim().toLowerCase();
  const base = raw.split(/[\\/]/).pop() || '';
  return base.replace(/\.exe$/i, '');
}

function isFile(filePath) {
  if (!filePath) return false;
  try {
    return fs.statSync(filePath).isFile();
  } catch (_) {
    return false;
  }
}

function resolveOnPath(executable, env) {
  const source = env && typeof env === 'object' ? env : {};
  const pathValue = typeof source.PATH === 'string'
    ? source.PATH
    : (typeof source.Path === 'string' ? source.Path : '');
  if (!pathValue) return null;
  for (const directory of pathValue.split(';')) {
    if (!directory) continue;
    const candidate = path.join(directory, executable);
    if (isFile(candidate)) return candidate;
  }
  return null;
}

function hashFile(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('error', reject);
    stream.on('data', chunk => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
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

function resolveBundledPath(app, segments) {
  if (!app || typeof app.getAppPath !== 'function') return '';
  const appPath = app.getAppPath();
  if (typeof appPath !== 'string' || appPath.length === 0) return '';
  return appAssetPath(appPath, segments);
}

function loginItemArgs(app) {
  const args = [];
  if (app.isPackaged !== true && typeof app.getAppPath === 'function') {
    const appPath = app.getAppPath();
    if (typeof appPath === 'string' && appPath.length > 0) args.push(appPath);
  }
  args.push(AUTOSTART_ARG);
  return args;
}

function loginItemOptions(app, processHandle) {
  if (!processHandle || typeof processHandle.execPath !== 'string' || processHandle.execPath.length === 0) {
    return null;
  }
  return {
    path: processHandle.execPath,
    args: loginItemArgs(app),
  };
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
  });

  const autostart = Object.freeze({
    async set(enabled) {
      if (typeof enabled !== 'boolean') {
        return { ok: false, reason: 'enabled must be a boolean' };
      }
      if (typeof app.setLoginItemSettings !== 'function') {
        return { ok: false, reason: 'login item settings are unavailable' };
      }
      const options = loginItemOptions(app, processHandle);
      if (!options) {
        return { ok: false, reason: 'process.execPath is unavailable' };
      }
      try {
        app.setLoginItemSettings({
          openAtLogin: enabled,
          enabled,
          ...options,
        });
        return { ok: true };
      } catch (error) {
        return { ok: false, reason: errorMessage(error) };
      }
    },
    async get() {
      if (typeof app.getLoginItemSettings !== 'function') {
        return { enabled: false, reason: 'login item settings are unavailable' };
      }
      const options = loginItemOptions(app, processHandle);
      if (!options) {
        return { enabled: false, reason: 'process.execPath is unavailable' };
      }
      try {
        const settings = app.getLoginItemSettings(options) || {};
        if (settings.openAtLogin === true) return { enabled: true };

        // Older builds encoded the hidden preference in the login-item args.
        const legacy = app.getLoginItemSettings({
          ...options,
          args: [...options.args, HIDDEN_ARG],
        }) || {};
        return { enabled: legacy.openAtLogin === true };
      } catch (error) {
        return { enabled: false, reason: errorMessage(error) };
      }
    },
  });

  const binaries = Object.freeze({
    resolve(name) {
      if (typeof name !== 'string' || name.trim().length === 0) return null;
      const key = name.trim().toLowerCase();
      const segments = BUNDLED_BINARIES[key];
      if (segments) {
        const candidate = resolveBundledPath(app, segments);
        return isFile(candidate) ? candidate : null;
      }
      if (key === 'ollama') {
        return resolveOnPath('ollama.exe', processHandle.env);
      }
      return null;
    },
    async verify(manifest) {
      if (!manifest || typeof manifest !== 'object' || !Array.isArray(manifest.files) || manifest.files.length === 0) {
        return { ok: false, missing: [], invalid: [], error: 'manifest must include a non-empty files array' };
      }

      const missing = [];
      const invalid = [];
      for (const entry of manifest.files) {
        if (!entry || typeof entry.relativePath !== 'string' || entry.relativePath.length === 0) {
          invalid.push('invalid-entry');
          continue;
        }

        const segments = entry.relativePath.split(/[\\/]+/);
        if (
          entry.relativePath.startsWith('/')
          || entry.relativePath.startsWith('\\')
          || /^[A-Za-z]:/.test(entry.relativePath)
          || segments.includes('..')
        ) {
          invalid.push(entry.relativePath);
          continue;
        }

        const resolved = resolveBundledPath(app, segments);
        if (!resolved) {
          missing.push(entry.relativePath);
          continue;
        }

        let stat;
        try {
          stat = await fs.promises.stat(resolved);
        } catch (_) {
          missing.push(entry.relativePath);
          continue;
        }
        if (!stat.isFile()) {
          missing.push(entry.relativePath);
          continue;
        }
        if (Number.isSafeInteger(entry.bytes) && stat.size !== entry.bytes) {
          invalid.push(entry.relativePath);
          continue;
        }
        if (typeof entry.sha256 === 'string' && entry.sha256.length > 0) {
          let digest;
          try {
            digest = await hashFile(resolved);
          } catch (_) {
            invalid.push(entry.relativePath);
            continue;
          }
          if (digest !== entry.sha256) invalid.push(entry.relativePath);
        }
      }

      if (missing.length > 0 || invalid.length > 0) {
        return { ok: false, missing, invalid };
      }
      return { ok: true };
    },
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
  AUTOSTART_ARG,
  HIDDEN_ARG,
  createWin32Platform,
};
