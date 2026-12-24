'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');

const {
  CALLBACK_HOST,
  CALLBACK_PATH,
  GOOGLE_AUTH_ENDPOINT,
  GOOGLE_TOKEN_ENDPOINT,
  buildAuthorizationUrl,
  generatePkce,
  generateState,
  resolveScopes,
  safeEqual,
  startGoogleOAuthFlow,
} = require('../core/connectors/google-auth');

function createFakeServerHarness() {
  const state = {
    handler: null,
    host: null,
    port: null,
    listening: false,
    closed: false,
    listeners: new Map(),
    errorToEmit: null,
  };

  function emit(event, payload) {
    const list = state.listeners.get(event) || [];
    for (const fn of list) fn(payload);
  }

  const httpModule = {
    createServer(handler) {
      state.handler = handler;
      const server = {
        get listening() { return state.listening; },
        on(event, fn) {
          const list = state.listeners.get(event) || [];
          list.push(fn);
          state.listeners.set(event, list);
          return server;
        },
        listen(port, host, cb) {
          state.port = port || 49152;
          state.host = host;
          if (state.errorToEmit) {
            queueMicrotask(() => emit('error', state.errorToEmit));
            return server;
          }
          state.listening = true;
          queueMicrotask(cb);
          return server;
        },
        address() {
          return { address: state.host, family: 'IPv4', port: state.port };
        },
        closeAllConnections() {},
        close(cb) {
          state.listening = false;
          state.closed = true;
          if (cb) cb();
        },
      };
      return server;
    },
  };

  async function request(urlPath, method = 'GET') {
    let statusCode = 0;
    let headers = {};
    let body = '';
    const res = {
      writeHead(code, hdrs) { statusCode = code; headers = hdrs || {}; },
      end(chunk) { body = String(chunk || ''); },
    };
    state.handler({ method, url: urlPath }, res);
    return { statusCode, headers, body };
  }

  return { state, httpModule, request };
}

test('E2-02 PKCE, state, scope allowlist, and auth URL generation', () => {
  const pkce = generatePkce();
  assert.equal(pkce.method, 'S256');
  const expected = crypto.createHash('sha256').update(pkce.verifier).digest('base64url');
  assert.equal(pkce.challenge, expected);
  assert.notEqual(generateState(), generateState());
  assert.equal(safeEqual('abc123', 'abc123'), true);
  assert.equal(safeEqual('abc123', 'abc124'), false);
  assert.equal(safeEqual('abc', 'abcd'), false);

  assert.throws(() => resolveScopes(['gmail.full_access']), /Unsupported OAuth scope/i);
  assert.throws(() => buildAuthorizationUrl({
    clientId: 'client-1',
    redirectUri: 'https://evil.example/cb',
    scopes: ['openid'],
    state: generateState(),
    codeChallenge: pkce.challenge,
  }), /127\.0\.0\.1/);

  const url = new URL(buildAuthorizationUrl({
    clientId: 'client-123',
    redirectUri: `http://${CALLBACK_HOST}:51234${CALLBACK_PATH}`,
    scopes: ['openid', 'email', 'gmail.readonly'],
    state: 's'.repeat(32),
    codeChallenge: pkce.challenge,
  }));
  assert.equal(url.origin + url.pathname, GOOGLE_AUTH_ENDPOINT);
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(url.searchParams.get('response_type'), 'code');
  assert.equal(url.searchParams.get('access_type'), 'offline');
  assert.match(url.searchParams.get('scope'), /gmail\.readonly/);
});

