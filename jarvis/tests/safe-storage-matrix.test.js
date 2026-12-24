'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const { inspectSafeStorage, OS_BACKENDS } = require('../platform/secrets');
const { createSafeStorageVault } = require('../backend/integrations/safe-storage-vault');
const { createAuditLogStore } = require('../backend/security/audit-log-store');
const { FaceProfileStore } = require('../backend/face/face-profile-store');
const registerFaceController = require('../backend/controllers/FaceController');
const registerIntegrationController = require('../backend/controllers/IntegrationController');
const { IntegrationStore } = require('../core/integrations/integration-store');
const { FixtureProvider } = require('../core/integrations/fixture-provider');
const { IntegrationService } = require('../core/integrations/integration-service');

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakeSafeStorage({ available = true, backend = 'dpapi', omitBackend = false, throwOnBackend = false } = {}) {
  const api = {
    isEncryptionAvailable: () => available,
    encryptString: value => Buffer.from(`enc:${value}`, 'utf8'),
    decryptString: buffer => {
      const text = buffer.toString('utf8');
      if (!text.startsWith('enc:')) throw new Error('bad ciphertext');
      return text.slice(4);
    },
  };
  if (!omitBackend) {
    api.getSelectedStorageBackend = () => {
      if (throwOnBackend) throw new Error('keyring dbus error');
      return backend;
    };
  }
  return api;
}

test('E1-04 safeStorage matrix accepts only valid OS-backed backends per platform', () => {
  const accepted = [
    ['win32', 'dpapi', 'Windows DPAPI'],
    ['win32', 'unknown', 'Windows DPAPI'],
    ['darwin', 'keychain', 'macOS Keychain'],
    ['darwin', 'unknown', 'macOS Keychain'],
    ['linux', 'gnome_libsecret', 'Linux Secret Service (libsecret)'],
    ['linux', 'kwallet', 'KDE KWallet'],
    ['linux', 'kwallet5', 'KDE KWallet 5'],
    ['linux', 'kwallet6', 'KDE KWallet 6'],
  ];

  for (const [platformId, backend, expectedLabel] of accepted) {
    const result = inspectSafeStorage({
      safeStorage: makeFakeSafeStorage({ available: true, backend }),
      platformId,
    });
    assert.equal(result.ok, true, `${platformId}/${backend} should be accepted`);
    assert.equal(result.backend, backend);
    assert.equal(result.label, expectedLabel);
    assert.equal(result.reason, null);
  }

  assert.deepEqual(OS_BACKENDS.win32, ['dpapi']);
  assert.deepEqual(OS_BACKENDS.darwin, ['keychain']);
  assert.deepEqual(OS_BACKENDS.linux, ['gnome_libsecret', 'kwallet', 'kwallet5', 'kwallet6']);
});

test('E1-04 safeStorage matrix rejects basic_text, unknown Linux backend, mismatches, and unsupported OS', () => {
  const rejected = [
    ['win32', 'basic_text', /basic_text/i],
    ['darwin', 'basic_text', /basic_text/i],
    ['linux', 'basic_text', /basic_text/i],
    ['linux', 'BASIC_TEXT', /basic_text/i],
    ['linux', 'unknown', /gnome_libsecret/i],
    ['win32', 'kwallet', /unsupported backend/i],
    ['darwin', 'dpapi', /unsupported backend/i],
    ['linux', 'dpapi', /unsupported backend/i],
    ['freebsd', 'unknown', /unsupported platform/i],
  ];

  for (const [platformId, backend, pattern] of rejected) {
    const result = inspectSafeStorage({
      safeStorage: makeFakeSafeStorage({ available: true, backend }),
      platformId,
    });
    assert.equal(result.ok, false, `${platformId}/${backend} should be rejected`);
    assert.match(result.reason, pattern);
  }

  const missing = inspectSafeStorage({ safeStorage: null, platformId: 'win32' });
  assert.equal(missing.ok, false);
  assert.equal(missing.backend, 'unavailable');

  const linuxUnavailable = inspectSafeStorage({
    safeStorage: makeFakeSafeStorage({ available: false, backend: 'unknown' }),
    platformId: 'linux',
  });
  assert.equal(linuxUnavailable.ok, false);
  assert.match(linuxUnavailable.reason, /GNOME Keyring|KWallet/i);

  const backendCrash = inspectSafeStorage({
    safeStorage: makeFakeSafeStorage({ available: true, throwOnBackend: true }),
    platformId: 'linux',
  });
  assert.equal(backendCrash.ok, false);
  assert.match(backendCrash.reason, /backend check failed/i);

  const linuxOmittedBackend = inspectSafeStorage({
    safeStorage: makeFakeSafeStorage({ available: true, omitBackend: true }),
    platformId: 'linux',
  });
  assert.equal(linuxOmittedBackend.ok, false);
  assert.match(linuxOmittedBackend.reason, /gnome_libsecret/i);

  const winOmittedBackend = inspectSafeStorage({
    safeStorage: makeFakeSafeStorage({ available: true, omitBackend: true }),
    platformId: 'win32',
  });
  assert.equal(winOmittedBackend.ok, true);
  assert.equal(winOmittedBackend.label, 'Windows DPAPI');
});

