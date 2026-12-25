'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const registerConnectorController = require('../backend/controllers/ConnectorController');
const { createIpcGuard } = require('../backend/security/ipc-guard');
const { SESSION_STATES, createSessionState } = require('../backend/security/session-state');
const { ConnectorRegistry } = require('../core/connectors/registry');

function createHarness(connectorRegistry) {
  const handles = new Map();
  const audit = [];
  const ipcMain = {
    handle(channel, fn) { handles.set(channel, fn); },
    on() {},
  };

  const approvedRendererUrl = 'file:///app/renderer/index.html';
  const mainFrame = { url: approvedRendererUrl, isDestroyed: () => false };
  const webContents = { id: 1, mainFrame, isDestroyed: () => false, send() {} };
  const mainWindow = { webContents, isDestroyed: () => false };
  const sessionState = createSessionState({ initial: SESSION_STATES.LOCKED });

  const guard = createIpcGuard({
    ipcMain,
    getMainWindow: () => mainWindow,
    approvedRendererUrl,
    sessionState,
    audit: () => {},
    strictPolicy: true,
  });
  guard.install();

  registerConnectorController({
    ipcMain,
    connectorRegistry,
    sessionState,
    secAudit: (action, detail, verdict) => audit.push({ action, detail, verdict }),
  });

  const validEvent = { sender: webContents, senderFrame: mainFrame };
  const badEvent = { sender: { ...webContents, id: 99 }, senderFrame: { url: 'https://evil.example', isDestroyed: () => false } };

  return { handles, audit, sessionState, validEvent, badEvent };
}

function makeRegistry(overrides = {}) {
  const state = {
    connected: false,
    scopes: [],
    lastSync: null,
    throwConnect: false,
    throwStatus: false,
    throwDisconnect: false,
    throwScopes: false,
    failConnect: false,
    withUpgradeScopes: false,
    connectCalls: 0,
    upgradeCalls: 0,
    lastConnectArgs: null,
    onScopes: null,
    ...overrides,
  };
  const registry = new ConnectorRegistry({
    http: async () => ({ ok: true }),
    vault: { async get() { return null; }, async set() {}, async delete() {} },
    clock: () => 1700000000000,
    audit: () => {},
  });
  registry.register('gmail', () => ({
    id: 'gmail',
    operations: [
      { name: 'gmail_list_unread', kind: 'read', scope: 'gmail.readonly', risk: 'read' },
      { name: 'gmail_send', kind: 'write', scope: 'gmail.send', risk: 'write' },
    ],
    async connect(opts = {}) {
      state.connectCalls += 1;
      state.lastConnectArgs = opts;
      const scopes = Array.isArray(opts.scopes) ? opts.scopes : [];
      if (state.throwConnect) throw new Error('secret-stack-token-abc123 C:\\Users\\alice');
      if (state.failConnect) return { ok: false, error: 'raw-oauth-secret-xyz' };
      state.connected = true;
      state.scopes = scopes.length ? scopes.slice() : ['gmail.readonly'];
      state.lastSync = '2026-12-25T10:00:00.000Z';
      return { ok: true, accessToken: 'leak-me-access', refreshToken: 'leak-me-refresh' };
    },
    ...(state.withUpgradeScopes ? {
      async upgradeScopes({ scopes = [] } = {}) {
        state.upgradeCalls += 1;
        state.connected = true;
        state.scopes = scopes.slice();
        return { ok: true };
      },
    } : {}),
    async disconnect() {
      if (state.throwDisconnect) throw new Error('internal-revoke-secret');
      state.connected = false;
      state.scopes = [];
      return { ok: true, rawPayload: { secret: true } };
    },
    async status() {
      if (state.throwStatus) throw new Error('vault-error-secret-path');
      return {
        ok: true,
        connected: state.connected,
        scopes: state.scopes,
        lastSync: state.lastSync,
        accountId: 'google-1',
        accessToken: 'never-send-access',
        refreshToken: 'never-send-refresh',
        raw: { body: 'private email body' },
        headers: { Authorization: 'Bearer secret' },
      };
    },
    async scopes() {
      if (state.onScopes) await state.onScopes();
      if (state.throwScopes) throw new Error('scopes-unavailable');
      return { identity: ['openid'], read: ['gmail.readonly'], write: ['gmail.send'] };
    },
    async read() { return { ok: true }; },
    async write() { return { ok: true }; },
  }));
  return { registry, state };
}

test('E2-06 ipcGuard blocks locked sessions and untrusted senders across all connector channels', async () => {
  const { registry } = makeRegistry();
  const h = createHarness(registry);
  const channels = [
    'connectors-status',
    'connectors-connect',
    'connectors-disconnect',
    'connectors-upgrade-scopes',
    'connectors-last-sync',
  ];

  for (const channel of channels) {
    const lockedRes = await h.handles.get(channel)(h.validEvent, { provider: 'gmail' });
    assert.equal(lockedRes.ok, false);
    assert.equal(lockedRes.code, 'SESSION_LOCKED', `${channel} must deny while LOCKED`);
  }

  h.sessionState.unlock('test-unlock');
  for (const channel of channels) {
    const badSender = await h.handles.get(channel)(h.badEvent, { provider: 'gmail' });
    assert.equal(badSender.ok, false, `${channel} must deny untrusted sender`);
  }
});

