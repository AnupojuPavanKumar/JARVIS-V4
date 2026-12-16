'use strict';

const fs = require('node:fs');
const path = require('node:path');

/**
 * Resolve an executable from PATH without invoking a shell.
 *
 * This is the shared fallback for platforms whose full adapter has not landed
 * yet. Bundled-asset resolution remains adapter-specific until E0-05 unifies
 * it in `binaries.resolve`.
 */
function createPathResolver({
  platformId = 'win32',
  env = process.env,
  fsImpl = fs,
  pathImpl = path,
} = {}) {
  if (typeof platformId !== 'string' || !platformId) {
    throw new Error('createPathResolver requires a platform id');
  }
  if (typeof fsImpl.statSync !== 'function') {
    throw new Error('createPathResolver requires a synchronous filesystem');
  }

  const delimiter = platformId === 'win32' ? ';' : ':';
  const extensions = platformId === 'win32'
    ? ['.exe', '.cmd', '.bat', '']
    : [''];
  const join = platformId === 'win32'
    ? (pathImpl.win32 ? pathImpl.win32.join : pathImpl.join)
    : (pathImpl.posix ? pathImpl.posix.join : pathImpl.join);

  function directories() {
    const raw = (env && (env.PATH || env.Path || env.path)) || '';
    return String(raw).split(delimiter).filter(Boolean);
  }

  function isExecutable(candidate) {
    try {
      const stat = fsImpl.statSync(candidate);
      if (!stat.isFile()) return false;
      if (platformId !== 'win32' && typeof fsImpl.accessSync === 'function') {
        fsImpl.accessSync(candidate, fs.constants.X_OK);
      }
      return true;
    } catch (_) {
      return false;
    }
  }

  return Object.freeze({
    resolve(name) {
      if (typeof name !== 'string' || !name.trim()) return null;
      if (name.includes('/') || name.includes('\\')) return null;
      for (const directory of directories()) {
        for (const extension of extensions) {
          const candidate = join(directory, `${name}${extension}`);
          if (isExecutable(candidate)) return candidate;
        }
      }
      return null;
    },
  });
}

module.exports = { createPathResolver };
