'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const registerAIController = require('../backend/controllers/AIController');
const { createIpcGuard } = require('../backend/security/ipc-guard');
const { createSessionState } = require('../backend/security/session-state');

const APPROVED_URL = 'file:///app/renderer/index.html';

function makeHarness({
  initialSessionState = 'unlocked',
  httpClient = null,
  fetchImpl = null,
  rateAllowed = true,
} = {}) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-ai-controller-test-'));
  const handles = new Map();
  const listeners = new Map();
  const sentToRenderer = [];
  const audits = [];
  const quitListeners = [];

  const mainFrame = {
    url: APPROVED_URL,
    isDestroyed: () => false,
  };
  const webContents = {
    mainFrame,
    isDestroyed: () => false,
    send(channel, payload) {
      sentToRenderer.push({ channel, payload });
    },
  };
  const mainWindow = {
    webContents,
    isDestroyed: () => false,
  };

  const ipcMain = {
    handle(channel, fn) { handles.set(channel, fn); },
    on(channel, fn) { listeners.set(channel, fn); },
  };
  const sessionState = createSessionState({
    initial: initialSessionState,
    audit: (action, detail, verdict) => audits.push({ action, detail, verdict }),
  });

  createIpcGuard({
    ipcMain,
    getMainWindow: () => mainWindow,
    approvedRendererUrl: APPROVED_URL,
    sessionState,
    audit: (action, detail, verdict) => audits.push({ action, detail, verdict }),
    strictPolicy: true,
  }).install();

  const app = {
    getPath: () => tempDir,
    getAppPath: () => path.join(__dirname, '..'),
    once(event, fn) { quitListeners.push({ event, fn }); },
  };

  const prevTestMode = process.env.JARVIS_TEST_MODE;
  process.env.JARVIS_TEST_MODE = '1';
  try {
    registerAIController({
      ipcMain,
      app,
      paths: { userData: tempDir, temp: tempDir },
      mainWindowProvider: () => mainWindow,
      secAudit: (action, detail, verdict) => audits.push({ action, detail, verdict }),
      secCheckRate: () => rateAllowed,
      voicePolicy: null,
      httpClient: httpClient || { request() { throw new Error('unexpected httpClient'); } },
      fetchImpl: fetchImpl || (async () => { throw new Error('unexpected fetch'); }),
      dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
      enableTelemetry: false,
    });
  } finally {
    if (prevTestMode === undefined) delete process.env.JARVIS_TEST_MODE;
    else process.env.JARVIS_TEST_MODE = prevTestMode;
  }

  const trustedEvent = (overrides = {}) => ({
    sender: webContents,
    senderFrame: mainFrame,
    ...overrides,
  });

  return {
    tempDir,
    sessionState,
    sentToRenderer,
    audits,
    quitListeners,
    trustedEvent,
    invoke(channel, ...args) {
      const handler = handles.get(channel);
      assert.ok(handler, `Missing handle for ${channel}`);
      return handler(trustedEvent(), ...args);
    },
    invokeWithEvent(channel, event, ...args) {
      const handler = handles.get(channel);
      assert.ok(handler, `Missing handle for ${channel}`);
      return handler(event, ...args);
    },
    send(channel, ...args) {
      const listener = listeners.get(channel);
      assert.ok(listener, `Missing on() listener for ${channel}`);
      const event = trustedEvent();
      listener(event, ...args);
      return event;
    },
    sendWithEvent(channel, event, ...args) {
      const listener = listeners.get(channel);
      assert.ok(listener, `Missing on() listener for ${channel}`);
      listener(event, ...args);
      return event;
    },
    cleanup() {
      for (const entry of quitListeners) {
        if (entry.event === 'will-quit') entry.fn();
      }
      fs.rmSync(tempDir, { recursive: true, force: true });
    },
  };
}

