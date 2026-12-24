'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  CONNECTOR_METHODS,
  CONNECTOR_TAINT,
  assertConnector,
  assertDependencies,
  validateConnector,
} = require('../core/connectors/connector');
const {
  ConnectorRegistry,
  createDefaultConnectorRegistry,
} = require('../core/connectors/registry');

function makeDeps() {
  const calls = { http: 0, vault: 0, clock: 0, audit: [] };
  return {
    calls,
    deps: {
      http: async () => {
        calls.http += 1;
        return { ok: true };
      },
      vault: {
        async get() { calls.vault += 1; return null; },
        async set() { calls.vault += 1; },
        async delete() { calls.vault += 1; },
      },
      clock: () => {
        calls.clock += 1;
        return 1700000000000;
      },
      audit: (action, detail, verdict) => {
        calls.audit.push({ action, detail, verdict });
      },
    },
  };
}

function makeFakeProvider(deps, id = 'fake_mail') {
  return {
    id,
    operations: [
      { name: 'fake_list', kind: 'read', scope: 'fake.read', risk: 'read' },
      { name: 'fake_send', kind: 'write', scope: 'fake.send', risk: 'write' },
    ],
    async connect() {
      deps.audit('CONNECT', id, 'ALLOWED');
      return { ok: true, connected: true };
    },
    async disconnect() {
      await deps.vault.delete(id);
      return { ok: true, connected: false };
    },
    async status() {
      return { ok: true, provider: id, connected: true, checkedAt: deps.clock() };
    },
    async scopes() {
      return { identity: ['openid'], read: ['fake.read'], write: ['fake.send'] };
    },
    async read() {
      await deps.http('https://example.invalid/messages');
      return { ok: true, taint: CONNECTOR_TAINT, items: [] };
    },
    async write() {
      return { ok: true, sent: true };
    },
  };
}

test('E2-01 connector contract validates dependencies, methods, scopes, and risk', () => {
  const { deps } = makeDeps();
  const frozen = assertDependencies(deps);
  assert.equal(Object.isFrozen(frozen), true);

  assert.throws(() => assertDependencies(null), /object/i);
  assert.throws(() => assertDependencies({ ...deps, http: null }), /http/i);
  assert.throws(() => assertDependencies({ ...deps, vault: { get() {} } }), /vault/i);
  assert.throws(() => assertDependencies({ ...deps, clock: 'now' }), /clock/i);
  assert.throws(() => assertDependencies({ ...deps, audit: null }), /audit/i);

  // Alternate object forms for http.request and clock.now are accepted.
  assertDependencies({
    http: { request: async () => ({}) },
    vault: deps.vault,
    clock: { now: () => 1 },
    audit: () => {},
  });

  const valid = makeFakeProvider(deps);
  const ops = assertConnector(valid);
  assert.equal(ops.length, 2);
  assert.equal(ops[0].taint, 'external');
  assert.equal(ops[0].untrusted, true);
  assert.equal(Object.isFrozen(ops), true);
  assert.deepEqual(CONNECTOR_METHODS, ['connect', 'disconnect', 'status', 'scopes', 'read', 'write']);

  const bad = validateConnector({
    id: 'Bad ID',
    operations: [
      { name: 'op_bad', kind: 'write', scope: 's.write', risk: 'read' },
      { name: 'op_one', kind: 'read', scope: 's.read', risk: 'read' },
      { name: 'op_two', kind: 'read', scope: '', risk: 'bogus' },
      { name: 'op_one', kind: 'read', scope: 's.read', risk: 'read' },
    ],
    connect() {},
  });
  assert.ok(bad.errors.some(e => e.includes('connector.id')));
  assert.ok(bad.errors.some(e => e.includes('connector.disconnect')));
  assert.ok(bad.errors.some(e => e.includes('kind "write" with risk "read"')));
  assert.ok(bad.errors.some(e => e.includes('scope is required')));
  assert.ok(bad.errors.some(e => e.includes('risk must be one of')));
  assert.ok(bad.errors.some(e => e.includes('duplicate operation name: op_one')));
});

