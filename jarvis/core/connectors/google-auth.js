'use strict';

/**
 * Google OAuth 2.0 Authorization Code + PKCE (S256) loopback flow (`E2-02`).
 *
 * Security invariants:
 * - No Electron imports and no direct `process.env` reads.
 * - Binds strictly to `127.0.0.1` (ephemeral port by default).
 * - Opens consent only in the external system browser (injected `openExternal`).
 * - Validates `state` in constant time; closes listener on success, failure,
 *   timeout, or cancel.
 * - Never logs or audits auth codes, PKCE verifiers, `state`, callback URLs,
 *   or tokens.
 */

const crypto = require('node:crypto');
const http = require('node:http');

const GOOGLE_AUTH_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';
const CALLBACK_HOST = '127.0.0.1';
const CALLBACK_PATH = '/oauth2callback';
const DEFAULT_TIMEOUT_MS = 2 * 60 * 1000;
const MIN_TIMEOUT_MS = 10;
const MAX_TIMEOUT_MS = 10 * 60 * 1000;
const TOKEN_EXCHANGE_TIMEOUT_MS = 15 * 1000;
const MAX_CODE_LENGTH = 2048;

const SCOPE_URIS = Object.freeze({
  openid: 'openid',
  email: 'email',
  profile: 'profile',
  'gmail.readonly': 'https://www.googleapis.com/auth/gmail.readonly',
  'calendar.readonly': 'https://www.googleapis.com/auth/calendar.readonly',
  'gmail.modify': 'https://www.googleapis.com/auth/gmail.modify',
  'gmail.send': 'https://www.googleapis.com/auth/gmail.send',
  'calendar.events': 'https://www.googleapis.com/auth/calendar.events',
});

const SAFE_OAUTH_ERROR_RE = /^[a-z0-9_.-]{1,64}$/i;

function generatePkce() {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  return Object.freeze({ verifier, challenge, method: 'S256' });
}

function generateState() {
  return crypto.randomBytes(32).toString('base64url');
}

function safeEqual(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string' || !left || !right) {
    return false;
  }
  const a = Buffer.from(left, 'utf8');
  const b = Buffer.from(right, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function sanitizeOAuthCode(raw) {
  if (typeof raw !== 'string') return 'unknown_error';
  const trimmed = raw.trim();
  return SAFE_OAUTH_ERROR_RE.test(trimmed) ? trimmed : 'unknown_error';
}

function resolveScopes(scopes) {
  if (!Array.isArray(scopes) || scopes.length === 0) {
    throw new TypeError('At least one OAuth scope is required');
  }
  const resolved = [];
  const seen = new Set();
  for (const raw of scopes) {
    const key = typeof raw === 'string' ? raw.trim() : '';
    const uri = Object.prototype.hasOwnProperty.call(SCOPE_URIS, key) ? SCOPE_URIS[key] : null;
    if (!uri) {
      throw new TypeError(`Unsupported OAuth scope: ${key || String(raw)}`);
    }
    if (!seen.has(uri)) {
      seen.add(uri);
      resolved.push(uri);
    }
  }
  return Object.freeze(resolved);
}

function buildAuthorizationUrl({
  clientId,
  redirectUri,
  scopes,
  state,
  codeChallenge,
}) {
  if (typeof clientId !== 'string' || !clientId.trim()) {
    throw new TypeError('Google OAuth clientId is required');
  }
  if (typeof redirectUri !== 'string' || !redirectUri.startsWith(`http://${CALLBACK_HOST}:`)) {
    throw new TypeError('OAuth redirectUri must target loopback 127.0.0.1');
  }
  if (typeof state !== 'string' || state.length < 16) {
    throw new TypeError('OAuth state must be a high-entropy string');
  }
  if (typeof codeChallenge !== 'string' || codeChallenge.length < 32) {
    throw new TypeError('OAuth PKCE codeChallenge is required');
  }

  const resolvedScopes = resolveScopes(scopes);
  const url = new URL(GOOGLE_AUTH_ENDPOINT);
  url.searchParams.set('client_id', clientId.trim());
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', resolvedScopes.join(' '));
  url.searchParams.set('state', state);
  url.searchParams.set('code_challenge', codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('access_type', 'offline');
  url.searchParams.set('prompt', 'consent');
  return url.toString();
}

function sendResponse(res, statusCode, message) {
  const html = `<!doctype html><html lang="en"><meta charset="utf-8"><title>JARVIS OAuth</title><body><p>${message}</p></body></html>`;
  res.writeHead(statusCode, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    Connection: 'close',
  });
  res.end(html);
}

function safeAudit(audit, action, detail, verdict) {
  try {
    if (typeof audit === 'function') audit(action, detail, verdict);
  } catch {
    // Auditing must not leak or throw during OAuth teardown.
  }
}

async function exchangeAuthorizationCode({
  clientId,
  code,
  codeVerifier,
  redirectUri,
  fetchImpl = globalThis.fetch,
  signal = null,
}) {
  if (typeof fetchImpl !== 'function') {
    throw new TypeError('A fetch implementation is required for token exchange');
  }
  const body = new URLSearchParams({
    client_id: clientId.trim(),
    code,
    code_verifier: codeVerifier,
    redirect_uri: redirectUri,
    grant_type: 'authorization_code',
  });

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), TOKEN_EXCHANGE_TIMEOUT_MS);
  if (typeof timeout.unref === 'function') timeout.unref();
  const onAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }

  try {
    const response = await fetchImpl(GOOGLE_TOKEN_ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: body.toString(),
      redirect: 'error',
      signal: controller.signal,
    });
    let payload = null;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }
    if (!response.ok) {
      const oauthError = sanitizeOAuthCode(payload && payload.error);
      return {
        ok: false,
        code: 'token-exchange-failed',
        status: response.status,
        error: `OAuth token exchange failed (HTTP ${response.status}, ${oauthError})`,
      };
    }
    if (!payload || typeof payload.access_token !== 'string' || !payload.access_token) {
      return {
        ok: false,
        code: 'token-invalid-response',
        error: 'OAuth token response was missing access_token',
      };
    }
    return {
      ok: true,
      tokens: {
        accessToken: payload.access_token,
        refreshToken: typeof payload.refresh_token === 'string' && payload.refresh_token
          ? payload.refresh_token
          : null,
        expiresIn: typeof payload.expires_in === 'number'
          && Number.isFinite(payload.expires_in)
          && payload.expires_in > 0
          ? payload.expires_in
          : null,
        scope: typeof payload.scope === 'string' ? payload.scope : '',
        tokenType: typeof payload.token_type === 'string' ? payload.token_type : 'Bearer',
        idToken: typeof payload.id_token === 'string' && payload.id_token ? payload.id_token : null,
      },
    };
  } catch (error) {
    if (controller.signal.aborted) {
      return {
        ok: false,
        code: signal && signal.aborted ? 'cancelled' : 'token-timeout',
        error: signal && signal.aborted
          ? 'OAuth sign-in was cancelled during token exchange'
          : 'OAuth token exchange timed out',
      };
    }
    return {
      ok: false,
      code: 'token-network-error',
      error: 'OAuth token exchange failed due to a network error',
    };
  } finally {
    clearTimeout(timeout);
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}