function makeFakeHttp() {
  const requests = [];
  return {
    requests,
    request(options, onResponse) {
      const req = new EventEmitter();
      req.options = options;
      req.written = [];
      req.destroyed = false;
      req.ended = false;
      req.write = chunk => req.written.push(chunk);
      req.end = () => { req.ended = true; };
      req.destroy = () => { req.destroyed = true; };

      const res = new EventEmitter();
      res.statusCode = 200;
      res.resume = () => {};
      req._respond = (statusCode, chunks = []) => {
        res.statusCode = statusCode;
        onResponse(res);
        for (const chunk of chunks) {
          if (req.destroyed) break;
          res.emit('data', Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        if (!req.destroyed) res.emit('end');
      };
      req._startResponse = (statusCode = 200) => {
        res.statusCode = statusCode;
        onResponse(res);
        return res;
      };

      requests.push(req);
      return req;
    },
  };
}

test('S1-01: ollama-stream-start and end work behind ipcGuard without ReferenceError', () => {
  const fakeHttp = makeFakeHttp();
  const h = makeHarness({ httpClient: fakeHttp });
  try {
    h.send('ollama-stream-start', {
      reqId: 'req_1',
      path: '/api/chat',
      method: 'POST',
      body: { model: 'llama3.1:8b', messages: [] },
    });
    assert.equal(fakeHttp.requests.length, 1);
    assert.equal(fakeHttp.requests[0].options.path, '/api/chat');
    assert.equal(fakeHttp.requests[0].options.method, 'POST');

    fakeHttp.requests[0]._respond(200, ['{"message":{"content":"hi"}}']);
    assert.deepEqual(h.sentToRenderer, [
      { channel: 'ollama-stream-chunk', payload: { reqId: 'req_1', chunk: '{"message":{"content":"hi"}}' } },
      { channel: 'ollama-stream-end', payload: { reqId: 'req_1' } },
    ]);
  } finally {
    h.cleanup();
  }
});

test('S1-01: ollama-stream-abort destroys active stream and blocks unknown reqId', () => {
  const fakeHttp = makeFakeHttp();
  const h = makeHarness({ httpClient: fakeHttp });
  try {
    h.send('ollama-stream-start', { reqId: 'req_abort', path: '/api/generate' });
    const req = fakeHttp.requests[0];
    assert.equal(req.destroyed, false);

    h.send('ollama-stream-abort', { reqId: 'req_abort' });
    assert.equal(req.destroyed, true);

    h.send('ollama-stream-abort', { reqId: 'nonexistent' });
    assert.ok(h.audits.some(a => a.action === 'IPC_BLOCK' && a.detail === 'ollama-stream-abort'));
  } finally {
    h.cleanup();
  }
});

test('S1-01: ollama-stream-start handles timeouts, duplicate reqIds, and ipcGuard lock checks', () => {
  const fakeHttp = makeFakeHttp();
  const h = makeHarness({ httpClient: fakeHttp });
  try {
    h.send('ollama-stream-start', { reqId: 'dup_1', path: '/api/chat' });
    const first = fakeHttp.requests[0];
    h.send('ollama-stream-start', { reqId: 'dup_1', path: '/api/chat' });
    assert.equal(first.destroyed, true);

    const second = fakeHttp.requests[1];
    second.emit('timeout');
    assert.equal(second.destroyed, true);
    assert.deepEqual(h.sentToRenderer.pop(), {
      channel: 'ollama-stream-error',
      payload: { reqId: 'dup_1', error: 'Timeout' },
    });

    h.sessionState.lock('test');
    const lockedEvent = h.send('ollama-stream-start', { reqId: 'locked_1', path: '/api/chat' });
    assert.equal(lockedEvent.returnValue.ok, false);
    assert.equal(lockedEvent.returnValue.code, 'SESSION_LOCKED');
    assert.equal(fakeHttp.requests.length, 2);
  } finally {
    h.cleanup();
  }
});

test('S1-01: ollama-fetch validates payload, path, HTTP method, and response size', async () => {
  const fakeHttp = makeFakeHttp();
  const h = makeHarness({ httpClient: fakeHttp });
  try {
    const nullRes = await h.invoke('ollama-fetch', null);
    assert.equal(nullRes.ok, false);

    const badPath = await h.invoke('ollama-fetch', { path: '/etc/passwd' });
    assert.equal(badPath.ok, false);
    assert.match(badPath.error, /Forbidden/);

    const badMethod = await h.invoke('ollama-fetch', { path: '/api/tags', method: 'TRACE' });
    assert.equal(badMethod.ok, false);
    assert.match(badMethod.error, /Unsupported/);

    const oversizedPromise = h.invoke('ollama-fetch', { path: '/api/tags', method: 'get' });
    const res = fakeHttp.requests[0]._startResponse(200);
    res.emit('data', Buffer.alloc(8 * 1024 * 1024 + 10));
    const oversized = await oversizedPromise;
    assert.equal(oversized.ok, false);
    assert.match(oversized.error, /maximum size/);
    assert.equal(fakeHttp.requests[0].destroyed, true);
  } finally {
    h.cleanup();
  }
});

test('S1-01: web-search and piper-tts validate non-empty bounded string inputs', async () => {
  const h = makeHarness({
    fetchImpl: async () => ({
      ok: true,
      async text() {
        return `<a rel="nofollow" href="https://example.com" class='result-link'>Title &amp; One</a>
                <td class='result-snippet'>Snippet &quot;text&quot;</td>`;
      },
    }),
  });
  try {
    const badSearch = await h.invoke('web-search', { not: 'string' });
    assert.equal(badSearch.ok, false);

    const goodSearch = await h.invoke('web-search', '  jarvis test  ');
    assert.equal(goodSearch.ok, true);
    assert.equal(goodSearch.results.length, 1);
    assert.equal(goodSearch.results[0].title, 'Title & One');
    assert.equal(goodSearch.results[0].snippet, 'Snippet "text"');

    const badTts = await h.invoke('piper-tts', null);
    assert.equal(badTts.ok, false);

    const hugeTts = await h.invoke('piper-tts', 'a'.repeat(8001));
    assert.equal(hugeTts.ok, false);
    assert.match(hugeTts.error, /exceeds/);
  } finally {
    h.cleanup();
  }
});

test('S1-01: ollama-stream-start emits ollama-stream-error on unserializable body', () => {
  const h = makeHarness();
  try {
    h.send('ollama-stream-start', {
      reqId: 'req_bigint',
      path: '/api/chat',
      method: 'POST',
      body: { bad: 1n },
    });
    const errEvent = h.sentToRenderer.find(msg => msg.channel === 'ollama-stream-error');
    assert.ok(errEvent);
    assert.equal(errEvent.payload.reqId, 'req_bigint');
  } finally {
    h.cleanup();
  }
});