test('E1-04 vault, audit, face store, and integration controller fail closed with clear reasons', async t => {
  const baseDir = tempDir('jarvis-e104-');
  t.after(() => fs.rmSync(baseDir, { recursive: true, force: true }));

  const linuxWeak = makeFakeSafeStorage({ available: true, backend: 'basic_text' });
  const linuxUnknown = makeFakeSafeStorage({ available: true, backend: 'unknown' });
  const linuxOk = makeFakeSafeStorage({ available: true, backend: 'gnome_libsecret' });

  // Vault rejects basic_text and unknown on Linux; succeeds with gnome_libsecret.
  assert.throws(
    () => createSafeStorageVault({ safeStorage: linuxWeak, platformId: 'linux', filePath: path.join(baseDir, 'v1.json') }),
    /basic_text/i
  );
  assert.throws(
    () => createSafeStorageVault({ safeStorage: linuxUnknown, platformId: 'linux', filePath: path.join(baseDir, 'v2.json') }),
    /gnome_libsecret/i
  );
  const vault = createSafeStorageVault({ safeStorage: linuxOk, platformId: 'linux', filePath: path.join(baseDir, 'v3.json') });
  assert.equal(vault.backend, 'Linux Secret Service (libsecret)');

  // Audit store stays memory-only when Linux reports unknown backend and never creates files.
  const auditDir = path.join(baseDir, 'audit');
  const auditStore = createAuditLogStore({
    userDataPath: auditDir,
    safeStorage: linuxUnknown,
    platformId: 'linux',
    logger: { error() {}, warn() {}, log() {} },
  });
  const auditStatus = await auditStore.init();
  assert.equal(auditStatus.durable, false);
  assert.match(auditStatus.reason, /gnome_libsecret/i);
  assert.equal(auditStore.append({ action: 'TEST', detail: 'x', verdict: 'OK' }), false);
  assert.equal(fs.existsSync(path.join(auditDir, 'security-audit')), false);
  auditStore.dispose();

  // Face profile store exposes the backend-specific disabled reason.
  const faceStore = new FaceProfileStore({
    baseDir: path.join(baseDir, 'face'),
    safeStorage: linuxWeak,
    platformId: 'linux',
    audit: () => {},
  });
  const faceStatus = await faceStore.getStatus();
  assert.equal(faceStatus.available, false);
  assert.match(faceStatus.error, /basic_text/i);

  // Integration controller exposes vaultReason when the vault is unavailable
  // and clears vaultBackend when vault.list() fails.
  const store = new IntegrationStore({ baseDir: path.join(baseDir, 'integrations') });
  await store.init();
  const service = new IntegrationService({ store, provider: new FixtureProvider({ store }), vault: null });
  const handlers = new Map();
  registerIntegrationController({
    ipcMain: { handle: (ch, fn) => handlers.set(ch, fn) },
    integrationService: service,
    vaultReason: 'OS-backed encryption is unavailable (basic_text backend is rejected)',
  });
  const list = await handlers.get('integrations-list')();
  assert.equal(list.vaultAvailable, false);
  assert.match(list.vaultReason, /basic_text/i);

  const brokenHandlers = new Map();
  registerIntegrationController({
    ipcMain: { handle: (ch, fn) => brokenHandlers.set(ch, fn) },
    integrationService: new IntegrationService({
      store,
      provider: new FixtureProvider({ store }),
      vault: { backend: 'Windows DPAPI', async list() { throw new Error('vault read denied'); } },
    }),
    vaultBackend: 'Windows DPAPI',
  });
  const brokenList = await brokenHandlers.get('integrations-list')();
  assert.equal(brokenList.vaultAvailable, false);
  assert.equal('vaultBackend' in brokenList, false);
  assert.match(brokenList.vaultReason, /vault read denied/);

  // Integration client UI renders disabled reason (and escapes HTML) and enabled backend.
  const panelEl = { innerHTML: '', dataset: {}, addEventListener() {} };
  let mockListResponse = list;
  const uiCode = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'modules', 'integrationClient.js'), 'utf8');
  const context = {
    window: {
      jarvis: { integrationsList: async () => mockListResponse },
      showToast() {},
      confirm: () => true,
    },
    document: {
      readyState: 'complete',
      getElementById: id => (id === 'integration-panel' ? panelEl : null),
      addEventListener() {},
    },
    setTimeout,
  };
  vm.runInNewContext(uiCode, context);
  await context.window.IntegrationsPanel.refresh();
  assert.match(panelEl.innerHTML, /Secrets vault: disabled/);
  assert.match(panelEl.innerHTML, /basic_text backend is rejected/);

  mockListResponse = { ...list, vaultAvailable: true, vaultBackend: 'Windows DPAPI', vaultReason: null };
  await context.window.IntegrationsPanel.refresh();
  assert.match(panelEl.innerHTML, /Secrets vault: OS-encrypted \(Windows DPAPI\)/);
  assert.equal(panelEl.innerHTML.includes('disabled'), false);

  mockListResponse = { ...list, vaultAvailable: false, vaultReason: '<img src=x onerror=alert(1)>' };
  await context.window.IntegrationsPanel.refresh();
  assert.equal(panelEl.innerHTML.includes('<img'), false);
  assert.match(panelEl.innerHTML, /&lt;img src=x onerror=alert\(1\)&gt;/);
});

