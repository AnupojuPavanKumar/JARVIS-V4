'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  GoogleHttpError,
  computeBackoffMs,
  createGoogleHttpClient,
  parseRetryAfter,
  validateGoogleUrl,
} = require('../core/connectors/google-http');

function fakeResponse(status, body = null, headers = {}) {
  const map = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]));
  const text = body === null ? '' : (typeof body === 'string' ? body : JSON.stringify(body));
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: name => map.get(String(name).toLowerCase()) ?? null },
    async text() { return text; },
  };
}

test('E2-04 URL allowlist rejects non-Google hosts, non-HTTPS, credentials, and custom ports', () => {
  assert.equal(validateGoogleUrl('https://gmail.googleapis.com/gmail/v1/users/me/messages').hostname, 'gmail.googleapis.com');
  assert.equal(validateGoogleUrl('https://www.googleapis.com/calendar/v3/calendars/primary/events').hostname, 'www.googleapis.com');
  assert.equal(validateGoogleUrl('https://oauth2.googleapis.com/token').hostname, 'oauth2.googleapis.com');

  assert.throws(() => validateGoogleUrl('https://evil.example/gmail/v1/users/me/messages'), /Disallowed host/i);
  assert.throws(() => validateGoogleUrl('https://gmail.googleapis.com.evil.example/x'), /Disallowed host/i);
  assert.throws(() => validateGoogleUrl('http://gmail.googleapis.com/x'), /HTTPS/i);
  assert.throws(() => validateGoogleUrl('https://user:pass@gmail.googleapis.com/x'), /credentials/i);
  assert.throws(() => validateGoogleUrl('https://gmail.googleapis.com:8443/x'), /443/i);
  assert.throws(() => validateGoogleUrl('http://127.0.0.1:11434/api/tags'), /HTTPS|Disallowed/i);
});

test('E2-04 backoff, jitter, and Retry-After bounds stay clamped', () => {
  assert.equal(parseRetryAfter('2', 1000, 8000), 2000);
  assert.equal(parseRetryAfter('999', 1000, 8000), 8000);
  assert.equal(parseRetryAfter(new Date(5000).toUTCString(), 1000, 8000), 4000);
  assert.equal(parseRetryAfter('not-a-date', 1000, 8000), null);

  assert.equal(computeBackoffMs({ attempt: 0, baseDelayMs: 200, maxBackoffMs: 1000, random: () => 0 }), 100);
  assert.equal(computeBackoffMs({ attempt: 0, baseDelayMs: 200, maxBackoffMs: 1000, random: () => 1 }), 200);
  assert.equal(computeBackoffMs({ attempt: 5, baseDelayMs: 200, maxBackoffMs: 1000, random: () => 1 }), 1000);
  assert.equal(computeBackoffMs({ attempt: 0, baseDelayMs: 200, maxBackoffMs: 1000, retryAfterMs: 750 }), 750);
});

test('E2-04 retries GET on 429/503 with Retry-After, never blindly retries POST, and logs redacted metadata', async () => {
  const logs = [];
  const sleeps = [];
  let calls = 0;
  const client = createGoogleHttpClient({
    logger: entry => logs.push(entry),
    sleep: async ms => { sleeps.push(ms); },
    random: () => 0,
    getAccessToken: async () => 'super-secret-bearer',
    fetchImpl: async (_url, init) => {
      calls += 1;
      assert.equal(init.redirect, 'error');
      assert.equal(init.headers.Authorization, 'Bearer super-secret-bearer');
      if (calls === 1) return fakeResponse(429, { error: { message: 'secret body' } }, { 'Retry-After': '1' });
      if (calls === 2) return fakeResponse(503, {});
      return fakeResponse(200, { messages: [{ id: 'm1' }] });
    },
  });

  const res = await client.request('https://gmail.googleapis.com/gmail/v1/users/me/messages?q=private-query');
  assert.equal(res.status, 200);
  assert.equal(calls, 3);
  assert.deepEqual(sleeps, [1000, 250]);

  const logBlob = JSON.stringify(logs);
  assert.equal(logBlob.includes('super-secret-bearer'), false);
  assert.equal(logBlob.includes('private-query'), false);
  assert.equal(logBlob.includes('secret body'), false);
  assert.equal(logs[2].method, 'GET');
  assert.equal(logs[2].path, '/gmail/v1/users/me/messages');
  assert.equal(logs[2].status, 200);
  assert.equal(typeof logs[2].latencyMs, 'number');

  // Non-idempotent POST must not retry on 503.
  let postCalls = 0;
  const postClient = createGoogleHttpClient({
    sleep: async () => { throw new Error('must not sleep on POST'); },
    fetchImpl: async () => { postCalls += 1; return fakeResponse(503, {}); },
  });
  await assert.rejects(
    () => postClient.request('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', { method: 'POST', body: { raw: 'x' } }),
    err => err instanceof GoogleHttpError && err.status === 503
  );
  assert.equal(postCalls, 1);
});

