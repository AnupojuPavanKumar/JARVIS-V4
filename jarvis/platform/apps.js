'use strict';

const { spawn: defaultSpawn } = require('node:child_process');

const WINDOWS_APPS = Object.freeze({
  chrome: Object.freeze({ openPath: 'chrome' }),
  msedge: Object.freeze({ openPath: 'msedge' }),
  firefox: Object.freeze({ openPath: 'firefox' }),
  spotify: Object.freeze({ openPath: 'spotify' }),
  notepad: Object.freeze({ openPath: 'notepad' }),
  calc: Object.freeze({ openPath: 'calc' }),
  code: Object.freeze({ openPath: 'code' }),
  explorer: Object.freeze({ openPath: 'explorer' }),
  mspaint: Object.freeze({ openPath: 'mspaint' }),
  zoom: Object.freeze({ openPath: 'zoom' }),
});

const DARWIN_APPS = Object.freeze({
  chrome: Object.freeze({ app: 'Google Chrome' }),
  safari: Object.freeze({ app: 'Safari' }),
  firefox: Object.freeze({ app: 'Firefox' }),
  spotify: Object.freeze({ app: 'Spotify' }),
  textedit: Object.freeze({ app: 'TextEdit' }),
  calculator: Object.freeze({ app: 'Calculator' }),
  code: Object.freeze({ app: 'Visual Studio Code' }),
  files: Object.freeze({ app: 'Finder' }),
});

const LINUX_APPS = Object.freeze({
  chrome: Object.freeze({ executable: 'google-chrome' }),
  chromium: Object.freeze({ executable: 'chromium' }),
  firefox: Object.freeze({ executable: 'firefox' }),
  spotify: Object.freeze({ executable: 'spotify' }),
  calculator: Object.freeze({ executable: 'gnome-calculator' }),
  code: Object.freeze({ executable: 'code' }),
  files: Object.freeze({ executable: 'nautilus' }),
});

const ALIASES = Object.freeze({
  win32: Object.freeze({
    calculator: 'calc',
    vscode: 'code',
    files: 'explorer',
  }),
  darwin: Object.freeze({
    vscode: 'code',
    finder: 'files',
  }),
  linux: Object.freeze({
    'google-chrome': 'chrome',
    vscode: 'code',
    explorer: 'files',
  }),
});

const APP_TABLES = Object.freeze({
  win32: WINDOWS_APPS,
  darwin: DARWIN_APPS,
  linux: LINUX_APPS,
});

function normalizeKey(value) {
  if (typeof value !== 'string') return '';
  return value.trim().toLowerCase().split(/\s+/)[0] || '';
}

function spawnAndWait(spawn, file, args) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(file, args, {
        shell: false,
        windowsHide: true,
        detached: true,
        stdio: 'ignore',
      });
    } catch (error) {
      reject(error);
      return;
    }
    if (!child || typeof child.once !== 'function') {
      resolve();
      return;
    }
    child.once('error', reject);
    child.once('spawn', () => {
      if (typeof child.unref === 'function') child.unref();
      resolve();
    });
  });
}

/**
 * Per-OS, default-deny app launcher. Unknown names are refused before any
 * executable is resolved. Windows keeps the Electron `shell.openPath` path;
 * macOS and Linux use argv-only launches.
 */
function createAppLauncher({
  platformId = 'win32',
  spawn = defaultSpawn,
  openPath = null,
  openExternal = null,
} = {}) {
  const table = APP_TABLES[platformId] || Object.freeze({});
  const aliases = ALIASES[platformId] || Object.freeze({});

  function resolve(key) {
    const normalized = normalizeKey(key);
    if (!normalized) return { key: '', entry: null };
    const canonical = Object.prototype.hasOwnProperty.call(aliases, normalized)
      ? aliases[normalized]
      : normalized;
    return {
      key: canonical,
      entry: Object.prototype.hasOwnProperty.call(table, canonical) ? table[canonical] : null,
    };
  }

  return Object.freeze({
    keys() {
      return Object.keys(table);
    },
    isAllowed(key) {
      return resolve(key).entry !== null;
    },
    async openUrl(rawUrl) {
      let parsed;
      try {
        parsed = new URL(String(rawUrl));
      } catch (_) {
        return { ok: false, error: 'Invalid URL' };
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return { ok: false, error: `URL scheme not allowed: ${parsed.protocol}` };
      }
      try {
        if (platformId === 'win32') {
          if (typeof openExternal === 'function') {
            await openExternal(parsed.href);
          } else {
            await spawnAndWait(spawn, 'rundll32', ['url.dll,FileProtocolHandler', parsed.href]);
          }
        } else if (platformId === 'darwin') {
          await spawnAndWait(spawn, 'open', [parsed.href]);
        } else {
          await spawnAndWait(spawn, 'xdg-open', [parsed.href]);
        }
        return { ok: true, url: parsed.href };
      } catch (error) {
        return { ok: false, error: error && error.message ? error.message : 'Could not open URL' };
      }
    },
    async open(key) {
      const { key: canonical, entry } = resolve(key);
      if (!entry) {
        return { ok: false, error: `App not in allowlist: ${normalizeKey(key)}` };
      }

      try {
        if (platformId === 'win32' && entry.openPath) {
          if (typeof openPath === 'function') {
            const error = await openPath(entry.openPath);
            if (error) return { ok: false, error: String(error) };
            return { ok: true, key: canonical };
          }
          await spawnAndWait(spawn, 'cmd.exe', ['/d', '/c', 'start', '', entry.openPath]);
          return { ok: true, key: canonical };
        }
        if (platformId === 'darwin' && entry.app) {
          await spawnAndWait(spawn, 'open', ['-a', entry.app]);
          return { ok: true, key: canonical };
        }
        if (entry.executable) {
          await spawnAndWait(spawn, entry.executable, []);
          return { ok: true, key: canonical };
        }
        return { ok: false, error: `App has no launcher: ${canonical}` };
      } catch (error) {
        return { ok: false, error: error && error.message ? error.message : 'Could not open app' };
      }
    },
  });
}

module.exports = {
  ALIASES,
  APP_TABLES,
  DARWIN_APPS,
  LINUX_APPS,
  WINDOWS_APPS,
  createAppLauncher,
  normalizeKey,
};