test('E2-06 connect, status, scope upgrade, last sync, and disconnect return only redacted metadata', async () => {
  const { registry } = makeRegistry();
  const h = createHarness(registry);
  h.sessionState.unlock('test-unlock');

  const initial = await h.handles.get('connectors-status')(h.validEvent);
  assert.equal(initial.ok, true);
  assert.equal(initial.providers.length, 1);
  assert.equal(initial.providers[0].connected, false);
  assert.deepEqual(initial.providers[0].supportedScopes, ['openid', 'gmail.readonly', 'gmail.send']);

  const connected = await h.handles.get('connectors-connect')(h.validEvent, {
    provider: 'gmail',
    scopes: ['gmail.readonly'],
  });
  assert.equal(connected.ok, true);
  assert.equal(connected.connector.connected, true);
  assert.deepEqual(connected.connector.scopes, ['gmail.readonly']);
  assert.equal(connected.connector.accountId, 'google-1');
  assert.equal(connected.connector.lastSync, '2026-12-25T10:00:00.000Z');

  const upgraded = await h.handles.get('connectors-upgrade-scopes')(h.validEvent, {
    provider: 'gmail',
    scopes: ['gmail.readonly', 'gmail.send'],
  });
  assert.equal(upgraded.ok, true);
  assert.deepEqual(upgraded.connector.scopes, ['gmail.readonly', 'gmail.send']);

  const sync = await h.handles.get('connectors-last-sync')(h.validEvent, { provider: 'gmail' });
  assert.deepEqual(sync, {
    ok: true,
    provider: 'gmail',
    connected: true,
    lastSync: '2026-12-25T10:00:00.000Z',
  });

  const disconnected = await h.handles.get('connectors-disconnect')(h.validEvent, { provider: 'gmail' });
  assert.equal(disconnected.ok, true);
  assert.equal(disconnected.connector.connected, false);
  assert.deepEqual(disconnected.connector.scopes, []);

  // Neither tokens, raw bodies, nor headers ever appear in responses or audit logs.
  const blob = JSON.stringify({ initial, connected, upgraded, sync, disconnected, audit: h.audit });
  for (const secret of ['never-send-access', 'never-send-refresh', 'leak-me-access', 'leak-me-refresh', 'private email body', 'Bearer secret']) {
    assert.equal(blob.includes(secret), false, `leaked secret marker: ${secret}`);
  }
});

