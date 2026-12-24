'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createSafeStorageVault } = require('../backend/integrations/safe-storage-vault');
const { GOOGLE_TOKEN_ENDPOINT } = require('../core/connectors/google-auth');
const { GOOGLE_REVOKE_ENDPOINT, TokenVault, vaultKeyFor } = require('../core/connectors/token-vault');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-token-vault-'));
}

function makeFakeSafeStorage({ backend = 'dpapi' } = {}) {
  return {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => backend,
    encryptString: value => Buffer.from(`enc:${Buffer.from(value, 'utf8').toString('base64')}`, 'utf8'),
    decryptString: buffer => {
      const text = buffer.toString('utf8');
      if (!text.startsWith('enc:')) throw new Error('bad ciphertext');
      return Buffer.from(text.slice(4), 'base64').toString('utf8');
    },
  };
}

test('E2-03 stores only encrypted refresh token on disk, keeps access token in memory, and redacts status/audit', async t => {
  const dir = tempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const vaultPath = path.join(dir, 'tokens.json');
  const underlying = createSafeStorageVault({
    safeStorage: makeFakeSafeStorage(),
    platformId: 'win32',
    filePath: vaultPath,
  });
  await underlying.init();

  const audits = [];
  let nowMs = 1_700_000_000_000;
  const tokens = new TokenVault({
    vault: underlying,
    clock: () => nowMs,
    audit: (action, detail, verdict) => audits.push({ action, detail, verdict }),
  });

  const status = await tokens.saveTokens('gmail_primary', {
    clientId: 'client-1',
    accessToken: 'secret-access-token',
    refreshToken: 'secret-refresh-token',
    expiresIn: 3600,
    scopes: ['openid', 'gmail.readonly'],
  });
  assert.equal(status.hasAccessToken, true);
  assert.equal(status.hasRefreshToken, true);
  assert.equal(status.expiresAt, nowMs + 3600 * 1000);
  assert.deepEqual(status.scopes, ['openid', 'gmail.readonly']);

  const diskText = fs.readFileSync(vaultPath, 'utf8');
  assert.equal(diskText.includes('secret-access-token'), false);
  assert.equal(diskText.includes('secret-refresh-token'), false);

  const decrypted = await underlying.get(vaultKeyFor('gmail_primary'));
  assert.equal(decrypted.includes('secret-access-token'), false);
  assert.equal(decrypted.includes('secret-refresh-token'), true);

  assert.equal(await tokens.getAccessToken('gmail_primary'), 'secret-access-token');
  const blob = JSON.stringify({ status, audits });
  assert.equal(blob.includes('secret-access-token'), false);
  assert.equal(blob.includes('secret-refresh-token'), false);
  await assert.rejects(() => tokens.getAccessToken('BAD ID'), /Invalid connector accountId/);
});

test('E2-03 single-flight refresh shares one HTTP call across concurrent callers and rotates refresh token', async t => {
  const dir = tempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const underlying = createSafeStorageVault({
    safeStorage: makeFakeSafeStorage(),
    platformId: 'win32',
    filePath: path.join(dir, 'tokens.json'),
  });
  await underlying.init();

  let nowMs = 1_700_000_000_000;
  let fetchCalls = 0;
  let releaseRefresh;
  const tokens = new TokenVault({
    vault: underlying,
    clock: () => nowMs,
    fetchImpl: async (url, init) => {
      fetchCalls += 1;
      assert.equal(url, GOOGLE_TOKEN_ENDPOINT);
      assert.equal(init.redirect, 'error');
      const params = new URLSearchParams(init.body);
      assert.equal(params.get('grant_type'), 'refresh_token');
      assert.equal(params.get('refresh_token'), 'rt-old');
      await new Promise(resolve => { releaseRefresh = resolve; });
      return {
        ok: true,
        status: 200,
        async json() {
          return { access_token: 'at-new', refresh_token: 'rt-rotated', expires_in: 1800 };
        },
      };
    },
  });

  await tokens.saveTokens('work', {
    clientId: 'client-1',
    accessToken: 'at-old',
    refreshToken: 'rt-old',
    expiresIn: 10,
    scopes: ['calendar.readonly'],
  });
  // Advance past expiry so refresh triggers.
  nowMs += 20 * 1000;

  const p1 = tokens.getAccessToken('work');
  const p2 = tokens.getAccessToken('work');
  const p3 = tokens.getAccessToken('work');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(fetchCalls, 1);
  releaseRefresh();

  const results = await Promise.all([p1, p2, p3]);
  assert.deepEqual(results, ['at-new', 'at-new', 'at-new']);
  const stored = JSON.parse(await underlying.get(vaultKeyFor('work')));
  assert.equal(stored.refreshToken, 'rt-rotated');
});

