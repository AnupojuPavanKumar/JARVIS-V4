'use strict';

const { EventEmitter } = require('node:events');
const path = require('node:path');

function createFakeApp({
  userData = path.join('C:', 'Users', 'Test', 'AppData', 'Roaming', 'jarvis-ai-os'),
  temp = path.join('C:', 'Users', 'Test', 'AppData', 'Local', 'Temp'),
  downloads = path.join('C:', 'Users', 'Test', 'Downloads'),
  documents = path.join('C:', 'Users', 'Test', 'Documents'),
  appPath = path.join('C:', 'Jarvis', 'app'),
  packaged = false,
} = {}) {
  const calls = {
    appIds: [],
    loginSettings: [],
    loginReads: [],
  };
  let openAtLogin = false;
  let legacyOpenAtLogin = false;

  const app = {
    isPackaged: packaged,
    calls,
    getPath(name) {
      if (name === 'userData') return userData;
      if (name === 'temp') return temp;
      if (name === 'downloads') return downloads;
      if (name === 'documents') return documents;
      throw new Error(`unexpected app.getPath: ${name}`);
    },
    getAppPath: () => appPath,
    setAppUserModelId(id) {
      calls.appIds.push(id);
    },
    setLoginItemSettings(settings) {
      calls.loginSettings.push(settings);
      openAtLogin = settings.openAtLogin === true;
    },
    getLoginItemSettings(options) {
      calls.loginReads.push(options);
      const wantsLegacy = Boolean(
        options
        && Array.isArray(options.args)
        && options.args.includes('--jarvis-hidden')
      );
      return { openAtLogin: wantsLegacy ? legacyOpenAtLogin : openAtLogin };
    },
  };

  return {
    app,
    setLegacyOpenAtLogin(value) {
      legacyOpenAtLogin = value === true;
    },
  };
}

function createFakeSafeStorage({ available = true, backend = 'dpapi' } = {}) {
  return {
    isEncryptionAvailable: () => available,
    getSelectedStorageBackend: () => backend,
    encryptString: value => Buffer.from(`enc:${value}`, 'utf8'),
    decryptString: buffer => buffer.toString('utf8').replace(/^enc:/, ''),
  };
}

function createFakeShell({ openPathError = '' } = {}) {
  const calls = { opened: [], revealed: [] };
  return {
    calls,
    async openPath(target) {
      calls.opened.push(target);
      return openPathError;
    },
    showItemInFolder(target) {
      calls.revealed.push(target);
    },
  };
}

function createFakeNotificationClass({ supported = true } = {}) {
  const shown = [];
  class FakeNotification {
    static isSupported() {
      return supported;
    }

    constructor(options) {
      this.options = options;
    }

    show() {
      shown.push(this.options);
    }
  }
  FakeNotification.shown = shown;
  return FakeNotification;
}

function createFakeSpawn(handler) {
  const calls = [];

  function spawn(file, args, options) {
    calls.push({ file, args, options });
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.pid = 4242;
    child.killed = false;
    child.kill = () => {
      child.killed = true;
    };
    queueMicrotask(() => handler({ child, file, args, options }));
    return child;
  }

  spawn.calls = calls;
  return spawn;
}

module.exports = {
  createFakeApp,
  createFakeNotificationClass,
  createFakeSafeStorage,
  createFakeShell,
  createFakeSpawn,
};