test('E2-02 OAuth loopback succeeds, exchanges PKCE code, blocks replay, and redacts audit', async () => {
  const harness = createFakeServerHarness();
  const audits = [];
  const fetchCalls = [];
  let openedUrl = null;
  let observedHost = null;
  let faviconRes = null;
  let okRes = null;
  let replayResult = null;

  const flow = startGoogleOAuthFlow({
    clientId: 'desktop-client-id',
    scopes: ['openid', 'email', 'gmail.readonly'],
    httpModule: harness.httpModule,
    audit: (action, detail, verdict) => audits.push({ action, detail, verdict }),
    openExternal: async url => {
      openedUrl = new URL(url);
      observedHost = harness.state.host;
      // Unrelated path (e.g. favicon) must not abort the flow.
      faviconRes = await harness.request('/favicon.ico');
      const state = openedUrl.searchParams.get('state');
      okRes = await harness.request(`${CALLBACK_PATH}?code=secret-auth-code&state=${state}`);
      // Replay attempt after the first callback must be rejected and never exchange twice.
      replayResult = await harness.request(`${CALLBACK_PATH}?code=secret-auth-code&state=${state}`);
    },
    fetchImpl: async (url, init) => {
      fetchCalls.push({ url, init });
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            access_token: 'secret-access-token',
            refresh_token: 'secret-refresh-token',
            expires_in: 3600,
            scope: 'openid email https://www.googleapis.com/auth/gmail.readonly',
            token_type: 'Bearer',
          };
        },
      };
    },
  });

  const result = await flow;
  assert.equal(result.ok, true);
  assert.equal(observedHost, CALLBACK_HOST);
  assert.equal(faviconRes.statusCode, 404);
  assert.equal(okRes.statusCode, 200);
  assert.equal(okRes.headers['Referrer-Policy'], 'no-referrer');
  assert.equal(okRes.headers['Cache-Control'], 'no-store');
  assert.equal(result.tokens.accessToken, 'secret-access-token');
  assert.equal(result.tokens.refreshToken, 'secret-refresh-token');
  assert.equal(replayResult.statusCode, 410);
  assert.equal(harness.state.closed, true);
  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].url, GOOGLE_TOKEN_ENDPOINT);
  assert.equal(fetchCalls[0].init.redirect, 'error');

  const params = new URLSearchParams(fetchCalls[0].init.body);
  assert.equal(params.get('grant_type'), 'authorization_code');
  assert.equal(params.get('code'), 'secret-auth-code');
  const sentChallenge = crypto.createHash('sha256').update(params.get('code_verifier')).digest('base64url');
  assert.equal(sentChallenge, openedUrl.searchParams.get('code_challenge'));

  const auditBlob = JSON.stringify(audits);
  assert.equal(auditBlob.includes('secret-auth-code'), false);
  assert.equal(auditBlob.includes('secret-access-token'), false);
  assert.equal(auditBlob.includes('secret-refresh-token'), false);
  assert.equal(auditBlob.includes(openedUrl.searchParams.get('state')), false);
});

test('E2-02 handles state mismatch, access denial, port conflict, timeout, cancel, and browser error', async () => {
  // Invalid fetchImpl fails before opening the loopback listener.
  const noFetch = createFakeServerHarness();
  await assert.rejects(
    () => startGoogleOAuthFlow({
      clientId: 'c1',
      scopes: ['openid'],
      httpModule: noFetch.httpModule,
      fetchImpl: null,
      openExternal: async () => { throw new Error('must not open browser'); },
    }),
    /fetch implementation/i
  );
  assert.equal(noFetch.state.listening, false);

  // State mismatch returns 400 but leaves listener open for a valid callback.
  const mismatch = createFakeServerHarness();
  let mismatchRes = null;
  let validAfterMismatchRes = null;
  const mismatchFetchCodes = [];
  const mismatchResult = await startGoogleOAuthFlow({
    clientId: 'c1',
    scopes: ['openid'],
    httpModule: mismatch.httpModule,
    fetchImpl: async (_url, init) => {
      mismatchFetchCodes.push(new URLSearchParams(init.body).get('code'));
      return {
        ok: true,
        status: 200,
        async json() { return { access_token: 'ok-after-mismatch', expires_in: 3600 }; },
      };
    },
    openExternal: async url => {
      mismatchRes = await mismatch.request(`${CALLBACK_PATH}?code=evil&state=wrong-state`);
      const validState = new URL(url).searchParams.get('state');
      validAfterMismatchRes = await mismatch.request(`${CALLBACK_PATH}?code=good-code&state=${validState}`);
    },
  });
  assert.equal(mismatchRes.statusCode, 400);
  assert.equal(validAfterMismatchRes.statusCode, 200);
  assert.equal(mismatchResult.ok, true);
  assert.deepEqual(mismatchFetchCodes, ['good-code']);
  assert.equal(mismatch.state.closed, true);

  // Access denial does not reflect untrusted error_description into HTML.
  const denied = createFakeServerHarness();
  let deniedRes = null;
  const deniedResult = await startGoogleOAuthFlow({
    clientId: 'c1',
    scopes: ['openid'],
    httpModule: denied.httpModule,
    openExternal: async url => {
      const state = new URL(url).searchParams.get('state');
      deniedRes = await denied.request(`${CALLBACK_PATH}?error=access_denied&error_description=<script>alert(1)</script>&state=${state}`);
    },
  });
  assert.equal(deniedRes.statusCode, 400);
  assert.equal(deniedRes.body.includes('<script>'), false);
  assert.equal(deniedResult.ok, false);
  assert.equal(deniedResult.code, 'access-denied');
  assert.equal(denied.state.closed, true);

  // Port conflict (EADDRINUSE).
  const conflict = createFakeServerHarness();
  conflict.state.errorToEmit = Object.assign(new Error('in use'), { code: 'EADDRINUSE' });
  const conflictResult = await startGoogleOAuthFlow({
    clientId: 'c1',
    scopes: ['openid'],
    httpModule: conflict.httpModule,
    port: 49152,
    openExternal: async () => { throw new Error('must not open browser'); },
  });
  assert.equal(conflictResult.ok, false);
  assert.equal(conflictResult.code, 'port-conflict');

  // Timeout closes listener.
  const timedOut = createFakeServerHarness();
  const timeoutResult = await startGoogleOAuthFlow({
    clientId: 'c1',
    scopes: ['openid'],
    httpModule: timedOut.httpModule,
    timeoutMs: 25,
    openExternal: async () => {},
  });
  assert.equal(timeoutResult.ok, false);
  assert.equal(timeoutResult.code, 'timeout');
  assert.equal(timedOut.state.closed, true);

  // Cancellation via AbortSignal closes listener.
  const cancelled = createFakeServerHarness();
  const ac = new AbortController();
  const cancelResult = await startGoogleOAuthFlow({
    clientId: 'c1',
    scopes: ['openid'],
    httpModule: cancelled.httpModule,
    signal: ac.signal,
    openExternal: async () => { ac.abort(); },
  });
  assert.equal(cancelResult.ok, false);
  assert.equal(cancelResult.code, 'cancelled');
  assert.equal(cancelled.state.closed, true);

  // Browser launch failure closes listener.
  const browserFail = createFakeServerHarness();
  const browserResult = await startGoogleOAuthFlow({
    clientId: 'c1',
    scopes: ['openid'],
    httpModule: browserFail.httpModule,
    openExternal: async () => { throw new Error('no browser'); },
  });
  assert.equal(browserResult.ok, false);
  assert.equal(browserResult.code, 'browser-error');
  assert.equal(browserFail.state.closed, true);
});

