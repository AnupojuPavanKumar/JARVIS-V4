'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createIpcGuard } = require('../backend/security/ipc-guard');
const { IPC_POLICY, POLICY_CHANNELS } = require('../backend/security/ipc-session-policy');
const { SESSION_STATES, createSessionState } = require('../backend/security/session-state');

const registerAgentController = require('../backend/controllers/AgentController');
const registerAIController = require('../backend/controllers/AIController');
const registerAmbientController = require('../backend/controllers/AmbientController');
const registerBrowserController = require('../backend/controllers/BrowserController');
const registerClipboardController = require('../backend/controllers/ClipboardController');
const registerDocumentController = require('../backend/controllers/DocumentController');
const registerFaceController = require('../backend/controllers/FaceController');
const registerFileController = require('../backend/controllers/FileController');
const registerIntegrationController = require('../backend/controllers/IntegrationController');
const registerConnectorController = require('../backend/controllers/ConnectorController');
const registerKnowledgeController = require('../backend/controllers/KnowledgeController');
const registerMemoryController = require('../backend/controllers/MemoryController');
const registerSchedulerController = require('../backend/controllers/SchedulerController');
const registerSecurityController = require('../backend/controllers/SecurityController');
const registerSystemController = require('../backend/controllers/SystemController');
const registerVoiceController = require('../backend/controllers/VoiceController');
const registerWindowController = require('../backend/controllers/WindowController');

