'use strict';

const { UNKNOWN_PLATFORM_ID, createCapabilities } = require('../contract');
const path = require('node:path');

/**
 * Fail-closed adapter for an OS that has no implementation yet.
 *
 * It never throws at construction so the application can start, explain why a
 * feature is unavailable, and keep local-only features running. Every action
 * that could touch the OS, secrets, or a subprocess refuses with a reason.
 */
function createUnsupportedPlatform({
  id = UNKNOWN_PLATFORM_ID,
  rawId = id,
  app = null,
  home = '',
  reason = '',
} = {}) {
  const platformId = id === UNKNOWN_PLATFORM_ID ? UNKNOWN_PLATFORM_ID : id;
  const detail = reason || `No platform adapter is implemented for "${rawId}".`;

  function readPath(name) {
    if (!app || typeof app.getPath !== 'function') return '';
    try {
      const value = app.getPath(name);
      return typeof value === 'string' ? value : '';
    } catch (_) {
      return '';
    }
  }

  const userDataPath = readPath('userData');

  return Object.freeze({
    id: platformId,
    supported: false,
    reason: detail,
    capabilities: createCapabilities({}),
    paths: Object.freeze({
      userData: userDataPath,
      cache: userDataPath ? path.join(userDataPath, 'cache') : '',
      logs: userDataPath ? path.join(userDataPath, 'logs') : '',
      temp: readPath('temp'),
      home: typeof home === 'string' ? home : '',
      downloads: readPath('downloads'),
      documents: readPath('documents'),
    }),
    shell: Object.freeze({
      kind: 'sh',
      executable: '',
      async run() {
        throw new Error(detail);
      },
      launch() {
        throw new Error(detail);
      },
    }),
    processes: Object.freeze({
      async list() {
        throw new Error(detail);
      },
      async killTree() {
        throw new Error(detail);
      },
      async terminate() {
        throw new Error(detail);
      },
      async killByName() {
        throw new Error(detail);
      },
      terminateChild() {
        return false;
      },
      isProtected() {
        return true;
      },
    }),
    apps: Object.freeze({
      isAllowed() {
        return false;
      },
      async open() {
        return { ok: false, error: detail };
      },
      async openUrl() {
        return { ok: false, error: detail };
      },
    }),
    autostart: Object.freeze({
      supported: false,
      readStatus: () => ({ enabled: false, reason: detail, raw: {} }),
      async set() {
        return { ok: false, reason: detail };
      },
      async get() {
        return { enabled: false, reason: detail };
      },
    }),
    binaries: Object.freeze({
      resolve() {
        return null;
      },
      async verify() {
        return { ok: false, missing: [], error: detail };
      },
    }),
    secrets: Object.freeze({
      available() {
        return false;
      },
      backend() {
        return 'unavailable';
      },
      encrypt() {
        throw new Error(detail);
      },
      decrypt() {
        throw new Error(detail);
      },
    }),
    desktop: Object.freeze({
      setAppId() {},
      async openPath() {
        throw new Error(detail);
      },
      reveal() {},
      notify() {},
    }),
  });
}

module.exports = { createUnsupportedPlatform };