test('E2-02 exchangeAuthorizationCode handles malformed, null expires_in, network error, and abort', async () => {
  const { exchangeAuthorizationCode } = require('../core/connectors/google-auth');
  const base = {
    clientId: 'c1',
    code: 'auth-code',
    codeVerifier: 'v'.repeat(43),
    redirectUri: `http://${CALLBACK_HOST}:51234${CALLBACK_PATH}`,
  };

  for (const badExpiry of [null, '', false, 0, -10, '3600']) {
    const res = await exchangeAuthorizationCode({
      ...base,
      fetchImpl: async (_url, init) => {
        assert.equal(init.redirect, 'error');
        return {
          ok: true,
          status: 200,
          async json() { return { access_token: 'tok', expires_in: badExpiry }; },
        };
      },
    });
    assert.equal(res.ok, true);
    assert.equal(res.tokens.expiresIn, null);
  }

  const missingToken = await exchangeAuthorizationCode({
    ...base,
    fetchImpl: async () => ({ ok: true, status: 200, async json() { return {}; } }),
  });
  assert.equal(missingToken.ok, false);
  assert.equal(missingToken.code, 'token-invalid-response');

  const netErr = await exchangeAuthorizationCode({
    ...base,
    fetchImpl: async () => { throw new Error('socket hang up'); },
  });
  assert.equal(netErr.ok, false);
  assert.equal(netErr.code, 'token-network-error');

  const ac = new AbortController();
  const aborted = await exchangeAuthorizationCode({
    ...base,
    signal: ac.signal,
    fetchImpl: async (_url, init) => {
      ac.abort();
      assert.equal(init.signal.aborted, true);
      throw new Error('aborted');
    },
  });
  assert.equal(aborted.ok, false);
  assert.equal(aborted.code, 'cancelled');
});

test('E2-02 real node:http loopback server binds 127.0.0.1 ephemeral port and closes cleanly', async () => {
  let observedHostname = null;
  let observedPort = 0;
  let callbackStatus = 0;
  let callbackBody = '';
  let callbackTask = null;
  const result = await startGoogleOAuthFlow({
    clientId: 'real-loopback-test',
    scopes: ['openid', 'calendar.readonly'],
    httpModule: http,
    openExternal: url => {
      const parsed = new URL(url);
      const redirect = new URL(parsed.searchParams.get('redirect_uri'));
      observedHostname = redirect.hostname;
      observedPort = Number(redirect.port);
      callbackTask = (async () => {
        const cb = await fetch(`${redirect.origin}${CALLBACK_PATH}?code=real-code&state=${parsed.searchParams.get('state')}`);
        callbackStatus = cb.status;
        callbackBody = await cb.text();
      })();
    },
    fetchImpl: async () => ({
      ok: false,
      status: 400,
      async json() { return { error: 'invalid_grant', error_description: 'leaked-secret-value' }; },
    }),
  });
  await callbackTask;
  assert.equal(observedHostname, '127.0.0.1');
  assert.ok(observedPort > 0);
  assert.equal(callbackStatus, 200);
  assert.match(callbackBody, /Authorization received/);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'token-exchange-failed');
  assert.match(result.error, /invalid_grant/);
  assert.equal(result.error.includes('leaked-secret-value'), false);
});
