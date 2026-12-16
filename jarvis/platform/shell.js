'use strict';

const { spawn: defaultSpawn } = require('node:child_process');

const {
  normalizeMaxOutput,
  normalizeTimeout,
  spawnCollect,
  validateInvocation,
} = require('./exec');

function normalizeStdio(value) {
  if (value === undefined || value === null) return ['ignore', 'pipe', 'pipe'];
  if (!Array.isArray(value) || value.length !== 3) {
    throw new TypeError('stdio must be a three-entry array');
  }
  return value;
}

/**
 * Build the argv-only shell surface.
 *
 * `run` is for bounded commands whose output is collected. `launch` is for
 * long-lived children (Ollama, Piper) that the caller keeps a handle to and
 * terminates through the process adapter. Neither path accepts a shell string.
 */
function createShell({
  kind,
  executable,
  spawn = defaultSpawn,
  platformId = 'win32',
  terminate = null,
} = {}) {
  if (typeof kind !== 'string' || kind.length === 0) {
    throw new Error('createShell requires a shell kind');
  }
  if (typeof executable !== 'string') {
    throw new Error('createShell requires an executable name');
  }
  if (typeof spawn !== 'function') {
    throw new Error('createShell requires a spawn function');
  }

  const detached = platformId !== 'win32';

  return Object.freeze({
    kind,
    executable,
    async run(file, args, options = {}) {
      validateInvocation(file, args, options);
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
        detached,
        terminate,
      });
    },
    launch(file, args, options = {}) {
      validateInvocation(file, args, options);
      const record = options || {};
      const cwd = typeof record.cwd === 'string' && record.cwd.length > 0 ? record.cwd : undefined;
      const env = record.env && typeof record.env === 'object' && !Array.isArray(record.env)
        ? record.env
        : undefined;
      return spawn(file, args, {
        cwd,
        env,
        shell: false,
        windowsHide: true,
        detached,
        stdio: normalizeStdio(record.stdio),
      });
    },
  });
}

module.exports = { createShell };