test('E2-03 revoke clears local state even on remote failure, and delete removes tokens, summaries, and cache', async t => {
  const dir = tempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const underlying = createSafeStorageVault({
    safeStorage: makeFakeSafeStorage(),
    platformId: 'win32',
    filePath: path.join(dir, 'tokens.json'),
  });
  await underlying.init();

  const summaries = new Map([['acct1', ['sum-1']]]);
  const cache = new Map([['acct1', ['cache-1']]]);
  const revokedUrls = [];
  let shouldFailRevoke = true;

  const tokens = new TokenVault({
    vault: underlying,
    fetchImpl: async (url, init) => {
      revokedUrls.push({ url, body: init.body, redirect: init.redirect });
      if (shouldFailRevoke) return { ok: false, status: 503, async json() { return {}; } };
      return { ok: true, status: 200, async json() { return {}; } };
    },
    deleteLocalData: async accountId => {
      const summariesDeleted = (summaries.get(accountId) || []).length;
      const cacheDeleted = (cache.get(accountId) || []).length;
      summaries.delete(accountId);
      cache.delete(accountId);
      return { summariesDeleted, cacheDeleted };
    },
  });

  await tokens.saveTokens('acct1', {
    clientId: 'c1',
    accessToken: 'at-1',
    refreshToken: 'rt-1',
    expiresIn: 3600,
  });

  const failedRevoke = await tokens.revoke('acct1');
  assert.equal(failedRevoke.ok, false);
  assert.equal(failedRevoke.remoteRevoked, false);
  assert.equal(failedRevoke.localCleared, true);
  assert.equal(revokedUrls[0].url, GOOGLE_REVOKE_ENDPOINT);
  assert.equal(revokedUrls[0].redirect, 'error');
  assert.equal(await underlying.get(vaultKeyFor('acct1')), null);
  assert.equal((await tokens.getRedactedStatus('acct1')).hasAccessToken, false);

  shouldFailRevoke = false;
  await tokens.saveTokens('acct1', {
    clientId: 'c1',
    accessToken: 'at-2',
    refreshToken: 'rt-2',
    expiresIn: 3600,
  });
  assert.equal((await tokens.revoke('acct1')).ok, true);

  await tokens.saveTokens('acct1', {
    clientId: 'c1',
    accessToken: 'at-3',
    refreshToken: 'rt-3',
    expiresIn: 3600,
  });
  const deleted = await tokens.deleteAccount('acct1');
  assert.equal(deleted.ok, true);
  assert.equal(deleted.tokensDeleted, true);
  assert.equal(deleted.localDataDeleted, true);
  assert.deepEqual(deleted.cleanup, { summariesDeleted: 1, cacheDeleted: 1 });
  assert.equal(summaries.has('acct1'), false);
  assert.equal(cache.has('acct1'), false);
  assert.equal(await underlying.get(vaultKeyFor('acct1')), null);
});

