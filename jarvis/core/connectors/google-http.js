'use strict';

/**
 * Bounded Google REST HTTP client (`E2-04`).
 *
 * Security invariants:
 * - No Electron imports and no direct `process.env` reads.
 * - Allows HTTPS requests only to `ALLOWED_GOOGLE_HOSTS` with `redirect: 'error'`.
 * - Every request enforces a timeout and honors an external `AbortSignal`.
 * - Retries are bounded, jittered, honor clamped `Retry-After`, and skip
 *   non-idempotent writes unless the caller explicitly marks `idempotent: true`.
 * - HTTP 401 triggers at most one token refresh, then fails closed.
 * - Logs contain only `{ method, path, status, latencyMs, attempt, outcome }`
 *   (no query strings, tokens, headers, or bodies).
 */

const ALLOWED_GOOGLE_HOSTS = Object.freeze([
  'gmail.googleapis.com',
  'www.googleapis.com',
  'oauth2.googleapis.com',
]);

const IDEMPOTENT_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504]);
const QUOTA_REASONS = new Set([
  'rateLimitExceeded',
  'userRateLimitExceeded',
  'quotaExceeded',
  'dailyLimitExceeded',
  'RESOURCE_EXHAUSTED',
]);
const TRANSIENT_QUOTA_REASONS = new Set([
  'rateLimitExceeded',
  'userRateLimitExceeded',
]);

const DEFAULT_TIMEOUT_MS = 15 * 1000;
const DEFAULT_MAX_RETRIES = 3;
const MAX_ALLOWED_RETRIES = 5;
const DEFAULT_BASE_DELAY_MS = 250;
const DEFAULT_MAX_BACKOFF_MS = 8 * 1000;
const DEFAULT_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_PAGES = 10;
const DEFAULT_MAX_ITEMS = 500;

class GoogleHttpError extends Error {
  constructor(code, message, {
    status = null,
    retryable = false,
    quotaExceeded = false,
    retryAfterMs = null,
  } = {}) {
    super(message);
    this.name = 'GoogleHttpError';
    this.code = code;
    this.status = status;
    this.retryable = retryable;
    this.quotaExceeded = quotaExceeded;
    this.retryAfterMs = retryAfterMs;
  }
}

function validateGoogleUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new GoogleHttpError('invalid-url', 'Google API URL must be a non-empty string');
  }
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new GoogleHttpError('invalid-url', 'Google API URL is malformed');
  }
  if (parsed.protocol !== 'https:') {
    throw new GoogleHttpError('disallowed-protocol', 'Google API requests must use HTTPS');
  }
  if (parsed.username || parsed.password) {
    throw new GoogleHttpError('disallowed-url', 'Google API URLs must not include embedded credentials');
  }
  if (parsed.port && parsed.port !== '443') {
    throw new GoogleHttpError('disallowed-port', 'Google API requests must use port 443');
  }
  if (!ALLOWED_GOOGLE_HOSTS.includes(parsed.hostname.toLowerCase())) {
    throw new GoogleHttpError('disallowed-host', `Disallowed host for Google HTTP client: ${parsed.hostname}`);
  }
  return parsed;
}

function parseRetryAfter(value, nowMs = Date.now(), maxBackoffMs = DEFAULT_MAX_BACKOFF_MS) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) {
    const ms = Number(trimmed) * 1000;
    return Number.isFinite(ms) ? Math.min(maxBackoffMs, Math.max(0, ms)) : null;
  }
  const dateMs = Date.parse(trimmed);
  if (!Number.isFinite(dateMs)) return null;
  return Math.min(maxBackoffMs, Math.max(0, dateMs - nowMs));
}

function computeBackoffMs({
  attempt,
  baseDelayMs = DEFAULT_BASE_DELAY_MS,
  maxBackoffMs = DEFAULT_MAX_BACKOFF_MS,
  random = Math.random,
  retryAfterMs = null,
}) {
  if (typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs)) {
    return Math.min(maxBackoffMs, Math.max(0, retryAfterMs));
  }
  const exp = Math.min(maxBackoffMs, baseDelayMs * (2 ** Math.max(0, attempt)));
  const r = Number(random());
  const clamped = Number.isFinite(r) ? Math.min(1, Math.max(0, r)) : 0.5;
  return Math.min(maxBackoffMs, Math.round(exp * (0.5 + clamped * 0.5)));
}

function extractGoogleErrorReason(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const err = payload.error;
  if (!err || typeof err !== 'object') return null;
  if (Array.isArray(err.errors) && err.errors.length > 0) {
    const quotaEntry = err.errors.find(entry => entry && typeof entry.reason === 'string' && QUOTA_REASONS.has(entry.reason));
    if (quotaEntry) return quotaEntry.reason;
    if (typeof err.errors[0]?.reason === 'string') return err.errors[0].reason;
  }
  if (typeof err.status === 'string') return err.status;
  return null;
}

