'use strict';

const fs = require('fs');
const path = require('path');

const {
  CorruptStoreError,
  createWriteQueue,
  quarantineCorruptFile,
  readJsonStrict,
  writeJsonAtomic,
} = require('../storage/atomic-json-store');

const VAULT_VERSION = 1;
const MAX_SECRET_BYTES = 64 * 1024;

function assertIntegrationName(name) {
  if (typeof name !== 'string' || !/^[a-z][a-z0-9_-]{1,40}$/.test(name)) {
    throw new Error('Invalid integration name for secret storage');
  }
}

class SecretVault {
  constructor({ filePath, encrypt, decrypt, now = Date.now } = {}) {
    if (typeof filePath !== 'string' || !filePath.trim()) {
      throw new Error('SecretVault requires filePath');
    }
    if (typeof encrypt !== 'function' || typeof decrypt !== 'function') {
      throw new Error('SecretVault requires encrypt and decrypt functions');
    }
    this.filePath = filePath;
    this.encrypt = encrypt;
    this.decrypt = decrypt;
    this.now = now;
    this.state = null;
    this.ready = null;
    this._enqueue = createWriteQueue();
  }

  async init() {
    if (!this.ready) {
      this.ready = (async () => {
        await fs.promises.mkdir(path.dirname(this.filePath), { recursive: true });
        let loaded;
        try {
          loaded = await readJsonStrict(this.filePath);
        } catch (error) {
          if (error instanceof CorruptStoreError) {
            const quarantinePath = await quarantineCorruptFile(this.filePath, this.now());
            throw new CorruptStoreError('Secret vault is corrupt; refusing to overwrite stored secrets', {
              filePath: this.filePath,
              quarantinePath,
              cause: error,
            });
          }
          throw error;
        }

        if (!loaded.exists) {
          this.state = { version: VAULT_VERSION, secrets: {} };
          await this._persist(this.state);
          return this.list();
        }

        const raw = loaded.data;
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)
          || raw.version !== VAULT_VERSION
          || !raw.secrets || typeof raw.secrets !== 'object' || Array.isArray(raw.secrets)) {
          const quarantinePath = await quarantineCorruptFile(this.filePath, this.now());
          throw new CorruptStoreError('Secret vault has invalid schema; refusing to overwrite', {
            filePath: this.filePath,
            quarantinePath,
          });
        }

        const secrets = {};
        for (const [name, entry] of Object.entries(raw.secrets)) {
          if (entry && typeof entry.ciphertext === 'string' && /^[a-z][a-z0-9_-]{1,40}$/.test(name)) {
            secrets[name] = entry;
          }
        }
        this.state = { version: VAULT_VERSION, secrets };
        return this.list();
      })().catch(error => {
        this.ready = null;
        throw error;
      });
    }
    return this.ready;
  }

  async _ensure() {
    if (!this.state) await this.init();
  }

  async _persist(state) {
    await writeJsonAtomic(this.filePath, state, { mode: 0o600 });
  }

  async set(integration, secret) {
    assertIntegrationName(integration);
    if (typeof secret !== 'string' || !secret) throw new Error('Secret must be a non-empty string');
    if (Buffer.byteLength(secret, 'utf8') > MAX_SECRET_BYTES) throw new Error('Secret is too large');
    return this._enqueue(async () => {
      await this._ensure();
      const encrypted = await this.encrypt(secret);
      if (!Buffer.isBuffer(encrypted) && !(encrypted instanceof Uint8Array)) {
        throw new Error('Encryptor must return a Buffer');
      }
      const ciphertext = Buffer.from(encrypted).toString('base64');
      const draft = structuredClone(this.state);
      draft.secrets[integration] = {
        ciphertext,
        updatedAt: new Date(this.now()).toISOString(),
      };
      await this._persist(draft);
      this.state = draft;
      return { integration, updatedAt: draft.secrets[integration].updatedAt };
    });
  }

  async get(integration) {
    assertIntegrationName(integration);
    await this._ensure();
    const entry = this.state.secrets[integration];
    if (!entry) return null;
    const decrypted = await this.decrypt(Buffer.from(entry.ciphertext, 'base64'));
    if (Buffer.isBuffer(decrypted)) return decrypted.toString('utf8');
    return String(decrypted);
  }

  async delete(integration) {
    assertIntegrationName(integration);
    return this._enqueue(async () => {
      await this._ensure();
      const draft = structuredClone(this.state);
      const existed = Boolean(draft.secrets[integration]);
      delete draft.secrets[integration];
      await this._persist(draft);
      this.state = draft;
      return { deleted: existed };
    });
  }

  async list() {
    await this._ensure();
    return Object.entries(this.state.secrets).map(([integration, entry]) => ({
      integration,
      updatedAt: entry.updatedAt || null,
    }));
  }
}

module.exports = { SecretVault, VAULT_VERSION };
