'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { appAssetPath } = require('./asar-paths');

const SHA256_RE = /^[0-9a-f]{64}$/;

const BUNDLED_BINARY_TABLE = Object.freeze({
  'win32-x64': Object.freeze({
    piper: Object.freeze(['bin', 'piper', 'piper', 'piper.exe']),
    whisper: Object.freeze(['bin', 'whisper', 'whisper-cli.exe']),
    'whisper-cli': Object.freeze(['bin', 'whisper', 'whisper-cli.exe']),
  }),
  'darwin-arm64': Object.freeze({
    piper: Object.freeze(['bin', 'piper', 'piper', 'piper']),
    whisper: Object.freeze(['bin', 'whisper', 'whisper-cli']),
    'whisper-cli': Object.freeze(['bin', 'whisper', 'whisper-cli']),
  }),
  'darwin-x64': Object.freeze({
    piper: Object.freeze(['bin', 'piper', 'piper', 'piper']),
    whisper: Object.freeze(['bin', 'whisper', 'whisper-cli']),
    'whisper-cli': Object.freeze(['bin', 'whisper', 'whisper-cli']),
  }),
  'linux-x64': Object.freeze({
    piper: Object.freeze(['bin', 'piper', 'piper', 'piper']),
    whisper: Object.freeze(['bin', 'whisper', 'whisper-cli']),
    'whisper-cli': Object.freeze(['bin', 'whisper', 'whisper-cli']),
  }),
});

function resolvePlatformArchKey(platformId = process.platform, arch = process.arch) {
  return `${platformId || 'unknown'}-${arch || 'unknown'}`;
}

function sidecarEnvironment(source = process.env, platformId = process.platform, executablePath = '') {
  const env = {};
  const pathImpl = platformId === 'win32' ? path.win32 : path.posix;
  const executableDir = executablePath ? pathImpl.dirname(executablePath) : '';
  if (platformId === 'win32') {
    const systemRoot = source.SystemRoot || source.WINDIR || 'C:\\Windows';
    env.SystemRoot = systemRoot;
    env.WINDIR = systemRoot;
    env.PATH = [
      executableDir,
      pathImpl.join(systemRoot, 'System32'),
      systemRoot,
    ].filter(Boolean).join(pathImpl.delimiter);
    if (source.TEMP) env.TEMP = source.TEMP;
    if (source.TMP) env.TMP = source.TMP;
    return env;
  }

  env.PATH = [executableDir, '/usr/local/bin', '/usr/bin', '/bin']
    .filter(Boolean)
    .join(pathImpl.delimiter);
  if (source.HOME) env.HOME = source.HOME;
  if (source.TMPDIR) env.TMPDIR = source.TMPDIR;
  return env;
}

function hashFile(filePath, fsImpl = fs, cryptoImpl = crypto) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error, digest) => {
      if (settled) return;
      settled = true;
      if (error) reject(error);
      else resolve(digest);
    };
    let stream;
    try {
      stream = fsImpl.createReadStream(filePath);
    } catch (error) {
      finish(error);
      return;
    }
    const hash = cryptoImpl.createHash('sha256');
    stream.on('error', error => finish(error));
    stream.on('data', chunk => hash.update(chunk));
    stream.on('end', () => finish(null, hash.digest('hex')));
  });
}

function resolveBundledAssetPath(app, segments) {
  if (!app || typeof app.getAppPath !== 'function') return '';
  const appPath = app.getAppPath();
  if (typeof appPath !== 'string' || appPath.length === 0) return '';
  return appAssetPath(appPath, segments);
}

/**
 * Resolve executables from PATH or bundled assets keyed by `${platform}-${arch}`.
 */
function createPathResolver({
  platformId = 'win32',
  arch = process.arch,
  app = null,
  env = process.env,
  fsImpl = fs,
  pathImpl = path,
  bundledTable = BUNDLED_BINARY_TABLE,
} = {}) {
  if (typeof platformId !== 'string' || !platformId) {
    throw new Error('createPathResolver requires a platform id');
  }
  if (typeof fsImpl.statSync !== 'function') {
    throw new Error('createPathResolver requires a synchronous filesystem');
  }

  const targetKey = resolvePlatformArchKey(platformId, arch);
  const bundledMap = bundledTable[targetKey] || null;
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

  function isRegularFile(candidate) {
    if (!candidate) return false;
    try {
      return fsImpl.statSync(candidate).isFile();
    } catch (_) {
      return false;
    }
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
      const rawName = name.trim();
      const key = rawName.toLowerCase();
      if (app && bundledMap && Object.prototype.hasOwnProperty.call(bundledMap, key)) {
        const candidate = resolveBundledAssetPath(app, bundledMap[key]);
        return isRegularFile(candidate) ? candidate : null;
      }
      for (const directory of directories()) {
        for (const extension of extensions) {
          const candidate = join(directory, `${rawName}${extension}`);
          if (isExecutable(candidate)) return candidate;
        }
      }
      return null;
    },
    async verify(manifest) {
      if (!manifest || manifest.unavailable === true) {
        return {
          ok: false,
          missing: [],
          invalid: [],
          error: (manifest && manifest.reason) || `No bundled binary manifest for ${targetKey}`,
        };
      }
      if (typeof manifest !== 'object' || !Array.isArray(manifest.files) || manifest.files.length === 0) {
        return { ok: false, missing: [], invalid: [], error: 'manifest must include a non-empty files array' };
      }

      const statFn = fsImpl.promises && typeof fsImpl.promises.stat === 'function'
        ? fsImpl.promises.stat
        : (async target => fsImpl.statSync(target));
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
        if (
          !Number.isSafeInteger(entry.bytes)
          || entry.bytes <= 0
          || typeof entry.sha256 !== 'string'
          || !SHA256_RE.test(entry.sha256)
        ) {
          invalid.push(entry.relativePath);
          continue;
        }

        const resolved = resolveBundledAssetPath(app, segments);
        if (!resolved) {
          missing.push(entry.relativePath);
          continue;
        }

        let stat;
        try {
          stat = await statFn(resolved);
        } catch (_) {
          missing.push(entry.relativePath);
          continue;
        }
        if (!stat.isFile()) {
          missing.push(entry.relativePath);
          continue;
        }
        if (stat.size !== entry.bytes) {
          invalid.push(entry.relativePath);
          continue;
        }
        let digest;
        try {
          digest = await hashFile(resolved, fsImpl);
        } catch (_) {
          invalid.push(entry.relativePath);
          continue;
        }
        if (digest !== entry.sha256) invalid.push(entry.relativePath);
      }

      if (missing.length > 0 || invalid.length > 0) {
        return { ok: false, missing, invalid };
      }
      return { ok: true };
    },
  });
}

module.exports = {
  BUNDLED_BINARY_TABLE,
  SHA256_RE,
  createPathResolver,
  hashFile,
  resolvePlatformArchKey,
  sidecarEnvironment,
};
