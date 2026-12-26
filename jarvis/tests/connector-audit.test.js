'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createAuditRedactor } = require('../backend/security/audit-redaction');
const { createAuditLogStore } = require('../backend/security/audit-log-store');
const registerConnectorController = require('../backend/controllers/ConnectorController');
const { ConnectorRegistry } = require('../core/connectors/registry');
const { createConnectorTools } = require('../core/connectors/connector-tools');
const { TokenVault } = require('../core/connectors/token-vault');
const { ToolRegistry } = require('../core/tools/tool-registry');

function fakeSafeStorage() {
  return {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'dpapi',
    encryptString: value => Buffer.from(`TEST-ENC:${value}`, 'utf8'),
    decryptString: buf => {
      const text = buf.toString('utf8');
      if (!text.startsWith('TEST-ENC:')) throw new Error('bad ciphertext');
      return text.slice('TEST-ENC:'.length);
    },
  };
}

function makeRegistry({ audit = () => {}, state }) {
  const registry = new ConnectorRegistry({
    http: async () => ({ ok: true }),
    vault: { async get() { return null; }, async set() {}, async delete() {} },
    clock: () => 1700000000000,
    audit,
  });
  registry.register('gmail', () => ({
    id: 'gmail',
    operations: [
      { name: 'gmail_list_unread', kind: 'read', scope: 'gmail.readonly', risk: 'read' },
      { name: 'gmail_send', kind: 'write', scope: 'gmail.send', risk: 'write' },
    ],
    async connect() { state.connectCalls += 1; state.connected = true; state.scopes = ['gmail.readonly', 'gmail.send']; return { ok: true }; },
    async disconnect() { state.disconnectCalls += 1; state.connected = false; state.scopes = []; return { ok: true }; },
    async status() { return { ok: true, connected: state.connected, scopes: state.scopes.slice() }; },
    async scopes() { return { identity: ['openid'], read: ['gmail.readonly'], write: ['gmail.send'] }; },
    async read() {
      state.readCalls += 1;
      return {
        ok: true,
        items: [
          { id: 'msg_1', subject: 'Top secret invoice', body: 'Bank details 1234', from: 'alice@example.com' },
          { id: 'msg_2', subject: 'Private contract', body: 'Confidential', from: 'bob@example.com' },
        ],
      };
    },
    async write() {
      state.writeCalls += 1;
      return { ok: true, id: 'msg_sent_9' };
    },
  }));
  return registry;
}

test('E2-07 audit redaction strips OAuth tokens, emails, subjects, bodies, attendees, and paths', () => {
  const redactor = createAuditRedactor({
    homeDir: '/Users/alice',
    userDataPath: '/Users/alice/Library/Application Support/jarvis-ai-os',
  });
  const entry = redactor.sanitizeAuditEntry(
    'CONNECTOR_READ',
    'access_token=ya29.secret refresh_token=1//refresh id_token=eyJ.tok auth_code=4/code '
      + 'code_verifier=pkce-secret subject="Quarterly Salary" body="Meet me at noon" '
      + 'attendees="bob@example.com, carol@example.com" snippet=private-text | '
      + 'from=alice@example.com | https://user1:pw1@example.com/hook | '
      + '/Users/alice/Library/Application Support/jarvis-ai-os/vault.json',
    'ALLOWED'
  );
  for (const leaked of [
    'ya29.secret', '1//refresh', 'eyJ.tok', '4/code', 'pkce-secret',
    'Quarterly Salary', 'Meet me at noon', 'bob@example.com', 'carol@example.com',
    'private-text', 'alice@example.com', 'user1', 'pw1', '/Users/alice',
  ]) {
    assert.equal(entry.detail.includes(leaked), false, `leaked: ${leaked} in ${entry.detail}`);
  }
  assert.match(entry.detail, /\[email\]/);
  assert.match(entry.detail, /https:\/\/\[redacted\]@example\.com\/hook/);
  assert.match(entry.detail, /%USER_DATA%\/vault\.json/);
});