async function startGoogleOAuthFlow({
  clientId,
  scopes,
  openExternal,
  httpModule = http,
  fetchImpl = globalThis.fetch,
  audit = () => {},
  timeoutMs = DEFAULT_TIMEOUT_MS,
  port = 0,
  signal = null,
} = {}) {
  if (typeof clientId !== 'string' || !clientId.trim()) {
    throw new TypeError('Google OAuth clientId is required');
  }
  if (typeof openExternal !== 'function') {
    throw new TypeError('An external browser opener (openExternal) is required');
  }
  if (typeof fetchImpl !== 'function') {
    throw new TypeError('A fetch implementation (fetchImpl) is required');
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs < MIN_TIMEOUT_MS || timeoutMs > MAX_TIMEOUT_MS) {
    throw new RangeError(`timeoutMs must be an integer between ${MIN_TIMEOUT_MS} and ${MAX_TIMEOUT_MS}`);
  }
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new RangeError('port must be an integer between 0 and 65535');
  }

  const resolvedScopes = resolveScopes(scopes);
  if (signal && signal.aborted) {
    safeAudit(audit, 'CONNECT_CANCEL', 'provider=google phase=pre-start', 'CANCELLED');
    return { ok: false, code: 'cancelled', error: 'OAuth sign-in was cancelled' };
  }

  const pkce = generatePkce();
  const state = generateState();

  return new Promise(resolve => {
    let settled = false;
    let closing = false;
    let timer = null;
    let redirectUri = '';

    const server = httpModule.createServer((req, res) => {
      if (settled) {
        sendResponse(res, 410, 'This sign-in session has already finished.');
        return;
      }
      if (req.method !== 'GET') {
        sendResponse(res, 405, 'Method not allowed.');
        return;
      }

      let parsed;
      try {
        parsed = new URL(req.url || '/', `http://${CALLBACK_HOST}`);
      } catch {
        sendResponse(res, 400, 'Invalid callback request.');
        return;
      }

      if (parsed.pathname !== CALLBACK_PATH) {
        sendResponse(res, 404, 'Not found.');
        return;
      }

      const returnedState = parsed.searchParams.get('state');
      if (!safeEqual(returnedState, state)) {
        sendResponse(res, 400, 'Sign-in could not be verified. You may close this tab.');
        safeAudit(audit, 'CONNECT_ERROR', 'provider=google code=state-mismatch', 'DENY');
        return;
      }

      const oauthError = parsed.searchParams.get('error');
      if (oauthError) {
        const cleanError = sanitizeOAuthCode(oauthError);
        sendResponse(res, 400, 'Sign-in was cancelled or denied. You may close this tab.');
        finish({
          ok: false,
          code: cleanError === 'access_denied' ? 'access-denied' : 'oauth-error',
          error: `OAuth authorization denied (${cleanError})`,
        }, 'CONNECT_DENIED', `code=${cleanError}`, 'DENY');
        return;
      }

      const code = parsed.searchParams.get('code');
      if (!code || code.length > MAX_CODE_LENGTH) {
        sendResponse(res, 400, 'Missing authorization code. You may close this tab.');
        finish({
          ok: false,
          code: 'missing-code',
          error: 'OAuth callback did not contain a valid authorization code',
        }, 'CONNECT_ERROR', 'code=missing-code', 'ERROR');
        return;
      }

      // Claim the single-use callback immediately so replays cannot exchange twice.
      settled = true;
      clearCleanup();
      sendResponse(res, 200, 'Authorization received. You may close this tab and return to JARVIS.');
      closeServer().then(async () => {
        try {
          const exchange = await exchangeAuthorizationCode({
            clientId,
            code,
            codeVerifier: pkce.verifier,
            redirectUri,
            fetchImpl,
            signal,
          });
          if (!exchange.ok) {
            safeAudit(audit, 'CONNECT_ERROR', `provider=google code=${exchange.code}`, 'ERROR');
            resolve(exchange);
            return;
          }
          safeAudit(audit, 'CONNECT_SUCCESS', `provider=google scopes=${resolvedScopes.length}`, 'ALLOWED');
          resolve({ ok: true, tokens: exchange.tokens, scopes: resolvedScopes });
        } catch {
          safeAudit(audit, 'CONNECT_ERROR', 'provider=google code=token-exchange-error', 'ERROR');
          resolve({
            ok: false,
            code: 'token-exchange-error',
            error: 'OAuth token exchange failed',
          });
        }
      });
    });

    function clearCleanup() {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
    }

    function closeServer() {
      if (closing) return Promise.resolve();
      closing = true;
      return new Promise(done => {
        try {
          if (typeof server.closeIdleConnections === 'function') server.closeIdleConnections();
          if (!server.listening) {
            done();
            return;
          }
          // Let active callback HTML responses flush before forcing lingering sockets closed.
          const forceTimer = setTimeout(() => {
            try {
              if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
            } catch { /* best effort */ }
          }, 100);
          if (typeof forceTimer.unref === 'function') forceTimer.unref();
          server.close(() => {
            clearTimeout(forceTimer);
            done();
          });
        } catch {
          done();
        }
      });
    }

    function finish(result, auditAction, auditDetail, verdict) {
      if (settled) return;
      settled = true;
      clearCleanup();
      safeAudit(audit, auditAction, `provider=google ${auditDetail}`, verdict);
      closeServer().then(() => resolve(result));
    }

    function onAbort() {
      finish(
        { ok: false, code: 'cancelled', error: 'OAuth sign-in was cancelled' },
        'CONNECT_CANCEL',
        'code=cancelled',
        'CANCELLED'
      );
    }

    server.on('error', error => {
      const errCode = error && error.code === 'EADDRINUSE' ? 'port-conflict' : 'listen-error';
      const detail = errCode === 'port-conflict'
        ? 'OAuth loopback port is already in use'
        : 'OAuth loopback listener failed to start';
      finish({ ok: false, code: errCode, error: detail }, 'CONNECT_ERROR', `code=${errCode}`, 'ERROR');
    });

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    timer = setTimeout(() => {
      finish(
        { ok: false, code: 'timeout', error: 'OAuth sign-in timed out' },
        'CONNECT_TIMEOUT',
        'code=timeout',
        'DENY'
      );
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    server.listen(port, CALLBACK_HOST, async () => {
      if (settled) {
        await closeServer();
        return;
      }
      const address = server.address();
      if (!address || typeof address !== 'object' || !Number.isInteger(address.port)) {
        finish(
          { ok: false, code: 'listen-error', error: 'OAuth loopback port could not be determined' },
          'CONNECT_ERROR',
          'code=no-port',
          'ERROR'
        );
        return;
      }
      redirectUri = `http://${CALLBACK_HOST}:${address.port}${CALLBACK_PATH}`;
      let authUrl;
      try {
        authUrl = buildAuthorizationUrl({
          clientId,
          redirectUri,
          scopes,
          state,
          codeChallenge: pkce.challenge,
        });
      } catch (error) {
        finish(
          { ok: false, code: 'config-error', error: error.message || 'Invalid OAuth configuration' },
          'CONNECT_ERROR',
          'code=config-error',
          'ERROR'
        );
        return;
      }

      safeAudit(audit, 'CONNECT_START', `provider=google scopes=${resolvedScopes.length}`, 'INFO');
      try {
        await openExternal(authUrl);
      } catch {
        finish(
          { ok: false, code: 'browser-error', error: 'Could not open the system browser for sign-in' },
          'CONNECT_ERROR',
          'code=browser-error',
          'ERROR'
        );
      }
    });
  });
}

module.exports = {
  CALLBACK_HOST,
  CALLBACK_PATH,
  DEFAULT_TIMEOUT_MS,
  GOOGLE_AUTH_ENDPOINT,
  GOOGLE_TOKEN_ENDPOINT,
  SCOPE_URIS,
  buildAuthorizationUrl,
  exchangeAuthorizationCode,
  generatePkce,
  generateState,
  resolveScopes,
  safeEqual,
  startGoogleOAuthFlow,
};
