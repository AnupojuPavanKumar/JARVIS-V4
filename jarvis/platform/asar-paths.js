'use strict';

const path = require('node:path');

/**
 * Electron exposes packed files through Node's patched fs, but child processes
 * cannot open paths inside app.asar. Files that are explicitly unpacked live
 * beside the archive under app.asar.unpacked. This helper maps an asar path to
 * the unpacked path so native sidecars and skill subprocesses can execute it.
 */
function unpackedPath(value, sep = path.sep) {
  const input = String(value || '');
  const marker = `${sep}app.asar${sep}`;
  if (input.includes(marker)) {
    return input.replace(marker, `${sep}app.asar.unpacked${sep}`);
  }
  const escaped = sep.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return input.replace(
    new RegExp(`${escaped}app\\.asar$`),
    `${sep}app.asar.unpacked`
  );
}

/**
 * Resolve a bundled asset from the Electron app root. `app.getAppPath()` is the
 * project directory in development and resources/app.asar in a packaged build.
 */
function appAssetPath(appPath, ...segments) {
  if (typeof appPath !== 'string' || appPath.length === 0) return '';
  const pathImpl = appPath.startsWith('/') && !appPath.startsWith('//')
    ? path.posix
    : (/^[A-Za-z]:\\/.test(appPath) ? path.win32 : path);
  const parts = segments
    .flat()
    .filter(part => typeof part === 'string' && part.length > 0);
  if (parts.length === 0) return unpackedPath(pathImpl.resolve(appPath), pathImpl.sep);
  return unpackedPath(pathImpl.join(appPath, ...parts), pathImpl.sep);
}

module.exports = { unpackedPath, appAssetPath };
