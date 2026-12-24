'use strict';

/**
 * Per-account OAuth token vault and lifecycle manager (`E2-03`).
 *
 * Security invariants:
 * - No Electron imports and no direct `process.env` reads.
 * - Refresh tokens are persisted only through the injected encrypted `vault`
 *   (in production, `createSafeStorageVault`, which enforces `safeStorage`,
 *   rejects `basic_text`, and re-checks on every encrypt/decrypt).
 * - Access tokens live in memory only and are never written to disk.
 * - Concurrent refreshes per account share one in-flight request (single-flight).
 * - A generation counter discards stale in-flight refreshes if revoke/delete
 *   runs concurrently.
 * - Zero tokens appear in status output, errors, or audit events.
 */

const { GOOGLE_TOKEN_ENDPOINT } = require('./google-auth');

const GOOGLE_REVOKE_ENDPOINT = 'https://oauth2.googleapis.com/revoke';
const RECORD_VERSION = 1;
const ACCOUNT_ID_RE = /^[a-z][a-z0-9_-]{1,34}$/; // keeps `acct_${id}` within SecretVault's 41-char limit
const REFRESH_TIMEOUT_MS = 15 * 1000;
const REVOKE_TIMEOUT_MS = 10 * 1000;
const DEFAULT_SKEW_MS = 60 * 1000;
const SAFE_ERROR_RE = /^[a-z0-9_.-]{1,64}$/i;

function assertAccountId(accountId) {
  if (typeof accountId !== 'string' || !ACCOUNT_ID_RE.test(accountId)) {
    throw new TypeError('Invalid connector accountId');
  }
  return accountId;
}

function vaultKeyFor(accountId) {
  return `acct_${assertAccountId(accountId)}`;
}

function sanitizeErrorCode(raw) {
  if (typeof raw !== 'string') return 'unknown_error';
  const trimmed = raw.trim();
  return SAFE_ERROR_RE.test(trimmed) ? trimmed : 'unknown_error';
}

function positiveExpiryMs(expiresIn, nowMs) {
  if (typeof expiresIn !== 'number' || !Number.isFinite(expiresIn) || expiresIn <= 0) {
    return null;
  }
  return nowMs + expiresIn * 1000;
}

function safeAudit(audit, action, detail, verdict) {
  try {
    if (typeof audit === 'function') audit(action, detail, verdict);
  } catch {
    // Auditing must never throw or leak secrets.
  }
}

async function postFormWithJson(url, params, { fetchImpl, timeoutMs }) {
  if (typeof fetchImpl !== 'function') {
    throw new TypeError('A fetch implementation is required');
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  if (typeof timer.unref === 'function') timer.unref();
  try {
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: new URLSearchParams(params).toString(),
      redirect: 'error',
      signal: controller.signal,
    });
    let payload = null;
    try {
      payload = await response.json();
    } catch (error) {
      if (controller.signal.aborted) throw error;
      payload = null;
    }
    return { response, payload };
  } finally {
    clearTimeout(timer);
  }
}

class TokenVault {
  constructor({
    vault,
    fetchImpl = globalThis.fetch,
    clock = Date.now,
    audit = () => {},
    deleteLocalData = async () => ({ summariesDeleted: 0, cacheDeleted: 0 }),
  } = {}) {
    if (!vault
      || typeof vault.get !== 'function'
      || typeof vault.set !== 'function'
      || typeof vault.delete !== 'function') {
      throw new TypeError('TokenVault requires an encrypted vault (get/set/delete)');
    }
    if (typeof clock !== 'function') {
      throw new TypeError('TokenVault requires a clock function');
    }
    if (typeof deleteLocalData !== 'function') {
      throw new TypeError('TokenVault deleteLocalData must be a function');
    }
    this.vault = vault;
    this.fetchImpl = fetchImpl;
    this.clock = clock;
    this.audit = audit;
    this.deleteLocalData = deleteLocalData;
    this._accessTokens = new Map();
    this._inFlightRefresh = new Map();
    this._generations = new Map();
    this._clearedGen = new Map();
    this._writeQueues = new Map();
  }