test('E2-07 connector tools and controller audit operations using IDs/counts and fail closed on audit outage', async () => {
  const auditEvents = [];
  const state = { connected: true, scopes: ['gmail.readonly', 'gmail.send'], readCalls: 0, writeCalls: 0, connectCalls: 0, disconnectCalls: 0 };
  const recordAudit = (action, detail, verdict) => auditEvents.push({ action, detail, verdict });
  const registry = makeRegistry({ audit: recordAudit, state });

  const tools = new ToolRegistry({
    skillsDir: os.tmpdir(),
    loadManifest: async () => ({ ok: true, skills: [] }),
    nativeTools: createConnectorTools({ registry, audit: recordAudit, auditStatus: () => ({ durable: true }) }),
  });
  await tools.load();

  const readRes = await tools.execute({ tool: 'gmail_list_unread', args: {} });
  assert.equal(readRes.ok, true);
  assert.equal(state.readCalls, 1);

  const writeRes = await tools.execute({ tool: 'gmail_send', args: {} });
  assert.equal(writeRes.ok, true);
  assert.equal(state.writeCalls, 1);

  const blob = JSON.stringify(auditEvents);
  assert.ok(auditEvents.some(e => e.action === 'CONNECTOR_READ' && e.verdict === 'ALLOWED' && e.detail.includes('count=2')));
  assert.ok(auditEvents.some(e => e.action === 'CONNECTOR_WRITE' && e.verdict === 'ALLOWED' && e.detail.includes('id=msg_sent_9')));
  for (const leaked of ['Top secret invoice', 'Bank details', 'alice@example.com', 'bob@example.com']) {
    assert.equal(blob.includes(leaked), false, `connector audit leaked: ${leaked}`);
  }

  // Non-durable audit status disables connector read/write without invoking the provider.
  const disabledTools = new ToolRegistry({
    skillsDir: os.tmpdir(),
    loadManifest: async () => ({ ok: true, skills: [] }),
    nativeTools: createConnectorTools({ registry, audit: recordAudit, auditStatus: () => ({ durable: false }) }),
  });
  await disabledTools.load();
  const prevRead = state.readCalls;
  const blockedRead = await disabledTools.execute({ tool: 'gmail_list_unread', args: {} });
  assert.equal(blockedRead.ok, false);
  assert.equal(blockedRead.errorCode, 'audit-unavailable');
  assert.equal(state.readCalls, prevRead);

  // Throwing audit sink also fails closed before running connector read/write.
  const throwingTools = new ToolRegistry({
    skillsDir: os.tmpdir(),
    loadManifest: async () => ({ ok: true, skills: [] }),
    nativeTools: createConnectorTools({ registry, audit: () => { throw new Error('disk full'); }, auditStatus: () => ({ durable: true }) }),
  });
  await throwingTools.load();
  const blockedWrite = await throwingTools.execute({ tool: 'gmail_send', args: {} });
  assert.equal(blockedWrite.ok, false);
  assert.equal(blockedWrite.errorCode, 'audit-unavailable');
  assert.equal(state.writeCalls, 1);

  // ConnectorController also fails closed on non-durable audit or throwing secAudit.
  const handles = new Map();
  registerConnectorController({
    ipcMain: { handle: (ch, fn) => handles.set(ch, fn) },
    connectorRegistry: registry,
    auditStatus: () => ({ durable: false }),
    secAudit: recordAudit,
  });
  const ipcBlocked = await handles.get('connectors-connect')({}, { provider: 'gmail', scopes: ['gmail.readonly'] });
  assert.equal(ipcBlocked.ok, false);
  assert.equal(ipcBlocked.errorCode, 'audit-unavailable');
  assert.equal(state.connectCalls, 0);

  const throwingHandles = new Map();
  registerConnectorController({
    ipcMain: { handle: (ch, fn) => throwingHandles.set(ch, fn) },
    connectorRegistry: registry,
    auditStatus: () => ({ durable: true }),
    secAudit: () => { throw new Error('audit sink broken'); },
  });
  const ipcThrowBlocked = await throwingHandles.get('connectors-disconnect')({}, { provider: 'gmail' });
  assert.equal(ipcThrowBlocked.ok, false);
  assert.equal(ipcThrowBlocked.errorCode, 'audit-unavailable');
  assert.equal(state.disconnectCalls, 0);

  // auditStatus throwing or returning null / {} must fail closed in both tools and controller.
  for (const badStatus of [() => null, () => ({}), () => { throw new Error('status boom'); }]) {
    const badTools = new ToolRegistry({
      skillsDir: os.tmpdir(),
      loadManifest: async () => ({ ok: true, skills: [] }),
      nativeTools: createConnectorTools({ registry, audit: recordAudit, auditStatus: badStatus }),
    });
    await badTools.load();
    const res = await badTools.execute({ tool: 'gmail_list_unread', args: {} });
    assert.equal(res.ok, false);
    assert.equal(res.errorCode, 'audit-unavailable');

    const badHandles = new Map();
    registerConnectorController({
      ipcMain: { handle: (ch, fn) => badHandles.set(ch, fn) },
      connectorRegistry: registry,
      auditStatus: badStatus,
      secAudit: recordAudit,
    });
    const ipcRes = await badHandles.get('connectors-connect')({}, { provider: 'gmail' });
    assert.equal(ipcRes.ok, false);
    assert.equal(ipcRes.errorCode, 'audit-unavailable');
  }
  assert.equal(state.readCalls, prevRead);
  assert.equal(state.connectCalls, 0);

  // Malformed/secret error.code from a thrown connector error is replaced with connector-error.
  const secretErrRegistry = new ConnectorRegistry({
    http: async () => ({ ok: true }),
    vault: { async get() { return null; }, async set() {}, async delete() {} },
    clock: () => 1700000000000,
    audit: recordAudit,
  });
  secretErrRegistry.register('gmail', () => ({
    id: 'gmail',
    operations: [{ name: 'gmail_list_unread', kind: 'read', scope: 'gmail.readonly', risk: 'read' }],
    async connect() { return { ok: true }; },
    async disconnect() { return { ok: true }; },
    async status() { return { ok: true, connected: true, scopes: ['gmail.readonly'] }; },
    async scopes() { return { read: ['gmail.readonly'] }; },
    async read() { throw Object.assign(new Error('boom'), { code: 'err=ya29.leak' }); },
    async write() { return { ok: true }; },
  }));
  const errEvents = [];
  const errTools = new ToolRegistry({
    skillsDir: os.tmpdir(),
    loadManifest: async () => ({ ok: true, skills: [] }),
    nativeTools: createConnectorTools({ registry: secretErrRegistry, audit: (a, d, v) => errEvents.push({ a, d, v }) }),
  });
  await errTools.load();
  const errOut = await errTools.execute({ tool: 'gmail_list_unread', args: {} });
  assert.equal(errOut.ok, false);
  assert.equal(errOut.errorCode, 'connector-error');
  assert.equal(JSON.stringify(errEvents).includes('ya29.leak'), false);

  // Disconnected and missing-scope calls emit DENY audit events.
  const denyEvents = [];
  const denyTools = new ToolRegistry({
    skillsDir: os.tmpdir(),
    loadManifest: async () => ({ ok: true, skills: [] }),
    nativeTools: createConnectorTools({ registry, audit: (a, d, v) => denyEvents.push({ a, d, v }) }),
  });
  await denyTools.load();
  state.scopes = ['gmail.readonly'];
  await denyTools.execute({ tool: 'gmail_send', args: {} });
  assert.ok(denyEvents.some(e => e.a === 'CONNECTOR_WRITE' && e.v === 'DENY' && e.d.includes('missing-scope')));
  state.connected = false;
  await denyTools.execute({ tool: 'gmail_list_unread', args: {} });
  assert.ok(denyEvents.some(e => e.a === 'CONNECTOR_READ' && e.v === 'DENY' && e.d.includes('connector-not-connected')));
});

