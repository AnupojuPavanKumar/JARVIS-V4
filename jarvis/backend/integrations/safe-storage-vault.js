'use strict';

const { SecretVault } = require('../../core/integrations/secret-vault');
const { inspectSafeStorage } = require('../../platform/secrets');

function createSafeStorageVault({ safeStorage, filePath, platformId } = {}) {
  if (typeof filePath !== 'string' || !filePath.trim()) {
    throw new Error('A vault file path is required');
  }
  function assertUsable() {
    const status = inspectSafeStorage({ safeStorage, platformId });
    if (!status.ok) {
      throw new Error(status.reason || 'OS-backed secret encryption is unavailable');
    }
    if (typeof safeStorage.encryptString !== 'function' || typeof safeStorage.decryptString !== 'function') {
      throw new Error('safeStorage encrypt/decrypt methods are unavailable');
    }
    return status;
  }

  const initial = assertUsable();
  const vault = new SecretVault({
    filePath,
    encrypt: value => {
      assertUsable();
      return safeStorage.encryptString(value);
    },
    decrypt: buffer => {
      assertUsable();
      return safeStorage.decryptString(buffer);
    },
  });
  vault.backend = initial.label || initial.backend;
  return vault;
}

module.exports = { createSafeStorageVault };
