'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn: defaultSpawn } = require('node:child_process');

const { appAssetPath } = require('../../backend/asar-paths');
const { createCapabilities } = require('../contract');

const DEFAULT_COMMAND_TIMEOUT_MS = 30000;
const MAX_COMMAND_TIMEOUT_MS = 120000;
const MAX_COMMAND_OUTPUT_BYTES = 512 * 1024;
const MAX_PROCESS_LIST_BYTES = 4 * 1024 * 1024;
const TASKLIST_TIMEOUT_MS = 10000;
const TASKKILL_TIMEOUT_MS = 10000;
const AUTOSTART_ARG = '--jarvis-autostart';
const HIDDEN_ARG = '--jarvis-hidden';

// Default-deny list. A process must be explicitly absent from this set to be
// terminated. Names are stored without a trailing `.exe` and compared in
// lowercase, matching the existing SystemController and kill_process skill.
const PROTECTED_PROCESSES = new Set([
  // NT kernel and session manager
  'system', 'registry', 'memory compression', 'secure system',
  'smss', 'csrss', 'lsass', 'lsaiso', 'wininit', 'winlogon',
  // Service control
  'services', 'svchost',
  // Desktop, shell, audio, and font helpers
  'dwm', 'explorer', 'audiodg', 'fontdrvhost', 'sihost',
  // Boot and task helpers
  'spoolsv', 'taskhost', 'taskhostw', 'lsm', 'winrt', 'ntoskrnl',
  // Anti-malware and EDR agents
  'msmpeng', 'smartscreen', 'securityhealthservice',
  'antimalware service executable', 'csfalconservice', 'sentinelagent',
  'cylancesvc', 'cb', 'carbonblack', 'xagt', 'falcon-sensor', 'taniumclient',
  // JARVIS ecosystem: never self-terminate
  'electron', 'jarvis', 'ollama', 'ollama app', 'node',
]);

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

function normalizeTimeout(value) {
  if (value === undefined || value === null) return DEFAULT_COMMAND_TIMEOUT_MS;
  const numeric = Number(value);
  if (!Number.isInteger(numeric) || numeric <= 0) {
    throw new TypeError('timeoutMs must be a positive integer');
  }
  return Math.min(numeric, MAX_COMMAND_TIMEOUT_MS);
}

function normalizeMaxOutput(value) {
  if (value === undefined || value === null) return MAX_COMMAND_OUTPUT_BYTES;
  const numeric = Number(value);
  if (!Number.isInteger(numeric) || numeric <= 0) {
    throw new TypeError('maxOutputBytes must be a positive integer');
  }
  return Math.min(numeric, MAX_COMMAND_OUTPUT_BYTES);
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

function parseCsvLine(line) {
  const fields = [];
  let value = '';
  let quoted = false;

  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (quoted) {
      if (char === '"' && line[index + 1] === '"') {
        value += '"';
        index += 1;
      } else if (char === '"') {
        quoted = false;
      } else {
        value += char;
      }
    } else if (char === '"') {
      quoted = true;
    } else if (char === ',') {
      fields.push(value);
      value = '';
    } else {
      value += char;
    }
  }
  fields.push(value);
  return fields;
}