test('E2-04 401 refreshes once then fails; 403 distinguishes quota from forbidden', async () => {
  const refreshCalls = [];
  let seq = 0;
  const client401 = createGoogleHttpClient({
    getAccessToken: async ({ forceRefresh }) => {
      refreshCalls.push(forceRefresh);
      return forceRefresh ? 'fresh-tok' : 'old-tok';
    },
    fetchImpl: async (_url, init) => {
      seq += 1;
      if (seq === 1) {
        assert.equal(init.headers.Authorization, 'Bearer old-tok');
        return fakeResponse(401, {});
      }
      assert.equal(init.headers.Authorization, 'Bearer fresh-tok');
      return fakeResponse(401, {});
    },
  });
  await assert.rejects(
    () => client401.request('https://gmail.googleapis.com/gmail/v1/users/me/profile'),
    err => err instanceof GoogleHttpError && err.code === 'unauthorized' && err.status === 401
  );
  assert.deepEqual(refreshCalls, [false, true]);
  assert.equal(seq, 2);

  // Daily quota 403 fails immediately without retrying.
  let dailyCalls = 0;
  const clientQuota = createGoogleHttpClient({
    sleep: async () => { throw new Error('must not retry daily quota'); },
    fetchImpl: async () => {
      dailyCalls += 1;
      return fakeResponse(403, { error: { errors: [{ reason: 'dailyLimitExceeded' }] } });
    },
  });
  await assert.rejects(
    () => clientQuota.request('https://www.googleapis.com/calendar/v3/users/me/calendarList'),
    err => err instanceof GoogleHttpError && err.code === 'quota-exceeded' && err.quotaExceeded === true
  );
  assert.equal(dailyCalls, 1);

  // Scope/permission 403 reports forbidden.
  const clientForbidden = createGoogleHttpClient({
    fetchImpl: async () => fakeResponse(403, { error: { errors: [{ reason: 'insufficientPermissions' }] } }),
  });
  await assert.rejects(
    () => clientForbidden.request('https://www.googleapis.com/calendar/v3/users/me/calendarList'),
    err => err instanceof GoogleHttpError && err.code === 'forbidden'
  );
});

test('E2-04 enforces timeout, abort, pagination bounds, and loop detection', async () => {
  const timeoutClient = createGoogleHttpClient({
    timeoutMs: 25,
    maxRetries: 0,
    fetchImpl: async (_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    }),
  });
  await assert.rejects(
    () => timeoutClient.request('https://gmail.googleapis.com/gmail/v1/users/me/messages'),
    err => err instanceof GoogleHttpError && err.code === 'timeout'
  );

  const ac = new AbortController();
  ac.abort();
  await assert.rejects(
    () => timeoutClient.request('https://gmail.googleapis.com/gmail/v1/users/me/messages', { signal: ac.signal }),
    err => err instanceof GoogleHttpError && err.code === 'cancelled'
  );

  let page = 0;
  const pageClient = createGoogleHttpClient({
    fetchImpl: async url => {
      page += 1;
      const parsed = new URL(url);
      if (page === 1) return fakeResponse(200, { items: [1, 2], nextPageToken: 'p2' });
      assert.equal(parsed.searchParams.get('pageToken'), 'p2');
      return fakeResponse(200, { items: [3, 4], nextPageToken: 'p3' });
    },
  });
  const paged = await pageClient.paginate('https://www.googleapis.com/calendar/v3/calendars/primary/events', {
    maxPages: 2,
    maxItems: 3,
  });
  assert.deepEqual(paged.items, [1, 2, 3]);
  assert.equal(paged.pagesFetched, 2);
  assert.equal(paged.truncated, true);

  // Repeated page token fails closed instead of looping forever.
  const loopClient = createGoogleHttpClient({
    fetchImpl: async () => fakeResponse(200, { items: [1], nextPageToken: 'same' }),
  });
  await assert.rejects(
    () => loopClient.paginate('https://www.googleapis.com/calendar/v3/calendars/primary/events', { maxPages: 5 }),
    err => err instanceof GoogleHttpError && err.code === 'pagination-loop'
  );
});