test('E2-03 mid-flight revoke discards stale refreshed tokens and basic_text vault is rejected', async t => {
  const dir = tempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  assert.throws(
    () => createSafeStorageVault({
      safeStorage: makeFakeSafeStorage({ backend: 'basic_text' }),
      platformId: 'linux',
      filePath: path.join(dir, 'weak.json'),
    }),
    /basic_text/i
  );

  const underlying = createSafeStorageVault({
    safeStorage: makeFakeSafeStorage(),
    platformId: 'win32',
    filePath: path.join(dir, 'tokens.json'),
  });
  await underlying.init();

  let releaseRefresh;
  const tokens = new TokenVault({
    vault: underlying,
    fetchImpl: async url => {
      if (url === GOOGLE_REVOKE_ENDPOINT) return { ok: true, status: 200, async json() { return {}; } };
      await new Promise(resolve => { releaseRefresh = resolve; });
      return { ok: true, status: 200, async json() { return { access_token: 'stale-at', refresh_token: 'stale-rt', expires_in: 3600 }; } };
    },
  });
  await tokens.saveTokens('race_acct', {
    clientId: 'c1',
    accessToken: 'at-0',
    refreshToken: 'rt-0',
    expiresIn: 3600,
  });

  const pendingRefresh = tokens.getAccessToken('race_acct', { forceRefresh: true });
  await new Promise(resolve => setImmediate(resolve));
  await tokens.revoke('race_acct');
  releaseRefresh();

  await assert.rejects(() => pendingRefresh, /revoked, deleted, or re-authenticated/i);
  assert.equal(await underlying.get(vaultKeyFor('race_acct')), null);
  assert.equal((await tokens.getRedactedStatus('race_acct')).hasAccessToken, false);
});

test('E2-03 invalid_grant clears cache, pending revoke blocks token reuse, and saveTokens beats stale refresh', async t => {
  const dir = tempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const underlying = createSafeStorageVault({
    safeStorage: makeFakeSafeStorage(),
    platformId: 'win32',
    filePath: path.join(dir, 'tokens.json'),
  });
  await underlying.init();

  let mode = 'invalid_grant';
  let releaseRevoke;
  let releaseRefresh;
  const tokens = new TokenVault({
    vault: underlying,
    fetchImpl: async url => {
      if (url === GOOGLE_REVOKE_ENDPOINT) {
        await new Promise(resolve => { releaseRevoke = resolve; });
        return { ok: true, status: 200, async json() { return {}; } };
      }
      if (mode === 'invalid_grant') {
        return { ok: false, status: 400, async json() { return { error: 'invalid_grant' }; } };
      }
      await new Promise(resolve => { releaseRefresh = resolve; });
      return { ok: true, status: 200, async json() { return { access_token: 'stale-at', refresh_token: 'stale-rt', expires_in: 3600 }; } };
    },
  });

  // HTTP 400 invalid_grant clears the cached access token.
  await tokens.saveTokens('acct_ig', { clientId: 'c1', accessToken: 'at-old', refreshToken: 'rt-old', expiresIn: 3600 });
  await assert.rejects(() => tokens.getAccessToken('acct_ig', { forceRefresh: true }), /invalid_grant/);
  assert.equal((await tokens.getRedactedStatus('acct_ig')).hasAccessToken, false);

  // Pending remote revoke clears in-memory access token immediately (does not hand it out while waiting).
  await tokens.saveTokens('acct_rev', { clientId: 'c1', accessToken: 'at-live', refreshToken: 'rt-live', expiresIn: 3600 });
  const revPromise = tokens.revoke('acct_rev');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await tokens.getRedactedStatus('acct_rev')).hasAccessToken, false);
  releaseRevoke();
  assert.equal((await revPromise).ok, true);

  // saveTokens() during an in-flight refresh keeps the brand-new tokens.
  mode = 'slow_refresh';
  await tokens.saveTokens('acct_save', { clientId: 'c1', accessToken: 'at-1', refreshToken: 'rt-1', expiresIn: 3600 });
  const staleRefresh = tokens.getAccessToken('acct_save', { forceRefresh: true });
  await new Promise(resolve => setImmediate(resolve));
  await tokens.saveTokens('acct_save', { clientId: 'c1', accessToken: 'at-fresh', refreshToken: 'rt-fresh', expiresIn: 3600 });
  releaseRefresh();
  await assert.rejects(() => staleRefresh, /revoked, deleted, or re-authenticated/i);
  assert.equal(await tokens.getAccessToken('acct_save'), 'at-fresh');
  assert.equal(JSON.parse(await underlying.get(vaultKeyFor('acct_save'))).refreshToken, 'rt-fresh');
});