function raceAbort(promise, signal, onAbortCancel) {
  if (!signal) return promise;
  if (signal.aborted) {
    if (onAbortCancel) onAbortCancel();
    return Promise.reject(new Error('aborted'));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      if (onAbortCancel) onAbortCancel();
      reject(new Error('aborted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      value => { signal.removeEventListener('abort', onAbort); resolve(value); },
      err => { signal.removeEventListener('abort', onAbort); reject(err); }
    );
  });
}

function cancelQuietly(target) {
  try {
    if (target && typeof target.cancel === 'function') {
      Promise.resolve(target.cancel()).catch(() => {});
    }
  } catch {
    // Best-effort stream teardown only.
  }
}

function parseJsonOrNull(text) {
  if (!text.trim()) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function readJsonBounded(response, maxBytes, signal = null) {
  if (response.status === 204) return null;
  const lenHeader = response.headers && typeof response.headers.get === 'function'
    ? response.headers.get('content-length')
    : null;
  const trimmedLen = typeof lenHeader === 'string' ? lenHeader.trim() : '';
  if (trimmedLen && /^\d+$/.test(trimmedLen) && Number(trimmedLen) > maxBytes) {
    cancelQuietly(response && response.body);
    throw new GoogleHttpError('response-too-large', 'Google API response exceeded size limit', { status: response.status });
  }
  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const cancelReader = () => cancelQuietly(reader);
    const chunks = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await raceAbort(reader.read(), signal, cancelReader);
        if (done) break;
        if (value === undefined || value === null) continue;
        const buf = typeof value === 'string' ? Buffer.from(value, 'utf8') : value;
        totalBytes += buf.byteLength;
        if (totalBytes > maxBytes) {
          cancelReader();
          throw new GoogleHttpError('response-too-large', 'Google API response exceeded size limit', { status: response.status });
        }
        chunks.push(buf);
      }
    } finally {
      try {
        if (typeof reader.releaseLock === 'function') reader.releaseLock();
      } catch {
        // Ignore if reader is already closed or errored.
      }
    }
    return parseJsonOrNull(Buffer.concat(chunks).toString('utf8'));
  }
  if (typeof response.text === 'function') {
    const text = await raceAbort(response.text(), signal);
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new GoogleHttpError('response-too-large', 'Google API response exceeded size limit', { status: response.status });
    }
    return parseJsonOrNull(text);
  }
  // shortcut: json()-only mocks bypass maxBytes when Content-Length is absent; switch to stream/text if a real transport omits both.
  if (typeof response.json === 'function') {
    try {
      return await raceAbort(response.json(), signal);
    } catch (err) {
      if (signal && signal.aborted) throw err;
      return null;
    }
  }
  return null;
}

function safeLog(logger, entry) {
  try {
    if (typeof logger === 'function') logger(entry);
  } catch {
    // Logging must never break API calls.
  }
}