  _enqueueWrite(accountId, task) {
    const previous = this._writeQueues.get(accountId) || Promise.resolve();
    const run = previous.then(task, task);
    const tail = run.catch(() => {});
    this._writeQueues.set(accountId, tail);
    return run.finally(() => {
      if (this._writeQueues.get(accountId) === tail) {
        this._writeQueues.delete(accountId);
      }
    });
  }

  _gen(accountId) {
    return this._generations.get(accountId) || 0;
  }

  _bumpGen(accountId, { cleared = false } = {}) {
    const next = this._gen(accountId) + 1;
    this._generations.set(accountId, next);
    if (cleared) this._clearedGen.set(accountId, next);
    return next;
  }

  async _readRecord(accountId) {
    const raw = await this.vault.get(vaultKeyFor(accountId));
    if (!raw) return null;
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error('Stored token record is corrupt');
    }
    if (!parsed
      || parsed.version !== RECORD_VERSION
      || typeof parsed.refreshToken !== 'string'
      || !parsed.refreshToken
      || typeof parsed.clientId !== 'string'
      || !parsed.clientId
      || (parsed.scopes !== undefined
        && (!Array.isArray(parsed.scopes) || !parsed.scopes.every(scope => typeof scope === 'string')))) {
      throw new Error('Stored token record has an invalid schema');
    }
    return {
      ...parsed,
      scopes: Array.isArray(parsed.scopes) ? parsed.scopes : [],
    };
  }

  async saveTokens(accountId, {
    clientId,
    accessToken,
    refreshToken,
    expiresIn = null,
    scopes = [],
  } = {}) {
    assertAccountId(accountId);
    if (typeof clientId !== 'string' || !clientId.trim()) {
      throw new TypeError('clientId is required to store connector tokens');
    }
    if (typeof accessToken !== 'string' || !accessToken) {
      throw new TypeError('accessToken is required');
    }
    if (typeof refreshToken !== 'string' || !refreshToken) {
      throw new TypeError('refreshToken is required');
    }
    const cleanScopes = Array.isArray(scopes)
      ? scopes.filter(scope => typeof scope === 'string' && scope.trim())
      : [];
    const nowMs = this.clock();
    const saveGen = this._bumpGen(accountId);

    // Persist only refresh token + metadata; access tokens stay in memory only.
    const record = {
      version: RECORD_VERSION,
      clientId: clientId.trim(),
      refreshToken,
      scopes: cleanScopes,
      updatedAt: new Date(nowMs).toISOString(),
    };
    await this._enqueueWrite(accountId, async () => {
      if (this._gen(accountId) !== saveGen) {
        throw new Error('Account tokens changed while saving');
      }
      await this.vault.set(vaultKeyFor(accountId), JSON.stringify(record));
      if (this._gen(accountId) !== saveGen) {
        if (this._clearedGen.get(accountId) === this._gen(accountId)) {
          await this.vault.delete(vaultKeyFor(accountId));
        }
        throw new Error('Account tokens changed while saving');
      }
      this._accessTokens.set(accountId, {
        accessToken,
        expiresAt: positiveExpiryMs(expiresIn, nowMs),
        scopes: cleanScopes,
      });
    });
    safeAudit(this.audit, 'TOKEN_STORE', `account=${accountId} scopes=${cleanScopes.length}`, 'ALLOWED');
    return this.getRedactedStatus(accountId);
  }

  async getAccessToken(accountId, { forceRefresh = false, skewMs = DEFAULT_SKEW_MS } = {}) {
    assertAccountId(accountId);
    const cached = this._accessTokens.get(accountId);
    const nowMs = this.clock();
    if (!forceRefresh && cached) {
      if (cached.expiresAt === null || cached.expiresAt > nowMs + skewMs) {
        return cached.accessToken;
      }
    }

    if (this._inFlightRefresh.has(accountId)) {
      return this._inFlightRefresh.get(accountId);
    }

    const startGen = this._gen(accountId);
    if (this._clearedGen.get(accountId) === startGen) {
      throw new Error(`Account "${accountId}" has been revoked or deleted`);
    }
    const refreshPromise = (async () => {
      const record = await this._readRecord(accountId);
      if (!record) {
        throw new Error(`No refresh token stored for account "${accountId}"`);
      }

      let response;
      let payload;
      try {
        ({ response, payload } = await postFormWithJson(GOOGLE_TOKEN_ENDPOINT, {
          client_id: record.clientId,
          refresh_token: record.refreshToken,
          grant_type: 'refresh_token',
        }, { fetchImpl: this.fetchImpl, timeoutMs: REFRESH_TIMEOUT_MS }));
      } catch {
        safeAudit(this.audit, 'TOKEN_REFRESH', `account=${accountId} code=network-error`, 'ERROR');
        throw new Error('Token refresh failed due to a network or timeout error');
      }

      if (this._gen(accountId) !== startGen) {
        safeAudit(this.audit, 'TOKEN_REFRESH', `account=${accountId} code=discarded-after-change`, 'DENY');
        throw new Error('Account was revoked, deleted, or re-authenticated during token refresh');
      }

      if (!response.ok) {
        const errCode = sanitizeErrorCode(payload && payload.error);
        if (response.status === 400 || response.status === 401) {
          this._accessTokens.delete(accountId);
        }
        safeAudit(this.audit, 'TOKEN_REFRESH', `account=${accountId} status=${response.status} code=${errCode}`, 'DENY');
        throw new Error(`Token refresh failed (HTTP ${response.status}, ${errCode})`);
      }

      if (!payload || typeof payload.access_token !== 'string' || !payload.access_token) {
        safeAudit(this.audit, 'TOKEN_REFRESH', `account=${accountId} code=invalid-response`, 'ERROR');
        throw new Error('Token refresh response was missing access_token');
      }

      const refreshedAt = this.clock();
      const nextRefresh = typeof payload.refresh_token === 'string' && payload.refresh_token
        ? payload.refresh_token
        : record.refreshToken;
      await this._enqueueWrite(accountId, async () => {
        if (this._gen(accountId) !== startGen) {
          safeAudit(this.audit, 'TOKEN_REFRESH', `account=${accountId} code=discarded-after-change`, 'DENY');
          throw new Error('Account was revoked, deleted, or re-authenticated during token refresh');
        }
        if (nextRefresh !== record.refreshToken) {
          await this.vault.set(vaultKeyFor(accountId), JSON.stringify({
            ...record,
            refreshToken: nextRefresh,
            updatedAt: new Date(refreshedAt).toISOString(),
          }));
          if (this._gen(accountId) !== startGen) {
            // Only remove the rotated record if the latest operation is still a revoke/delete.
            if (this._clearedGen.get(accountId) === this._gen(accountId)) {
              await this.vault.delete(vaultKeyFor(accountId));
            }
            safeAudit(this.audit, 'TOKEN_REFRESH', `account=${accountId} code=discarded-after-change`, 'DENY');
            throw new Error('Account was revoked, deleted, or re-authenticated during token refresh');
          }
        }
        this._accessTokens.set(accountId, {
          accessToken: payload.access_token,
          expiresAt: positiveExpiryMs(payload.expires_in, refreshedAt),
          scopes: record.scopes,
        });
      });
      safeAudit(this.audit, 'TOKEN_REFRESH', `account=${accountId}`, 'ALLOWED');
      return payload.access_token;
    })();

    this._inFlightRefresh.set(accountId, refreshPromise);
    try {
      return await refreshPromise;
    } finally {
      if (this._inFlightRefresh.get(accountId) === refreshPromise) {
        this._inFlightRefresh.delete(accountId);
      }
    }
  }

  async revoke(accountId) {
    assertAccountId(accountId);
    const revokeGen = this._bumpGen(accountId, { cleared: true });
    const cached = this._accessTokens.get(accountId);
    // Drop the in-memory token before awaiting Google's HTTP revoke call.
    this._accessTokens.delete(accountId);
    let record = null;
    let readError = null;
    try {
      record = await this._readRecord(accountId);
    } catch {
      record = null;
      readError = 'Stored token record could not be read for remote revocation';
    }

    const tokenToRevoke = (record && record.refreshToken) || (cached && cached.accessToken) || null;
    let remoteRevoked = false;
    let remoteError = null;
    if (tokenToRevoke) {
      try {
        const { response } = await postFormWithJson(GOOGLE_REVOKE_ENDPOINT, {
          token: tokenToRevoke,
        }, { fetchImpl: this.fetchImpl, timeoutMs: REVOKE_TIMEOUT_MS });
        if (response.ok) {
          remoteRevoked = true;
        } else {
          remoteError = `Google revoke failed (HTTP ${response.status})`;
        }
      } catch {
        remoteError = 'Google revoke failed due to a network or timeout error';
      }
    } else if (readError) {
      remoteRevoked = false;
      remoteError = readError;
    } else {
      remoteRevoked = true;
    }

    // Clear local credentials only if no newer saveTokens() superseded this revoke.
    const localCleared = await this._enqueueWrite(accountId, async () => {
      if (this._gen(accountId) !== revokeGen) return false;
      this._accessTokens.delete(accountId);
      await this.vault.delete(vaultKeyFor(accountId));
      return true;
    });
    safeAudit(
      this.audit,
      'TOKEN_REVOKE',
      `account=${accountId} remoteRevoked=${remoteRevoked} localCleared=${localCleared}`,
      remoteRevoked ? 'ALLOWED' : 'WARN'
    );

    return remoteRevoked
      ? { ok: true, remoteRevoked: true, localCleared }
      : { ok: false, remoteRevoked: false, localCleared, error: remoteError };
  }

  async deleteAccount(accountId) {
    assertAccountId(accountId);
    const deleteGen = this._bumpGen(accountId, { cleared: true });
    this._accessTokens.delete(accountId);
    await this._enqueueWrite(accountId, async () => {
      if (this._gen(accountId) !== deleteGen) return;
      this._accessTokens.delete(accountId);
      await this.vault.delete(vaultKeyFor(accountId));
    });
    let cleanup;
    try {
      cleanup = await this.deleteLocalData(accountId);
    } catch (error) {
      safeAudit(this.audit, 'TOKEN_DELETE', `account=${accountId} code=local-cleanup-failed`, 'ERROR');
      return {
        ok: false,
        tokensDeleted: true,
        localDataDeleted: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
    safeAudit(this.audit, 'TOKEN_DELETE', `account=${accountId}`, 'ALLOWED');
    return {
      ok: true,
      tokensDeleted: true,
      localDataDeleted: true,
      cleanup: cleanup || null,
    };
  }

  async getRedactedStatus(accountId) {
    assertAccountId(accountId);
    const cached = this._accessTokens.get(accountId) || null;
    let record = null;
    try {
      record = await this._readRecord(accountId);
    } catch {
      record = null;
    }
    return Object.freeze({
      accountId,
      hasAccessToken: Boolean(cached && cached.accessToken),
      expiresAt: cached ? cached.expiresAt : null,
      hasRefreshToken: Boolean(record && record.refreshToken),
      scopes: Object.freeze(record ? record.scopes.slice() : []),
    });
  }
}

module.exports = {
  ACCOUNT_ID_RE,
  GOOGLE_REVOKE_ENDPOINT,
  TokenVault,
  vaultKeyFor,
};