test('E2-07 connector and token-vault events persist encrypted and hash-chained in AuditLogStore', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-e2-07-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const redactor = createAuditRedactor({ homeDir: '/Users/alice', userDataPath: root });
  const store = createAuditLogStore({
    userDataPath: root,
    safeStorage: fakeSafeStorage(),
    platformId: 'win32',
    logger: { error() {}, warn() {}, log() {} },
  });
  await store.init();

  const secAudit = (action, detail, verdict) => {
    const clean = redactor.sanitizeAuditEntry(action, detail, verdict);
    store.append(clean);
  };

  // TokenVault emits TOKEN_STORE, TOKEN_REFRESH, TOKEN_REVOKE, TOKEN_DELETE.
  const map = new Map();
  const vault = new TokenVault({
    vault: {
      async get(k) { return map.get(k) ?? null; },
      async set(k, v) { map.set(k, v); },
      async delete(k) { map.delete(k); },
    },
    audit: secAudit,
    fetchImpl: async url => ({
      ok: true,
      status: 200,
      async json() {
        return String(url).includes('revoke')
          ? {}
          : { access_token: 'ya29.secret-tok', expires_in: 3600 };
      },
    }),
  });
  await vault.saveTokens('acct_1', { clientId: 'cid', refreshToken: '1//rt-secret', accessToken: 'ya29.init', expiresIn: 3600, scopes: ['gmail.readonly'] });
  await vault.getAccessToken('acct_1', { forceRefresh: true });
  await vault.revoke('acct_1');
  await vault.deleteAccount('acct_1');
  secAudit('CONNECTOR_READ', 'provider=gmail op=gmail_list_unread subject="Private" from=alice@example.com count=1', 'ALLOWED');

  await store.flush();
  store.dispose();

  const auditDir = path.join(root, 'security-audit');
  const files = fs.readdirSync(auditDir).filter(name => name.endsWith('.jsonl'));
  assert.equal(files.length, 1);
  const rawDisk = fs.readFileSync(path.join(auditDir, files[0]), 'utf8');
  for (const secret of ['TOKEN_STORE', 'TOKEN_REFRESH', '1//rt-secret', 'ya29.secret-tok', 'alice@example.com', 'Private']) {
    assert.equal(rawDisk.includes(secret), false, `disk log leaked: ${secret}`);
  }

  const reopened = createAuditLogStore({
    userDataPath: root,
    safeStorage: fakeSafeStorage(),
    platformId: 'win32',
    logger: { error() {}, warn() {}, log() {} },
  });
  const status = await reopened.init();
  assert.equal(status.durable, true);
  assert.equal(status.integrity, 'ok');
  const read = reopened.read({ limit: 50 });
  const actions = read.entries.map(e => e.action);
  assert.ok(actions.includes('TOKEN_STORE'));
  assert.ok(actions.includes('TOKEN_REFRESH'));
  assert.ok(actions.includes('TOKEN_REVOKE'));
  assert.ok(actions.includes('TOKEN_DELETE'));
  assert.ok(actions.includes('CONNECTOR_READ'));
  assert.equal(JSON.stringify(read.entries).includes('alice@example.com'), false);
  assert.equal(JSON.stringify(read.entries).includes('Private'), false);
  reopened.dispose();
});