test('E2-04 enforces timeout during stalled response body and cancels oversized chunked streams', async () => {
  const stalledBodyClient = createGoogleHttpClient({
    timeoutMs: 25,
    maxRetries: 0,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      headers: { get: () => null },
      async text() { return new Promise(() => {}); },
    }),
  });
  await assert.rejects(
    () => stalledBodyClient.request('https://gmail.googleapis.com/gmail/v1/users/me/messages'),
    err => err instanceof GoogleHttpError && err.code === 'timeout'
  );

  let canceled = false;
  let reads = 0;
  const chunkClient = createGoogleHttpClient({
    maxResponseBytes: 10,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      headers: { get: () => null },
      body: {
        getReader() {
          return {
            async read() {
              reads += 1;
              return { done: false, value: Buffer.from('123456') };
            },
            async cancel() { canceled = true; },
            releaseLock() {},
          };
        },
      },
    }),
  });
  await assert.rejects(
    () => chunkClient.request('https://gmail.googleapis.com/gmail/v1/users/me/messages'),
    err => err instanceof GoogleHttpError && err.code === 'response-too-large'
  );
  assert.equal(canceled, true);
  assert.equal(reads, 2);
});

test('E2-04 strips caller authorization headers, preserves 429/403 status over bad bodies, and checks all 403 errors', async () => {
  let seenHeaders = null;
  const noTokenClient = createGoogleHttpClient({
    fetchImpl: async (_url, init) => {
      seenHeaders = init.headers;
      return fakeResponse(200, { ok: true });
    },
  });
  await noTokenClient.request('https://gmail.googleapis.com/gmail/v1/users/me/profile', {
    headers: { authorization: 'Bearer spoofed', AUTHORIZATION: 'Bearer spoofed2', 'X-Test': '1' },
  });
  assert.equal(Object.keys(seenHeaders).some(k => k.toLowerCase() === 'authorization'), false);
  assert.equal(seenHeaders['X-Test'], '1');

  const withTokenClient = createGoogleHttpClient({
    getAccessToken: async () => 'real-tok',
    fetchImpl: async (_url, init) => {
      seenHeaders = init.headers;
      return fakeResponse(200, { ok: true });
    },
  });
  await withTokenClient.request('https://gmail.googleapis.com/gmail/v1/users/me/profile', {
    headers: { authorization: 'Bearer spoofed' },
  });
  assert.equal(seenHeaders.Authorization, 'Bearer real-tok');
  assert.deepEqual(Object.keys(seenHeaders).filter(k => k.toLowerCase() === 'authorization'), ['Authorization']);

  // Oversized 429 body must not mask rate-limited status.
  const huge429Client = createGoogleHttpClient({
    maxRetries: 0,
    maxResponseBytes: 5,
    fetchImpl: async () => fakeResponse(429, 'x'.repeat(50)),
  });
  await assert.rejects(
    () => huge429Client.request('https://gmail.googleapis.com/gmail/v1/users/me/messages'),
    err => err instanceof GoogleHttpError && err.code === 'rate-limited' && err.status === 429
  );

  // Oversized 403 body must fall back to forbidden instead of response-too-large.
  const huge403Client = createGoogleHttpClient({
    maxResponseBytes: 5,
    fetchImpl: async () => fakeResponse(403, 'x'.repeat(50)),
  });
  await assert.rejects(
    () => huge403Client.request('https://gmail.googleapis.com/gmail/v1/users/me/messages'),
    err => err instanceof GoogleHttpError && err.code === 'forbidden' && err.status === 403
  );

  // Transient rateLimitExceeded after another error entry retries and succeeds.
  let quotaCalls = 0;
  const retry403Client = createGoogleHttpClient({
    sleep: async () => {},
    fetchImpl: async () => {
      quotaCalls += 1;
      if (quotaCalls === 1) {
        return fakeResponse(403, { error: { errors: [{ reason: 'other' }, { reason: 'rateLimitExceeded' }] } });
      }
      return fakeResponse(200, { ok: true });
    },
  });
  const res = await retry403Client.request('https://www.googleapis.com/calendar/v3/users/me/calendarList');
  assert.equal(res.status, 200);
  assert.equal(quotaCalls, 2);
});

