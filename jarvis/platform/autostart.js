'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const AUTOSTART_ARG = '--jarvis-autostart';
const HIDDEN_ARG = '--jarvis-hidden';
const ELECTRON_AUTOSTART_PLATFORMS = new Set(['win32', 'darwin']);
const SUPPORTED_AUTOSTART_PLATFORMS = new Set(['win32', 'darwin', 'linux']);

function errorMessage(error) {
  const message = error instanceof Error ? error.message : String(error);
  return message.slice(0, 300);
}

function loginItemArgsFor(app) {
  const args = [];
  if (app && app.isPackaged !== true && typeof app.getAppPath === 'function') {
    const appPath = app.getAppPath();
    if (typeof appPath === 'string' && appPath.length > 0) {
      args.push(appPath);
    }
  }
  args.push(AUTOSTART_ARG);
  return args;
}

function buildLoginItemSettings({
  app,
  platform = 'win32',
  enabled = false,
  execPath = process.execPath,
} = {}) {
  if (!app || typeof app !== 'object') {
    throw new Error('buildLoginItemSettings requires an app handle');
  }

  const openAtLogin = enabled === true;
  if (platform === 'darwin') {
    return { openAtLogin };
  }

  return {
    openAtLogin,
    path: execPath,
    args: loginItemArgsFor(app),
    enabled: openAtLogin,
  };
}

function shouldStartHidden({
  argv = [],
  platform = 'win32',
  startHidden = true,
  loginItemSettings = {},
} = {}) {
  const args = Array.isArray(argv) ? argv : [];
  if (args.includes(HIDDEN_ARG)) return true;
  if (startHidden !== true) return false;

  return args.includes(AUTOSTART_ARG)
    || (platform === 'darwin' && Boolean(loginItemSettings && loginItemSettings.wasOpenedAtLogin === true));
}

