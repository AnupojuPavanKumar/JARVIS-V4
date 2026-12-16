'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

class CorruptStoreError extends Error {
  constructor(message, { filePath = null, quarantinePath = null, cause = null } = {}) {
    super(message);
    this.name = 'CorruptStoreError';
    this.code = 'CORRUPT_STORE';
    this.filePath = filePath;
    this.quarantinePath = quarantinePath;
    if (cause) this.cause = cause;
  }
}

async function readJsonStrict(filePath) {
  let text;
  try {
    text = await fs.promises.readFile(filePath, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      return { exists: false, data: null };
    }
    throw error;
  }

  try {
    return { exists: true, data: JSON.parse(text) };
  } catch (error) {
    throw new CorruptStoreError(`Corrupt JSON in ${path.basename(filePath)}: ${error.message}`, {
      filePath,
      cause: error,
    });
  }
}

async function quarantineCorruptFile(filePath, stamp = Date.now()) {
  const quarantinePath = `${filePath}.corrupt-${stamp}-${crypto.randomBytes(3).toString('hex')}`;
  try {
    await fs.promises.copyFile(filePath, quarantinePath);
    return quarantinePath;
  } catch (_) {
    return null;
  }
}

async function writeJsonAtomic(filePath, value, { mode = 0o600 } = {}) {
  const dir = path.dirname(filePath);
  await fs.promises.mkdir(dir, { recursive: true });
  const json = `${JSON.stringify(value, null, 2)}\n`;
  const tempPath = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  let handle = null;
  try {
    handle = await fs.promises.open(tempPath, 'w', mode);
    await handle.writeFile(json, 'utf8');
    await handle.sync();
    await handle.close();
    handle = null;

    let lastError = null;
    for (let attempt = 0; attempt < 6; attempt += 1) {
      try {
        await fs.promises.rename(tempPath, filePath);
        lastError = null;
        break;
      } catch (error) {
        lastError = error;
        if (!['EPERM', 'EBUSY', 'EACCES'].includes(error.code) || attempt === 5) {
          throw error;
        }
        await new Promise(resolve => setTimeout(resolve, 10 * (2 ** attempt)));
      }
    }
    if (lastError) throw lastError;
  } finally {
    if (handle) {
      try { await handle.close(); } catch (_) {}
    }
    try { await fs.promises.unlink(tempPath); } catch (_) {}
  }
}

function createWriteQueue() {
  let chain = Promise.resolve();
  return function enqueue(fn) {
    const run = chain.then(() => fn());
    chain = run.catch(() => {});
    return run;
  };
}

module.exports = {
  CorruptStoreError,
  createWriteQueue,
  quarantineCorruptFile,
  readJsonStrict,
  writeJsonAtomic,
};