test('E2-01 registry injects deps, rejects duplicates, mismatches, unknown and prototype ids', async () => {
  const { deps, calls } = makeDeps();
  let receivedDeps = null;
  const registry = new ConnectorRegistry(deps);

  registry.register('fake_mail', injected => {
    receivedDeps = injected;
    return makeFakeProvider(injected, 'fake_mail');
  });
  assert.equal(Object.isFrozen(receivedDeps), true);
  assert.equal(receivedDeps.http, deps.http);
  assert.equal(receivedDeps.vault, deps.vault);
  assert.equal(receivedDeps.clock, deps.clock);
  assert.equal(receivedDeps.audit, deps.audit);

  const provider = registry.get('fake_mail');
  await provider.connect();
  await provider.status();
  await provider.read('fake_list');
  await provider.disconnect();
  assert.equal(calls.http, 1);
  assert.equal(calls.vault, 1);
  assert.equal(calls.clock, 1);
  assert.equal(calls.audit.length, 1);

  assert.throws(() => registry.register('fake_mail', d => makeFakeProvider(d, 'fake_mail')), /Duplicate/i);
  assert.throws(() => registry.register('other_mail', d => makeFakeProvider(d, 'wrong_id')), /does not match/i);
  assert.throws(() => registry.register('toString', d => makeFakeProvider(d, 'toString')), /Invalid/i);
  assert.throws(() => registry.register('bad_fn', 'not-a-function'), /factory function/i);

  // Re-entrant factory registering the same ID must fail without overwriting the first entry.
  assert.throws(
    () => registry.register('reentrant_same', d => {
      registry.register('reentrant_same', inner => makeFakeProvider(inner, 'reentrant_same'));
      return makeFakeProvider(d, 'reentrant_same');
    }),
    /Duplicate/i
  );
  // Nested registration with a different ID must succeed.
  registry.register('outer_ok', d => {
    registry.register('inner_ok', inner => makeFakeProvider(inner, 'inner_ok'));
    return makeFakeProvider(d, 'outer_ok');
  });
  assert.equal(registry.has('outer_ok'), true);
  assert.equal(registry.has('inner_ok'), true);

  assert.equal(registry.has('missing'), false);
  assert.equal(registry.has('toString'), false);
  assert.equal(registry.has('__proto__'), false);
  assert.throws(() => registry.get('missing'), /Unknown connector provider/i);
  assert.throws(() => registry.get('toString'), /Unknown connector provider/i);
  assert.throws(() => registry.getOperation('fake_mail', 'toString'), /Unknown operation/i);

  const op = registry.getOperation('fake_mail', 'fake_send');
  assert.equal(op.scope, 'fake.send');
  assert.equal(op.risk, 'write');
  assert.equal(op.taint, 'external');
  assert.equal(op.untrusted, true);
});

test('E2-01 default registry registers gmail and calendar stubs failing closed with no Electron or env imports', async () => {
  const { deps } = makeDeps();
  const registry = createDefaultConnectorRegistry(deps);
  const summary = registry.list();
  assert.deepEqual(summary.map(p => p.id), ['gmail', 'calendar']);

  const gmail = registry.get('gmail');
  const calendar = registry.get('calendar');
  assert.equal((await gmail.status()).connected, false);
  assert.equal((await calendar.status()).connected, false);
  assert.equal((await gmail.connect()).ok, false);
  assert.equal((await calendar.write('calendar_create_event')).ok, false);

  assert.equal(registry.getOperation('gmail', 'gmail_list_unread').scope, 'gmail.readonly');
  assert.equal(registry.getOperation('gmail', 'gmail_list_unread').risk, 'read');
  assert.equal(registry.getOperation('gmail', 'gmail_send').scope, 'gmail.send');
  assert.equal(registry.getOperation('gmail', 'gmail_send').risk, 'write');
  assert.equal(registry.getOperation('calendar', 'calendar_events_today').scope, 'calendar.readonly');
  assert.equal(registry.getOperation('calendar', 'calendar_create_event').scope, 'calendar.events');
  assert.equal(registry.getOperation('calendar', 'calendar_create_event').risk, 'write');

  // Security check: no connector module imports Electron or reads process.env / process.platform.
  const dir = path.join(__dirname, '..', 'core', 'connectors');
  const files = fs.readdirSync(dir).filter(f => f.endsWith('.js'));
  assert.ok(files.length >= 4);
  for (const file of files) {
    const src = fs.readFileSync(path.join(dir, file), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/(^|[^:\\])\/\/.*$/gm, '$1');
    assert.doesNotMatch(src, /require\s*\(\s*['"]electron['"]\s*\)/, `${file} must not import electron`);
    assert.doesNotMatch(src, /\bprocess\.env\b/, `${file} must not read process.env`);
    assert.doesNotMatch(src, /\bprocess\.platform\b/, `${file} must not read process.platform`);
  }
});