function formatDesktopExecArg(value) {
  const raw = String(value || '');
  if (!raw || /[\r\n\0]/.test(raw)) {
    throw new Error('Executable path contains invalid control characters');
  }
  const escaped = raw.replace(/(["\\$`])/g, '\\$1');
  return `"${escaped}"`;
}

function createElectronAutostart({
  app,
  platformId = 'win32',
  execPath = process.execPath,
} = {}) {
  function readRawSettings() {
    if (!app || typeof app.getLoginItemSettings !== 'function') {
      return { settings: {}, reason: 'login item settings are unavailable' };
    }
    try {
      const baseArgs = loginItemArgsFor(app);
      const options = platformId === 'win32'
        ? { path: execPath, args: baseArgs }
        : undefined;
      const settings = app.getLoginItemSettings(options) || {};
      if (platformId !== 'win32' || settings.openAtLogin === true) {
        return { settings };
      }

      const legacy = app.getLoginItemSettings({
        path: execPath,
        args: [...baseArgs, HIDDEN_ARG],
      }) || {};
      return { settings: legacy.openAtLogin === true ? legacy : settings };
    } catch (error) {
      return { settings: {}, reason: errorMessage(error) };
    }
  }

  return Object.freeze({
    supported: true,
    readStatus() {
      const { settings, reason } = readRawSettings();
      if (reason) return { enabled: false, reason, raw: {} };
      return { enabled: settings.openAtLogin === true, raw: settings };
    },
    async get() {
      const { enabled, reason } = this.readStatus();
      return reason ? { enabled: false, reason } : { enabled };
    },
    async set(enabled) {
      if (typeof enabled !== 'boolean') {
        return { ok: false, reason: 'enabled must be a boolean' };
      }
      if (!app || typeof app.setLoginItemSettings !== 'function') {
        return { ok: false, reason: 'login item settings are unavailable' };
      }
      if (platformId === 'win32' && (!execPath || typeof execPath !== 'string')) {
        return { ok: false, reason: 'process.execPath is unavailable' };
      }
      try {
        app.setLoginItemSettings(buildLoginItemSettings({
          app,
          platform: platformId,
          enabled,
          execPath,
        }));
        return { ok: true };
      } catch (error) {
        return { ok: false, reason: errorMessage(error) };
      }
    },
  });
}

function createLinuxXdgAutostart({
  env = process.env,
  home = '',
  execPath = process.execPath,
  fsImpl = fs,
  pathImpl = path,
} = {}) {
  const configRoot = env && typeof env.XDG_CONFIG_HOME === 'string' && env.XDG_CONFIG_HOME.trim()
    ? env.XDG_CONFIG_HOME.trim()
    : (home ? pathImpl.join(home, '.config') : '');

  if (!configRoot || /[\r\n\0]/.test(configRoot)) {
    const reason = 'Linux XDG autostart directory is unavailable (missing HOME or XDG_CONFIG_HOME)';
    return Object.freeze({
      supported: false,
      desktopFilePath: null,
      readStatus: () => ({ enabled: false, reason, raw: {} }),
      get: async () => ({ enabled: false, reason }),
      set: async enabled => ({
        ok: false,
        reason: typeof enabled === 'boolean' ? reason : 'enabled must be a boolean',
      }),
    });
  }

  const desktopDir = pathImpl.join(configRoot, 'autostart');
  const desktopFilePath = pathImpl.join(desktopDir, 'jarvis.desktop');

  function resolveExecTarget() {
    const candidate = env && typeof env.APPIMAGE === 'string' && env.APPIMAGE.trim()
      ? env.APPIMAGE.trim()
      : execPath;
    if (!candidate || typeof candidate !== 'string') {
      throw new Error('process.execPath is unavailable for XDG autostart');
    }
    return candidate;
  }

  function readStatus() {
    try {
      if (!fsImpl.existsSync(desktopFilePath)) {
        return { enabled: false, raw: { openAtLogin: false, executableWillLaunchAtLogin: false } };
      }
      const content = fsImpl.readFileSync(desktopFilePath, 'utf8');
      const hidden = /^\s*Hidden\s*=\s*true\s*$/im.test(content);
      const gnomeEnabled = !/^\s*X-GNOME-Autostart-enabled\s*=\s*false\s*$/im.test(content);
      const hasExec = /^\s*Exec\s*=\s*.+$/im.test(content);
      const enabled = !hidden && gnomeEnabled && hasExec;
      return {
        enabled,
        raw: { openAtLogin: enabled, executableWillLaunchAtLogin: enabled },
      };
    } catch (error) {
      return { enabled: false, reason: errorMessage(error), raw: {} };
    }
  }

  return Object.freeze({
    supported: true,
    desktopFilePath,
    readStatus,
    async get() {
      const { enabled, reason } = readStatus();
      return reason ? { enabled: false, reason } : { enabled };
    },
    async set(enabled) {
      if (typeof enabled !== 'boolean') {
        return { ok: false, reason: 'enabled must be a boolean' };
      }
      if (!enabled) {
        try {
          fsImpl.rmSync(desktopFilePath, { force: true });
          return { ok: true };
        } catch (error) {
          if (error && error.code === 'ENOENT') return { ok: true };
          return { ok: false, reason: errorMessage(error) };
        }
      }

      try {
        const execLine = `${formatDesktopExecArg(resolveExecTarget())} ${AUTOSTART_ARG} ${HIDDEN_ARG}`;
        const desktopEntry = [
          '[Desktop Entry]',
          'Type=Application',
          'Version=1.0',
          'Name=JARVIS',
          'Comment=JARVIS Local AI Assistant',
          `Exec=${execLine}`,
          'Terminal=false',
          'Categories=Utility;',
          'X-GNOME-Autostart-enabled=true',
          '',
        ].join('\n');

        fsImpl.mkdirSync(desktopDir, { recursive: true });
        const tempPath = `${desktopFilePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
        fsImpl.writeFileSync(tempPath, desktopEntry, { encoding: 'utf8', mode: 0o644 });
        try {
          fsImpl.renameSync(tempPath, desktopFilePath);
        } catch (error) {
          try { fsImpl.rmSync(tempPath, { force: true }); } catch (_) {}
          throw error;
        }
        return { ok: true, desktopFilePath };
      } catch (error) {
        return { ok: false, reason: errorMessage(error) };
      }
    },
  });
}

function createAutostartAdapter({
  app = null,
  platformId = 'win32',
  execPath = process.execPath,
  home = undefined,
  env = process.env,
  fsImpl = fs,
  pathImpl = path,
} = {}) {
  if (ELECTRON_AUTOSTART_PLATFORMS.has(platformId)) {
    return createElectronAutostart({ app, platformId, execPath });
  }
  if (platformId === 'linux') {
    const resolvedHome = typeof home === 'string'
      ? home
      : (typeof os.homedir === 'function' ? os.homedir() : '');
    return createLinuxXdgAutostart({ env, home: resolvedHome, execPath, fsImpl, pathImpl });
  }
  const reason = `Auto-start is not supported on platform: ${platformId || 'unknown'}.`;
  return Object.freeze({
    supported: false,
    readStatus: () => ({ enabled: false, reason, raw: {} }),
    get: async () => ({ enabled: false, reason }),
    set: async enabled => ({
      ok: false,
      reason: typeof enabled === 'boolean' ? reason : 'enabled must be a boolean',
    }),
  });
}

module.exports = {
  AUTOSTART_ARG,
  ELECTRON_AUTOSTART_PLATFORMS,
  HIDDEN_ARG,
  SUPPORTED_AUTOSTART_PLATFORMS,
  buildLoginItemSettings,
  createAutostartAdapter,
  createElectronAutostart,
  createLinuxXdgAutostart,
  formatDesktopExecArg,
  loginItemArgsFor,
  shouldStartHidden,
};