test('E2-04 exhausts network retries, aborts during backoff sleep, and validates client bounds', async () => {
  let netCalls = 0;
  const netClient = createGoogleHttpClient({
    maxRetries: 2,
    sleep: async () => {},
    fetchImpl: async () => {
      netCalls += 1;
      throw new Error('socket hang up');
    },
  });
  await assert.rejects(
    () => netClient.request('https://gmail.googleapis.com/gmail/v1/users/me/messages'),
    err => err instanceof GoogleHttpError && err.code === 'network-error' && err.retryable === true
  );
  assert.equal(netCalls, 3);

  const ac = new AbortController();
  const sleepAbortClient = createGoogleHttpClient({
    maxRetries: 2,
    baseDelayMs: 5000,
    maxBackoffMs: 5000,
    fetchImpl: async () => {
      setTimeout(() => ac.abort(), 15);
      return fakeResponse(503, {});
    },
  });
  await assert.rejects(
    () => sleepAbortClient.request('https://gmail.googleapis.com/gmail/v1/users/me/messages', { signal: ac.signal }),
    err => err instanceof GoogleHttpError && err.code === 'cancelled'
  );

  assert.throws(() => createGoogleHttpClient({ fetchImpl: async () => fakeResponse(200), baseDelayMs: -1 }), RangeError);
  assert.throws(() => createGoogleHttpClient({ fetchImpl: async () => fakeResponse(200), maxBackoffMs: NaN }), RangeError);
  assert.throws(() => createGoogleHttpClient({ fetchImpl: async () => fakeResponse(200), maxResponseBytes: 0 }), RangeError);
});

test('E2-04 stops before fetch on abort during token load or 0ms retry, cancels skipped error bodies, and reads Headers instances', async () => {
  // Abort during getAccessToken must not call fetchImpl.
  const tokenAc = new AbortController();
  let tokenFetchCalls = 0;
  const tokenAbortClient = createGoogleHttpClient({
    getAccessToken: async () => {
      tokenAc.abort();
      return 'tok';
    },
    fetchImpl: async () => {
      tokenFetchCalls += 1;
      return fakeResponse(200, {});
    },
  });
  await assert.rejects(
    () => tokenAbortClient.request('https://gmail.googleapis.com/gmail/v1/users/me/messages', { signal: tokenAc.signal }),
    err => err instanceof GoogleHttpError && err.code === 'cancelled'
  );
  assert.equal(tokenFetchCalls, 0);

  // Abort right before a 0ms retry sleep must not start a second fetch.
  const zeroAc = new AbortController();
  let zeroCalls = 0;
  const zeroRetryClient = createGoogleHttpClient({
    maxRetries: 2,
    baseDelayMs: 0,
    fetchImpl: async () => {
      zeroCalls += 1;
      zeroAc.abort();
      return fakeResponse(503, {}, { 'Retry-After': '0' });
    },
  });
  await assert.rejects(
    () => zeroRetryClient.request('https://gmail.googleapis.com/gmail/v1/users/me/messages', { signal: zeroAc.signal }),
    err => err instanceof GoogleHttpError && err.code === 'cancelled'
  );
  assert.equal(zeroCalls, 1);

  // Unread bodies on skipped non-403 error statuses are canceled before retrying.
  const canceledStatuses = [];
  let statusCall = 0;
  const cancelClient = createGoogleHttpClient({
    sleep: async () => {},
    fetchImpl: async () => {
      statusCall += 1;
      if (statusCall === 1) {
        return { ok: false, status: 429, headers: { get: () => null }, body: { async cancel() { canceledStatuses.push(429); } } };
      }
      if (statusCall === 2) {
        return { ok: false, status: 503, headers: { get: () => null }, body: { async cancel() { canceledStatuses.push(503); } } };
      }
      return fakeResponse(200, { ok: true });
    },
  });
  await cancelClient.request('https://gmail.googleapis.com/gmail/v1/users/me/messages');
  assert.deepEqual(canceledStatuses, [429, 503]);

  // Headers instances preserve non-auth headers and still strip authorization.
  let seenHeaders = null;
  const headersClient = createGoogleHttpClient({
    getAccessToken: async () => 'real-tok',
    fetchImpl: async (_url, init) => {
      seenHeaders = init.headers;
      return fakeResponse(200, { ok: true });
    },
  });
  await headersClient.request('https://gmail.googleapis.com/gmail/v1/users/me/profile', {
    headers: new Headers({ authorization: 'Bearer spoofed', 'If-None-Match': 'etag1' }),
  });
  assert.equal(seenHeaders['if-none-match'], 'etag1');
  assert.equal(seenHeaders.Authorization, 'Bearer real-tok');
  assert.deepEqual(Object.keys(seenHeaders).filter(k => k.toLowerCase() === 'authorization'), ['Authorization']);
});