test('E2-06 validates payloads, rejects unsupported args/scopes, handles disabled mode, and redacts internal errors', async () => {
  const { registry, state } = makeRegistry();
  const h = createHarness(registry);
  h.sessionState.unlock('test-unlock');

  assert.equal((await h.handles.get('connectors-connect')(h.validEvent, { provider: 'gmail', extra: 'x' })).errorCode, 'invalid-argument');
  assert.equal((await h.handles.get('connectors-connect')(h.validEvent, ['gmail'])).errorCode, 'invalid-payload');
  assert.equal((await h.handles.get('connectors-connect')(h.validEvent, { provider: 'toString' })).errorCode, 'invalid-provider');
  assert.equal((await h.handles.get('connectors-connect')(h.validEvent, { provider: 'missing' })).errorCode, 'unknown-provider');
  assert.equal((await h.handles.get('connectors-upgrade-scopes')(h.validEvent, { provider: 'gmail' })).errorCode, 'invalid-scopes');
  assert.equal((await h.handles.get('connectors-upgrade-scopes')(h.validEvent, { provider: 'gmail', scopes: ['https://evil/scope'] })).errorCode, 'unsupported-scope');

  state.throwConnect = true;
  const connectErr = await h.handles.get('connectors-connect')(h.validEvent, { provider: 'gmail' });
  assert.equal(connectErr.ok, false);
  assert.equal(connectErr.errorCode, 'connect-failed');
  assert.equal(connectErr.error.includes('secret-stack-token'), false);
  assert.equal(connectErr.error.includes('Users\\alice'), false);

  state.throwConnect = false;
  state.failConnect = true;
  const failRes = await h.handles.get('connectors-connect')(h.validEvent, { provider: 'gmail' });
  assert.equal(failRes.ok, false);
  assert.equal(failRes.error.includes('raw-oauth-secret'), false);

  state.throwStatus = true;
  const statusErr = await h.handles.get('connectors-status')(h.validEvent, { provider: 'gmail' });
  assert.equal(statusErr.ok, true);
  assert.equal(statusErr.providers[0].errorCode, 'status-unavailable');
  assert.equal(statusErr.providers[0].error.includes('vault-error-secret-path'), false);

  const syncErr = await h.handles.get('connectors-last-sync')(h.validEvent, { provider: 'gmail' });
  assert.equal(syncErr.ok, false);
  assert.equal(syncErr.errorCode, 'status-unavailable');

  // Post-mutation status failure must return ok:false and audit WARN (not ALLOWED).
  state.failConnect = false;
  state.throwStatus = true;
  h.audit.length = 0;
  const connectStatusErr = await h.handles.get('connectors-connect')(h.validEvent, { provider: 'gmail' });
  assert.equal(connectStatusErr.ok, false);
  assert.equal(connectStatusErr.errorCode, 'status-unavailable');
  assert.equal(h.audit.at(-1).verdict, 'WARN');

  // Disconnect throw returns redacted user-readable error.
  state.throwStatus = false;
  state.throwDisconnect = true;
  const disconnectErr = await h.handles.get('connectors-disconnect')(h.validEvent, { provider: 'gmail' });
  assert.equal(disconnectErr.ok, false);
  assert.equal(disconnectErr.errorCode, 'disconnect-failed');
  assert.equal(disconnectErr.error.includes('internal-revoke-secret'), false);

  // If connector.scopes() fails, requested scopes fail closed instead of bypassing allowlist.
  state.throwScopes = true;
  const prevConnectCalls = state.connectCalls;
  const failOpenCheck = await h.handles.get('connectors-connect')(h.validEvent, {
    provider: 'gmail',
    scopes: ['admin.all'],
  });
  assert.equal(failOpenCheck.ok, false);
  assert.equal(failOpenCheck.errorCode, 'unsupported-scope');
  assert.equal(state.connectCalls, prevConnectCalls);

  // Non-date lastSync strings are dropped as null.
  state.throwScopes = false;
  state.lastSync = 'secret-note-not-a-date';
  const badSync = await h.handles.get('connectors-last-sync')(h.validEvent, { provider: 'gmail' });
  assert.equal(badSync.ok, true);
  assert.equal(badSync.lastSync, null);

  // Explicit upgradeScopes() method is preferred over falling back to connect().
  const upg = makeRegistry({ withUpgradeScopes: true });
  const upgHarness = createHarness(upg.registry);
  upgHarness.sessionState.unlock('test-unlock');
  const upgRes = await upgHarness.handles.get('connectors-upgrade-scopes')(upgHarness.validEvent, {
    provider: 'gmail',
    scopes: ['gmail.readonly', 'gmail.send'],
  });
  assert.equal(upgRes.ok, true);
  assert.equal(upg.state.upgradeCalls, 1);
  assert.equal(upg.state.connectCalls, 0);

  // Disabled (null registry) fails closed cleanly.
  const disabled = createHarness(null);
  disabled.sessionState.unlock('test-unlock');
  const offStatus = await disabled.handles.get('connectors-status')(disabled.validEvent);
  assert.equal(offStatus.ok, false);
  assert.equal(offStatus.enabled, false);
  assert.equal(offStatus.errorCode, 'connectors-disabled');
  const offConnect = await disabled.handles.get('connectors-connect')(disabled.validEvent, { provider: 'gmail' });
  assert.equal(offConnect.ok, false);
  assert.equal(offConnect.errorCode, 'connectors-disabled');

  // Omitted scopes pass {} so providers apply defaults instead of receiving scopes: [].
  const def = makeRegistry();
  const defHarness = createHarness(def.registry);
  defHarness.sessionState.unlock('test-unlock');
  const defConnect = await defHarness.handles.get('connectors-connect')(defHarness.validEvent, { provider: 'gmail' });
  assert.equal(defConnect.ok, true);
  assert.deepEqual(def.state.lastConnectArgs, {});

  // Fallback upgradeScopes merges currently granted scopes with newly requested scopes.
  const mergedUpg = await defHarness.handles.get('connectors-upgrade-scopes')(defHarness.validEvent, {
    provider: 'gmail',
    scopes: ['gmail.send'],
  });
  assert.equal(mergedUpg.ok, true);
  assert.deepEqual(def.state.lastConnectArgs, { scopes: ['gmail.readonly', 'gmail.send'] });

  // Locking session while connector.scopes() is pending aborts before connect() runs.
  const lockRace = makeRegistry();
  const lockHarness = createHarness(lockRace.registry);
  lockHarness.sessionState.unlock('test-unlock');
  lockRace.state.onScopes = async () => { lockHarness.sessionState.lock('idle-timeout'); };
  const raceRes = await lockHarness.handles.get('connectors-connect')(lockHarness.validEvent, {
    provider: 'gmail',
    scopes: ['gmail.readonly'],
  });
  assert.equal(raceRes.ok, false);
  assert.equal(raceRes.code, 'SESSION_LOCKED');
  assert.equal(lockRace.state.connectCalls, 0);
});
