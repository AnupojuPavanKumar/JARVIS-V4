'use strict';

const os = require('node:os');

const {
  PLATFORM_IDS,
  UNKNOWN_PLATFORM_ID,
  assertPlatformAdapter,
} = require('./contract');
const { createWin32Platform } = require('./adapters/win32');
const { createUnsupportedPlatform } = require('./adapters/unsupported');

/**
 * Determine the platform from the injected process handle. The os handle is a
 * fallback for tests and for unusual runtimes that do not expose
 * `process.platform`.
 */
function detectPlatformId(processHandle, osHandle) {
  const fromProcess = processHandle && typeof processHandle.platform === 'string'
    ? processHandle.platform
    : '';
  if (PLATFORM_IDS.includes(fromProcess)) return fromProcess;

  const fromOs = osHandle && typeof osHandle.platform === 'function'
    ? osHandle.platform()
    : '';
  if (PLATFORM_IDS.includes(fromOs)) return fromOs;

  return UNKNOWN_PLATFORM_ID;
}

function readHome(osHandle) {
  if (!osHandle || typeof osHandle.homedir !== 'function') return '';
  try {
    const value = osHandle.homedir();
    return typeof value === 'string' ? value : '';
  } catch (_) {
    return '';
  }
}

/**
 * Build the platform adapter for the current runtime.
 *
 * Only `win32` has an implementation today. Every other OS receives a
 * fail-closed adapter so the application starts, reports the limitation, and
 * keeps local-only features available. Later cards add darwin and linux
 * adapters behind the same contract.
 */
function createPlatform({
  app = null,
  process: processHandle = process,
  os: osHandle = os,
  safeStorage = null,
  shell = null,
  Notification = null,
  spawn = null,
} = {}) {
  const id = detectPlatformId(processHandle, osHandle);

  if (id === 'win32') {
    if (!app) {
      throw new Error('createPlatform requires an Electron app handle on win32');
    }
    return assertPlatformAdapter(createWin32Platform({
      app,
      process: processHandle,
      os: osHandle,
      safeStorage,
      shell,
      Notification,
      ...(spawn ? { spawn } : {}),
    }));
  }

  const rawId = processHandle && typeof processHandle.platform === 'string'
    ? processHandle.platform
    : (osHandle && typeof osHandle.platform === 'function' ? osHandle.platform() : 'unknown');

  return assertPlatformAdapter(createUnsupportedPlatform({
    id,
    rawId,
    app,
    home: readHome(osHandle),
    reason: `No platform adapter is implemented for "${rawId}". JARVIS remains local-only on this platform until its adapter lands.`,
  }));
}

module.exports = {
  createPlatform,
  detectPlatformId,
};