function parseTasklistCsv(output) {
  const processes = [];
  for (const line of String(output || '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    const fields = parseCsvLine(line);
    if (fields.length < 2) continue;
    const name = fields[0].trim();
    const pid = Number.parseInt(fields[1], 10);
    if (!name || !Number.isInteger(pid) || pid <= 0) continue;
    processes.push({ pid, name });
  }
  return processes;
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

/**
 * Terminate a spawned process and its children. Windows has no process-group
 * signal, so the tree kill goes through taskkill with the existing flags.
 * The caller resolves after the kill is issued; E0-03 owns any wait-for-close
 * refinement.
 */
function terminateChild(spawnImpl, child) {
  const pid = child && Number.isInteger(child.pid) ? child.pid : null;
  if (!pid) {
    try {
      child.kill();
    } catch (_) {
      // The process may already have exited.
    }
    return;
  }

  try {
    const killer = spawnImpl('taskkill', ['/PID', String(pid), '/T', '/F'], {
      shell: false,
      windowsHide: true,
      stdio: 'ignore',
    });
    killer.on('error', () => {
      try {
        child.kill();
      } catch (_) {
        // Best effort after taskkill failed.
      }
    });
    if (typeof killer.unref === 'function') killer.unref();
  } catch (_) {
    try {
      child.kill();
    } catch (_) {
      // Best effort after taskkill could not start.
    }
  }
}

/**
 * Spawn a process without a shell and collect bounded output.
 *
 * The caller supplies the executable and argument vector; nothing is passed
 * through `cmd.exe` or a shell string.
 */
function spawnCollect(spawnImpl, file, args, {
  cwd,
  env,
  timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS,
  maxOutputBytes = MAX_COMMAND_OUTPUT_BYTES,
} = {}) {
  return new Promise(resolve => {
    let child;
    try {
      child = spawnImpl(file, args, {
        cwd,
        env,
        shell: false,
        windowsHide: true,
        detached: false,
      });
    } catch (error) {
      resolve({
        ok: false,
        stdout: '',
        stderr: '',
        exitCode: 1,
        timedOut: false,
        outputLimitExceeded: false,
        error: errorMessage(error),
      });
      return;
    }

    const stdoutChunks = [];
    const stderrChunks = [];
    let collectedBytes = 0;
    let settled = false;
    let timedOut = false;
    let outputLimitExceeded = false;
    let timer = null;

    const buildResult = (code) => {
      const ok = !timedOut && !outputLimitExceeded && code === 0;
      let error = null;
      if (timedOut) error = `Command timed out after ${timeoutMs} ms`;
      else if (outputLimitExceeded) error = `Command output exceeded ${maxOutputBytes} bytes and was terminated`;
      else if (code !== 0) error = `Process exited with code ${code}`;
      return {
        ok,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        exitCode: Number.isInteger(code) ? code : 1,
        timedOut,
        outputLimitExceeded,
        error,
      };
    };

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    };

    const terminate = () => terminateChild(spawnImpl, child);

    const append = (chunks, chunk) => {
      if (settled || outputLimitExceeded) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      const remaining = maxOutputBytes - collectedBytes;
      if (remaining <= 0) {
        outputLimitExceeded = true;
        terminate();
        finish(buildResult(1));
        return;
      }
      if (buffer.length > remaining) {
        chunks.push(buffer.subarray(0, remaining));
        collectedBytes = maxOutputBytes;
        outputLimitExceeded = true;
        terminate();
        finish(buildResult(1));
        return;
      }
      chunks.push(buffer);
      collectedBytes += buffer.length;
    };

    if (child.stdout && typeof child.stdout.on === 'function') {
      child.stdout.on('data', chunk => append(stdoutChunks, chunk));
      child.stdout.on('error', error => finish({
        ...buildResult(1),
        ok: false,
        error: errorMessage(error),
      }));
    }
    if (child.stderr && typeof child.stderr.on === 'function') {
      child.stderr.on('data', chunk => append(stderrChunks, chunk));
      child.stderr.on('error', error => finish({
        ...buildResult(1),
        ok: false,
        error: errorMessage(error),
      }));
    }
    if (typeof child.on !== 'function') {
      finish({
        ...buildResult(1),
        ok: false,
        error: 'spawned process does not expose an event emitter',
      });
      return;
    }

    child.on('error', error => finish({
      ...buildResult(1),
      ok: false,
      error: errorMessage(error),
    }));
    child.on('close', code => finish(buildResult(Number.isInteger(code) ? code : 1)));

    timer = setTimeout(() => {
      timedOut = true;
      terminate();
      finish(buildResult(1));
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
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

  const shellApi = Object.freeze({
    kind: 'powershell',
    executable: 'powershell.exe',
    async run(file, args, options = {}) {
      if (typeof file !== 'string' || file.length === 0) {
        throw new TypeError('shell.run requires an executable');
      }
      if (!Array.isArray(args) || args.some(arg => typeof arg !== 'string')) {
        throw new TypeError('shell.run requires an array of string arguments');
      }
      if (options !== null && options !== undefined && (typeof options !== 'object' || Array.isArray(options))) {
        throw new TypeError('shell.run options must be an object');
      }
      const record = options || {};
      const cwd = typeof record.cwd === 'string' && record.cwd.length > 0 ? record.cwd : undefined;
      const env = record.env && typeof record.env === 'object' && !Array.isArray(record.env)
        ? record.env
        : undefined;
      return spawnCollect(spawn, file, args, {
        cwd,
        env,
        timeoutMs: normalizeTimeout(record.timeoutMs),
        maxOutputBytes: normalizeMaxOutput(record.maxOutputBytes),
      });
    },
  });

  const processes = Object.freeze({
    async list() {
      const result = await spawnCollect(spawn, 'tasklist', ['/FO', 'CSV', '/NH'], {
        timeoutMs: TASKLIST_TIMEOUT_MS,
        maxOutputBytes: MAX_PROCESS_LIST_BYTES,
      });
      if (!result.ok) {
        throw new Error(result.error || 'tasklist failed');
      }
      return parseTasklistCsv(result.stdout);
    },
    async killTree(pid) {
      if (!Number.isInteger(pid) || pid <= 0) {
        throw new TypeError('processes.killTree requires a positive integer pid');
      }
      const result = await spawnCollect(spawn, 'taskkill', ['/PID', String(pid), '/T', '/F'], {
        timeoutMs: TASKKILL_TIMEOUT_MS,
        maxOutputBytes: 64 * 1024,
      });
      if (result.ok || result.exitCode === 128) return;
      throw new Error(result.error || `taskkill exited with code ${result.exitCode}`);
    },
    isProtected(name) {
      const normalized = normalizeProcessName(name);
      if (!normalized) return true;
      return PROTECTED_PROCESSES.has(normalized);
    },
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
    autostart,
    binaries,
    secrets,
    desktop,
  });
}

module.exports = {
  AUTOSTART_ARG,
  HIDDEN_ARG,
  MAX_COMMAND_OUTPUT_BYTES,
  MAX_COMMAND_TIMEOUT_MS,
  PROTECTED_PROCESSES,
  createWin32Platform,
  normalizeProcessName,
  parseTasklistCsv,
};