function createHarness() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-ipc-wiring-'));
  const handles = new Map();
  const ons = new Map();

  const ipcMain = {
    handle(channel, fn) { handles.set(channel, fn); },
    on(channel, fn) { ons.set(channel, fn); },
  };

  const approvedRendererUrl = 'file:///app/renderer/index.html';
  const approvedVerifierUrl = 'file:///app/renderer/face-verifier.html';

  const mainFrame = { url: approvedRendererUrl, isDestroyed: () => false };
  const webContents = {
    id: 1,
    mainFrame,
    isDestroyed: () => false,
    send() {},
  };
  const mainWindow = {
    webContents,
    isDestroyed: () => false,
    isMaximized: () => false,
    maximize() {},
    unmaximize() {},
    minimize() {},
    hide() {},
    show() {},
    focus() {},
  };

  const verifierFrame = { url: approvedVerifierUrl, isDestroyed: () => false };
  const verifierWebContents = {
    id: 2,
    mainFrame: verifierFrame,
    isDestroyed: () => false,
    send() {},
  };

  const sessionState = createSessionState({ initial: SESSION_STATES.LOCKED });
  const willQuitHandlers = [];
  const app = {
    getPath: () => tempDir,
    getAppPath: () => path.join(__dirname, '..'),
    on() {},
    once(event, fn) {
      if (event === 'will-quit' && typeof fn === 'function') willQuitHandlers.push(fn);
    },
    quit() {},
  };
  const paths = { userData: tempDir };
  const secAudit = () => {};
  const secCheckRate = () => true;
  const dialog = {
    async showOpenDialog() { return { canceled: true, filePaths: [] }; },
    async showSaveDialog() { return { canceled: true, filePath: null }; },
    async showMessageBox() { return { response: 1 }; },
  };
  const shell = { async openExternal() {} };

  const guard = createIpcGuard({
    ipcMain,
    getMainWindow: () => mainWindow,
    approvedRendererUrl,
    getVerifierWebContents: () => verifierWebContents,
    approvedVerifierUrl,
    sessionState,
    audit: secAudit,
    strictPolicy: true,
  });
  guard.install();

  const fakeVoicePolicy = {
    status: () => ({ ok: true }),
    setWakeWordEnabled: () => ({ ok: true }),
    armCapture: () => ({ ok: false, error: 'stub' }),
    disarmCapture: () => ({ ok: true }),
    issueTranscriptionLease: () => ({ ok: false, error: 'stub' }),
    consumeTranscriptionLease: () => ({ ok: false, error: 'stub' }),
  };

  const agentCtrl = registerAgentController({
    ipcMain,
    app,
    paths,
    secAudit,
    secCheckRate,
    mainWindowProvider: () => mainWindow,
    createRuntime: () => ({
      runTask: async () => null,
      cancelTask: async () => null,
      approveTask: async () => null,
    }),
    listModels: async () => [],
  });

  const fakePlatform = {
    binaries: { resolve: () => null },
    shell: {
      launch: () => { throw new Error('test stub shell launch'); },
      run: async () => ({ ok: false, error: 'stub' }),
    },
    apps: {
      open: async () => ({ ok: false, error: 'stub' }),
      openUrl: async () => ({ ok: false, error: 'stub' }),
    },
    paths: { userData: tempDir, temp: tempDir },
  };

  const prevTestMode = process.env.JARVIS_TEST_MODE;
  process.env.JARVIS_TEST_MODE = '1';

  registerAIController({
    ipcMain,
    app,
    paths,
    platform: fakePlatform,
    mainWindowProvider: () => mainWindow,
    secAudit,
    secCheckRate,
    voicePolicy: fakeVoicePolicy,
    httpClient: {
      request() { throw new Error('network disabled in test'); },
    },
    fetchImpl: async () => { throw new Error('network disabled in test'); },
    enableTelemetry: false,
  });

  registerAmbientController({ ipcMain, ambientService: null });
  registerBrowserController({ ipcMain, browserDriver: null, secAudit });
  registerClipboardController({ ipcMain, clipboard: { writeText() {} } });
  registerDocumentController({
    ipcMain,
    documentIndex: null,
    dialog,
    mainWindowProvider: () => mainWindow,
    secAudit,
  });
  registerFaceController({
    ipcMain,
    app,
    paths,
    faceStore: { getStatus: async () => ({ enrolled: false }), remove: async () => ({ ok: true }) },
    faceModelServer: { getBaseUrl: () => null },
    sessionState,
    faceEnrollmentState: {
      isActive: () => false,
      start: () => ({ ok: true }),
      cancel: () => ({ ok: true }),
    },
    secAudit,
    mainWindowProvider: () => mainWindow,
    verifier: { start: async () => ({ ok: false, error: 'stub' }), cancel: () => ({ ok: true }) },
    armCamera: () => ({ ok: false }),
    disarmCamera: () => ({ ok: true }),
    isCameraArmed: () => false,
    sendRenderer: () => {},
  });
  registerFileController({
    ipcMain,
    app,
    paths,
    mainWindowProvider: () => mainWindow,
    secAudit,
    projectRegistry: {
      open: () => null,
      list: () => [],
      resolve: () => null,
      close: () => true,
      getActive: () => null,
    },
    nativeDialog: dialog,
    auditStatus: () => ({ durable: true }),
  });
  registerIntegrationController({ ipcMain, integrationService: null, secAudit });
  registerConnectorController({
    ipcMain,
    connectorRegistry: null,
    sessionState,
    auditStatus: () => ({ durable: true }),
    secAudit,
  });
  registerKnowledgeController({ ipcMain, app, paths, secAudit, secCheckRate });
  registerMemoryController({
    ipcMain,
    app,
    JarvisMemory: null,
    MemoryStore: {
      list: async () => [],
      add: async () => null,
      update: async () => null,
      remove: async () => true,
      clear: async () => ({ cleared: true }),
      exportAll: async () => ({ items: [] }),
      retrieve: async () => [],
      recordConversation: async () => ({ ok: true }),
      stats: async () => ({ total: 0 }),
    },
  });
  registerSchedulerController({
    ipcMain,
    Scheduler: {
      addJob: async () => ({}),
      removeJob: async () => true,
      listJobs: () => [],
      listRuns: () => [],
      getSettings: () => ({}),
      updateSettings: async () => ({}),
    },
  });
  registerSecurityController({
    ipcMain,
    app,
    paths,
    dialog,
    mainWindowProvider: () => mainWindow,
    secAudit,
    sessionState,
    auditStatus: () => ({ durable: true }),
  });
  registerSystemController({
    ipcMain,
    app,
    paths,
    mainWindowProvider: () => mainWindow,
    secAudit,
    secCheckRate,
    sessionState,
    nativeDialog: dialog,
    externalShell: shell,
    platform: fakePlatform,
  });
  registerVoiceController({
    ipcMain,
    voicePolicy: fakeVoicePolicy,
    mainWindowProvider: () => mainWindow,
    secAudit,
  });
  registerWindowController({
    ipcMain,
    app,
    mainWindowProvider: () => mainWindow,
    secAudit,
    sessionState,
  });

  // Channels wired directly in main.js
  ipcMain.on('agent-approval-notify', () => {});
  ipcMain.handle('sec-audit-read', async () => ({ ok: true, entries: [] }));

  const rendererEvent = { sender: webContents, senderFrame: mainFrame };
  const verifierEvent = { sender: verifierWebContents, senderFrame: verifierFrame };

  return {
    tempDir,
    handles,
    ons,
    sessionState,
    rendererEvent,
    verifierEvent,
    cleanup() {
      if (prevTestMode === undefined) delete process.env.JARVIS_TEST_MODE;
      else process.env.JARVIS_TEST_MODE = prevTestMode;
      for (const handler of willQuitHandlers) {
        try { handler(); } catch (_) {}
      }
      if (typeof agentCtrl?.destroy === 'function') agentCtrl.destroy();
      fs.rmSync(tempDir, { recursive: true, force: true });
    },
  };
}