function defaultSleep(ms, signal) {
  if (signal && signal.aborted) {
    return Promise.reject(new GoogleHttpError('cancelled', 'Google API request was cancelled'));
  }
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    if (typeof timer.unref === 'function') timer.unref();
    function onAbort() {
      clearTimeout(timer);
      reject(new GoogleHttpError('cancelled', 'Google API request was cancelled'));
    }
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

function createGoogleHttpClient({
  fetchImpl = globalThis.fetch,
  getAccessToken = null,
  logger = () => {},
  clock = Date.now,
  sleep = defaultSleep,
  random = Math.random,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxRetries = DEFAULT_MAX_RETRIES,
  baseDelayMs = DEFAULT_BASE_DELAY_MS,
  maxBackoffMs = DEFAULT_MAX_BACKOFF_MS,
  maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES,
} = {}) {
  if (typeof fetchImpl !== 'function') {
    throw new TypeError('GoogleHttpClient requires a fetch implementation');
  }
  if (!Number.isInteger(maxRetries) || maxRetries < 0 || maxRetries > MAX_ALLOWED_RETRIES) {
    throw new RangeError(`maxRetries must be an integer between 0 and ${MAX_ALLOWED_RETRIES}`);
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs < 10) {
    throw new RangeError('timeoutMs must be an integer >= 10');
  }
  if (!Number.isFinite(baseDelayMs) || baseDelayMs < 0) {
    throw new RangeError('baseDelayMs must be a finite number >= 0');
  }
  if (!Number.isFinite(maxBackoffMs) || maxBackoffMs < 0) {
    throw new RangeError('maxBackoffMs must be a finite number >= 0');
  }
  if (!Number.isInteger(maxResponseBytes) || maxResponseBytes < 1) {
    throw new RangeError('maxResponseBytes must be a positive integer');
  }

  async function request(rawUrl, {
    method = 'GET',
    headers = {},
    body = undefined,
    idempotent = undefined,
    signal = null,
  } = {}) {
    const parsed = validateGoogleUrl(rawUrl);
    const upperMethod = String(method || 'GET').toUpperCase();
    const canRetry = idempotent === true || IDEMPOTENT_METHODS.has(upperMethod);
    const safePath = parsed.pathname;
    const elapsed = startMs => Math.max(0, clock() - startMs);

    function classifyFailure(controller, status, startMs, attempt) {
      const latencyMs = elapsed(startMs);
      if (signal && signal.aborted) {
        safeLog(logger, { method: upperMethod, path: safePath, status, latencyMs, attempt, outcome: 'cancelled' });
        throw new GoogleHttpError('cancelled', 'Google API request was cancelled');
      }
      const isTimeout = controller.signal.aborted;
      const outcome = isTimeout ? 'timeout' : 'network-error';
      const message = isTimeout
        ? 'Google API request timed out'
        : 'Google API request failed due to a network error';
      safeLog(logger, { method: upperMethod, path: safePath, status, latencyMs, attempt, outcome });
      if (canRetry && attempt < maxRetries) return { retryAfterMs: null };
      throw new GoogleHttpError(outcome, message, { retryable: canRetry });
    }

    if (signal && signal.aborted) {
      throw new GoogleHttpError('cancelled', 'Google API request was cancelled');
    }

    let refreshed = false;
    let attempt = 0;
    let token = typeof getAccessToken === 'function' ? await getAccessToken({ forceRefresh: false }) : null;

    while (true) {
      if (signal && signal.aborted) {
        throw new GoogleHttpError('cancelled', 'Google API request was cancelled');
      }
      const startMs = clock();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
      const onAbort = () => controller.abort();
      if (signal) {
        if (signal.aborted) controller.abort();
        else signal.addEventListener('abort', onAbort, { once: true });
      }

      let response;
      let nextAction = null;
      try {
        const reqHeaders = {
          Accept: 'application/json',
          ...(body !== undefined && typeof body !== 'string' ? { 'Content-Type': 'application/json' } : {}),
        };
        if (headers && typeof headers === 'object') {
          const entries = typeof headers.entries === 'function' ? headers.entries() : Object.entries(headers);
          for (const [key, value] of entries) {
            if (String(key).toLowerCase() !== 'authorization') reqHeaders[key] = value;
          }
        }
        if (token) reqHeaders.Authorization = `Bearer ${token}`;

        try {
          response = await fetchImpl(parsed.toString(), {
            method: upperMethod,
            headers: reqHeaders,
            ...(body !== undefined ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
            redirect: 'error',
            signal: controller.signal,
          });
        } catch {
          nextAction = classifyFailure(controller, 0, startMs, attempt);
        }

        if (!nextAction) {
          const status = response.status;
          if (response.ok) {
            let data;
            try {
              data = await readJsonBounded(response, maxResponseBytes, controller.signal);
            } catch (err) {
              if (err instanceof GoogleHttpError && !(signal && signal.aborted) && !controller.signal.aborted) {
                safeLog(logger, { method: upperMethod, path: safePath, status, latencyMs: elapsed(startMs), attempt, outcome: 'error' });
                throw err;
              }
              nextAction = classifyFailure(controller, status, startMs, attempt);
            }
            if (!nextAction) {
              safeLog(logger, { method: upperMethod, path: safePath, status, latencyMs: elapsed(startMs), attempt, outcome: 'ok' });
              return { ok: true, status, data, headers: response.headers };
            }
          } else {
            if (status !== 403) cancelQuietly(response && response.body);
            const retryAfterHeader = response.headers && typeof response.headers.get === 'function'
              ? response.headers.get('retry-after')
              : null;
            const retryAfterMs = parseRetryAfter(retryAfterHeader, clock(), maxBackoffMs);
            const latencyMs = elapsed(startMs);

            if (status === 401) {
              safeLog(logger, { method: upperMethod, path: safePath, status, latencyMs, attempt, outcome: 'unauthorized' });
              if (!refreshed && typeof getAccessToken === 'function') {
                refreshed = true;
                nextAction = 'refresh';
              } else {
                throw new GoogleHttpError('unauthorized', 'Google authorization expired or was revoked', { status: 401 });
              }
            } else if (status === 429) {
              safeLog(logger, { method: upperMethod, path: safePath, status, latencyMs, attempt, outcome: 'rate-limited' });
              if (canRetry && attempt < maxRetries) nextAction = { retryAfterMs };
              else {
                throw new GoogleHttpError(
                  'rate-limited',
                  'Google API rate limit exceeded; try again later',
                  { status: 429, retryable: true, quotaExceeded: true, retryAfterMs }
                );
              }
            } else if (status === 403) {
              let payload = null;
              try {
                payload = await readJsonBounded(response, maxResponseBytes, controller.signal);
              } catch {
                if ((signal && signal.aborted) || controller.signal.aborted) {
                  nextAction = classifyFailure(controller, status, startMs, attempt);
                }
              }
              if (!nextAction) {
                const reason = extractGoogleErrorReason(payload);
                if (reason && QUOTA_REASONS.has(reason)) {
                  const isTransient = TRANSIENT_QUOTA_REASONS.has(reason);
                  safeLog(logger, { method: upperMethod, path: safePath, status, latencyMs: elapsed(startMs), attempt, outcome: 'quota-exceeded' });
                  if (isTransient && canRetry && attempt < maxRetries) nextAction = { retryAfterMs };
                  else {
                    throw new GoogleHttpError(
                      'quota-exceeded',
                      `Google API quota exceeded (${reason})`,
                      { status: 403, retryable: isTransient, quotaExceeded: true, retryAfterMs }
                    );
                  }
                } else {
                  safeLog(logger, { method: upperMethod, path: safePath, status, latencyMs: elapsed(startMs), attempt, outcome: 'forbidden' });
                  throw new GoogleHttpError('forbidden', 'Google API denied access (check granted scopes)', { status: 403 });
                }
              }
            } else if (RETRYABLE_STATUSES.has(status) && canRetry && attempt < maxRetries) {
              safeLog(logger, { method: upperMethod, path: safePath, status, latencyMs, attempt, outcome: 'retry' });
              nextAction = { retryAfterMs };
            } else {
              safeLog(logger, { method: upperMethod, path: safePath, status, latencyMs, attempt, outcome: 'error' });
              throw new GoogleHttpError(
                'http-error',
                `Google API request failed (HTTP ${status})`,
                { status, retryable: RETRYABLE_STATUSES.has(status), retryAfterMs }
              );
            }
          }
        }
      } finally {
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);
      }

      if (nextAction === 'refresh') {
        token = await getAccessToken({ forceRefresh: true });
        continue;
      }
      if (nextAction) {
        const delay = computeBackoffMs({ attempt, baseDelayMs, maxBackoffMs, random, retryAfterMs: nextAction.retryAfterMs });
        attempt += 1;
        await sleep(delay, signal);
      }
    }
  }

  async function paginate(rawUrl, {
    query = {},
    pageTokenParam = 'pageToken',
    nextTokenField = 'nextPageToken',
    itemsField = 'items',
    maxPages = DEFAULT_MAX_PAGES,
    maxItems = DEFAULT_MAX_ITEMS,
    signal = null,
  } = {}) {
    const base = validateGoogleUrl(rawUrl);
    if (!Number.isInteger(maxPages) || maxPages < 1) {
      throw new RangeError('maxPages must be a positive integer');
    }
    if (!Number.isInteger(maxItems) || maxItems < 1) {
      throw new RangeError('maxItems must be a positive integer');
    }

    const items = [];
    const seenTokens = new Set();
    let pageToken = null;
    let pagesFetched = 0;

    while (pagesFetched < maxPages && items.length < maxItems) {
      const url = new URL(base.toString());
      for (const [key, value] of Object.entries(query)) {
        if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
      }
      if (pageToken) url.searchParams.set(pageTokenParam, pageToken);

      const res = await request(url.toString(), { method: 'GET', signal });
      pagesFetched += 1;
      const pageItems = Array.isArray(res.data && res.data[itemsField]) ? res.data[itemsField] : [];
      const remaining = maxItems - items.length;
      items.push(...pageItems.slice(0, remaining));

      const nextToken = res.data && typeof res.data[nextTokenField] === 'string' && res.data[nextTokenField]
        ? res.data[nextTokenField]
        : null;
      if (!nextToken) {
        return { items, pagesFetched, nextPageToken: null, truncated: pageItems.length > remaining };
      }
      if (seenTokens.has(nextToken)) {
        throw new GoogleHttpError('pagination-loop', 'Google API returned a repeated page token');
      }
      seenTokens.add(nextToken);
      pageToken = nextToken;
    }

    return { items, pagesFetched, nextPageToken: pageToken, truncated: Boolean(pageToken) };
  }

  return Object.freeze({ request, paginate });
}

module.exports = {
  ALLOWED_GOOGLE_HOSTS,
  GoogleHttpError,
  computeBackoffMs,
  createGoogleHttpClient,
  parseRetryAfter,
  validateGoogleUrl,
};