test('E1-04 vault and audit fail closed if backend degrades to basic_text after startup', async t => {
  const baseDir = tempDir('jarvis-e104-degrade-');
  t.after(() => fs.rmSync(baseDir, { recursive: true, force: true }));

  let backend = 'gnome_libsecret';
  const mutableSafeStorage = {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => backend,
    encryptString: value => Buffer.from(`enc:${value}`, 'utf8'),
    decryptString: buffer => buffer.toString('utf8').replace(/^enc:/, ''),
  };

  const vault = createSafeStorageVault({
    safeStorage: mutableSafeStorage,
    platformId: 'linux',
    filePath: path.join(baseDir, 'vault.json'),
  });
  await vault.init();
  await vault.set('email', 'secret-token');

  const auditDir = path.join(baseDir, 'audit');
  const failures = [];
  const auditStore = createAuditLogStore({
    userDataPath: auditDir,
    safeStorage: mutableSafeStorage,
    platformId: 'linux',
    logger: { error() {}, warn() {}, log() {} },
    onFailure: error => failures.push(error),
  });
  assert.equal((await auditStore.init()).durable, true);

  backend = 'basic_text';
  await assert.rejects(() => vault.set('email', 'second-token'), /basic_text/i);
  await assert.rejects(() => vault.get('email'), /basic_text/i);

  auditStore.append({ action: 'AFTER_DEGRADE', detail: 'should fail', verdict: 'DENY' });
  const flushed = await auditStore.flush();
  assert.equal(flushed.durable, false);
  assert.match(flushed.reason, /basic_text/i);
  assert.equal(failures.length, 1);
  auditStore.dispose();
});

test('E1-04 face challenge handlers surface backend-specific disabled reason', async t => {
  const baseDir = tempDir('jarvis-e104-face-');
  t.after(() => fs.rmSync(baseDir, { recursive: true, force: true }));
  const handlers = new Map();
  let locked = true;
  registerFaceController({
    ipcMain: { handle: (ch, fn) => handlers.set(ch, fn), on() {} },
    paths: { userData: baseDir },
    faceStore: {
      encryptionStatus: () => ({ ok: false, reason: 'OS-backed encryption is unavailable (basic_text backend is rejected)' }),
      encryptionAvailable: () => false,
      getStatus: async () => ({ ok: true, available: false, enrolled: true, enabled: true }),
    },
    faceModelServer: { isAvailable: () => true, getBaseUrl: () => 'http://127.0.0.1:9/' },
    verifier: { isAvailable: () => true, start: async () => {}, stop: () => {} },
    sessionState: {
      get state() { return locked ? 'locked' : 'unlocked'; },
      get locked() { return locked; },
      lockRequired: true,
      unlock: () => true,
    },
    secAudit: () => {},
    armCamera: () => ({ ok: true }),
    disarmCamera: () => {},
    isCameraArmed: () => false,
    sendRenderer: () => {},
    mainWindowProvider: () => ({ isDestroyed: () => false, isVisible: () => true, isMinimized: () => false }),
  });

  const unlockChallenge = await handlers.get('face-start-verifier')({}, { purpose: 'unlock' });
  assert.equal(unlockChallenge.ok, false);
  assert.match(unlockChallenge.error, /basic_text/i);

  locked = false;
  const beginEnroll = await handlers.get('face-begin-enrollment')();
  assert.equal(beginEnroll.ok, false);
  assert.match(beginEnroll.error, /basic_text/i);
});