test('S1-08 IPC contract: 100% 1:1 parity between registered channels and IPC_POLICY', () => {
  const h = createHarness();
  try {
    const registered = new Set([...h.handles.keys(), ...h.ons.keys()]);
    const missingFromPolicy = [...registered].filter(ch => !Object.prototype.hasOwnProperty.call(IPC_POLICY, ch));
    const orphanInPolicy = POLICY_CHANNELS.filter(ch => !registered.has(ch));

    assert.deepEqual(missingFromPolicy, []);
    assert.deepEqual(orphanInPolicy, [], `Policy channels without handler: ${orphanInPolicy.join(', ')}`);

    for (const channel of POLICY_CHANNELS) {
      const policy = IPC_POLICY[channel];
      if (policy.kind === 'invoke') {
        assert.equal(h.handles.has(channel), true, `${channel} must use ipcMain.handle`);
      } else {
        assert.equal(h.ons.has(channel), true, `${channel} must use ipcMain.on`);
      }
    }
  } finally {
    h.cleanup();
  }
});

test('S1-08 IPC contract: locked session fails closed on every privileged channel', async () => {
  const h = createHarness();
  try {
    assert.equal(h.sessionState.state, SESSION_STATES.LOCKED);
    for (const [channel, fn] of h.handles.entries()) {
      const policy = IPC_POLICY[channel];
      if (policy.states.includes(SESSION_STATES.LOCKED)) continue;
      const event = policy.surface === 'verifier' ? h.verifierEvent : h.rendererEvent;
      const res = await fn(event, {});
      assert.equal(res && res.ok, false, `${channel} must fail while LOCKED`);
      assert.equal(res && res.code, 'SESSION_LOCKED', `${channel} must return SESSION_LOCKED`);
    }
  } finally {
    h.cleanup();
  }
});

test('S1-08 IPC contract: unlocked invoke handlers never crash with destructuring TypeError on null payload', async () => {
  const h = createHarness();
  try {
    h.sessionState.unlock('test-unlock');
    for (const [channel, fn] of h.handles.entries()) {
      const policy = IPC_POLICY[channel];
      if (!policy.states.includes(SESSION_STATES.UNLOCKED)) continue;
      const event = policy.surface === 'verifier' ? h.verifierEvent : h.rendererEvent;
      try {
        await fn(event, null);
      } catch (err) {
        const msg = err && err.message ? err.message : '';
        assert.equal(
          err instanceof TypeError && /(cannot destructure|reading .* of null|reading .* of undefined)/i.test(msg),
          false,
          `${channel} crashed with null-payload TypeError: ${msg}`,
        );
      }
    }
  } finally {
    h.cleanup();
  }
});
