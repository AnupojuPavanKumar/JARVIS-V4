'use strict';

/**
 * IPC controller for real connectors (`E2-06`).
 *
 * Security invariants:
 * - Every channel is registered under IPC_POLICY PRIVILEGED states via ipcGuard.
 * - Strict payload key and argument validation; unexpected fields are rejected.
 * - Explicit response field allowlist: tokens, raw API payloads, headers, and
 *   internal error messages/stacks never cross to the renderer.
 * - Audit entries contain only provider IDs, counts, and fixed outcome codes.
 */

const { PROVIDER_ID_RE } = require('../../core/connectors/connector');
const { isChannelAllowed } = require('../security/ipc-session-policy');

const MAX_SCOPES = 16;
const MAX_ACCOUNT_ID_LEN = 128;
const MAX_LAST_SYNC_LEN = 64;
const SCOPE_RE = /^[a-zA-Z0-9._:/-]{1,80}$/;
const DISABLED_ERROR = 'Real connectors are not configured yet.';

function asPlainObject(payload) {
  if (payload === undefined || payload === null) return { ok: true, value: {} };
  if (typeof payload !== 'object' || Array.isArray(payload)) {
    return { ok: false, errorCode: 'invalid-payload', error: 'Request payload must be an object.' };
  }
  const proto = Object.getPrototypeOf(payload);
  if (proto !== Object.prototype && proto !== null) {
    return { ok: false, errorCode: 'invalid-payload', error: 'Request payload must be a plain object.' };
  }
  return { ok: true, value: payload };
}

function parsePayload(rawPayload, allowedKeys) {
  const checked = asPlainObject(rawPayload);
  if (!checked.ok) return checked;
  const allow = new Set(allowedKeys);
  for (const key of Object.keys(checked.value)) {
    if (!allow.has(key)) {
      return { ok: false, errorCode: 'invalid-argument', error: 'Request contains an unsupported field.' };
    }
  }
  return checked;
}

function fail(errorCode, error) {
  return { ok: false, errorCode, error };
}

function validateProvider(payload, registry) {
  const id = typeof payload.provider === 'string' ? payload.provider.trim() : '';
  if (!id || !PROVIDER_ID_RE.test(id)) {
    return fail('invalid-provider', 'A valid connector provider is required.');
  }
  if (!registry.has(id)) {
    return fail('unknown-provider', 'That connector is not available.');
  }
  return { ok: true, id };
}

async function readSupportedScopes(connector) {
  try {
    const raw = await connector.scopes();
    if (!raw || typeof raw !== 'object') return [];
    const lists = Array.isArray(raw) ? [raw] : [raw.identity, raw.read, raw.write];
    const scopes = [];
    for (const list of lists) {
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        if (typeof item === 'string' && SCOPE_RE.test(item)) scopes.push(item);
      }
    }
    return [...new Set(scopes)].slice(0, MAX_SCOPES);
  } catch {
    return [];
  }
}

function validateScopes(rawScopes, supportedScopes, { required = false } = {}) {
  if (rawScopes === undefined) {
    return required
      ? fail('invalid-scopes', 'Select at least one permission scope.')
      : { ok: true, scopes: [] };
  }
  if (!Array.isArray(rawScopes) || rawScopes.length === 0 || rawScopes.length > MAX_SCOPES) {
    return fail('invalid-scopes', `Permissions must be a list of 1 to ${MAX_SCOPES} scopes.`);
  }
  const cleaned = [];
  for (const item of rawScopes) {
    if (typeof item !== 'string' || !SCOPE_RE.test(item)) {
      return fail('invalid-scopes', 'One or more permission scopes are invalid.');
    }
    cleaned.push(item);
  }
  const unique = [...new Set(cleaned)];
  if (unique.length > 0 && (supportedScopes.length === 0 || unique.some(scope => !supportedScopes.includes(scope)))) {
    return fail('unsupported-scope', 'One or more requested scopes are not supported by this connector.');
  }
  return { ok: true, scopes: unique };
}

function normalizeLastSync(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed && trimmed.length <= MAX_LAST_SYNC_LEN && Number.isFinite(Date.parse(trimmed))) {
      return trimmed;
    }
  }
  return null;
}

function sanitizeStatus(id, raw, supportedScopes) {
  const connected = Boolean(raw && raw.ok !== false && raw.connected === true);
  const scopes = connected && Array.isArray(raw.scopes)
    ? [...new Set(raw.scopes.filter(scope => typeof scope === 'string' && SCOPE_RE.test(scope)))].slice(0, MAX_SCOPES)
    : [];
  const accountId = raw && typeof raw.accountId === 'string' && raw.accountId.trim()
    ? raw.accountId.trim().slice(0, MAX_ACCOUNT_ID_LEN)
    : null;
  return Object.freeze({
    id,
    connected,
    scopes: Object.freeze(scopes),
    supportedScopes: Object.freeze(supportedScopes.slice()),
    lastSync: normalizeLastSync(raw && raw.lastSync),
    ...(accountId ? { accountId } : {}),
  });
}

module.exports = function registerConnectorController({
  ipcMain,
  connectorRegistry = null,
  sessionState = null,
  auditStatus = null,
  secAudit = () => {},
} = {}) {
  if (!ipcMain || typeof ipcMain.handle !== 'function') {
    throw new Error('registerConnectorController requires ipcMain');
  }

  function audit(action, detail, verdict) {
    try { secAudit(action, detail, verdict); } catch { /* post-call audit must not break IPC */ }
  }

  function isAuditAvailable() {
    if (typeof auditStatus !== 'function') return true;
    try {
      const status = auditStatus();
      return Boolean(status && status.durable === true);
    } catch {
      return false;
    }
  }

  async function readProviderSummary(id) {
    const connector = connectorRegistry.get(id);
    const supportedScopes = await readSupportedScopes(connector);
    try {
      const rawStatus = await connector.status();
      return sanitizeStatus(id, rawStatus, supportedScopes);
    } catch {
      return Object.freeze({
        id,
        connected: false,
        scopes: Object.freeze([]),
        supportedScopes: Object.freeze(supportedScopes),
        lastSync: null,
        errorCode: 'status-unavailable',
        error: 'Could not read connector status.',
      });
    }
  }

  function ensureRegistry() {
    return connectorRegistry
      && typeof connectorRegistry.has === 'function'
      && typeof connectorRegistry.get === 'function'
      && typeof connectorRegistry.list === 'function';
  }

  ipcMain.handle('connectors-status', async (_event, rawPayload) => {
    const parsed = parsePayload(rawPayload, ['provider']);
    if (!parsed.ok) return parsed;
    if (!ensureRegistry()) {
      return { ok: false, enabled: false, providers: [], errorCode: 'connectors-disabled', error: DISABLED_ERROR };
    }
    if (parsed.value.provider !== undefined) {
      const provider = validateProvider(parsed.value, connectorRegistry);
      if (!provider.ok) return provider;
      const summary = await readProviderSummary(provider.id);
      return { ok: true, enabled: true, providers: [summary] };
    }
    try {
      const entries = connectorRegistry.list();
      const providers = await Promise.all(entries.map(entry => readProviderSummary(entry.id)));
      return { ok: true, enabled: true, providers };
    } catch {
      return fail('status-unavailable', 'Could not read connector status.');
    }
  });

  function registerMutation(channel, {
    allowedKeys,
    scopeMode = null,
    auditAction,
    errorCode,
    errorMessage,
    invoke,
  }) {
    ipcMain.handle(channel, async (_event, rawPayload) => {
      const parsed = parsePayload(rawPayload, allowedKeys);
      if (!parsed.ok) return parsed;
      if (!ensureRegistry()) return fail('connectors-disabled', DISABLED_ERROR);
      const provider = validateProvider(parsed.value, connectorRegistry);
      if (!provider.ok) return provider;

      const connector = connectorRegistry.get(provider.id);
      let scopes = [];
      if (scopeMode !== null) {
        const supportedScopes = await readSupportedScopes(connector);
        const validated = validateScopes(parsed.value.scopes, supportedScopes, { required: scopeMode === 'required' });
        if (!validated.ok) return validated;
        scopes = validated.scopes;
      }

      const scopeDetail = scopeMode !== null ? ` scopes=${scopes.length}` : '';
      if (!isAuditAvailable()) {
        return fail('audit-unavailable', 'Connector actions are disabled while durable audit logging is unavailable.');
      }
      if (sessionState && typeof sessionState.state === 'string' && !isChannelAllowed(channel, sessionState.state)) {
        audit(auditAction, `provider=${provider.id} code=SESSION_LOCKED`, 'DENY');
        return { ok: false, errorCode: 'SESSION_LOCKED', code: 'SESSION_LOCKED', error: 'JARVIS is locked.' };
      }
      // Fail closed before invoking the connector if auditing cannot record the start event.
      try {
        secAudit(auditAction, `provider=${provider.id} phase=start${scopeDetail}`, 'PENDING');
      } catch {
        return fail('audit-unavailable', 'Connector actions are disabled while durable audit logging is unavailable.');
      }
      try {
        const result = await invoke(connector, scopes, provider.id);
        if (result && result.code === 'SESSION_LOCKED') {
          audit(auditAction, `provider=${provider.id} code=SESSION_LOCKED`, 'DENY');
          return { ok: false, errorCode: 'SESSION_LOCKED', code: 'SESSION_LOCKED', error: 'JARVIS is locked.' };
        }
        if (result && result.ok === false) {
          audit(auditAction, `provider=${provider.id} code=${errorCode}`, 'ERROR');
          return fail(errorCode, errorMessage);
        }
        const summary = await readProviderSummary(provider.id);
        if (summary.errorCode) {
          audit(auditAction, `provider=${provider.id} code=${summary.errorCode}`, 'WARN');
          return fail(summary.errorCode, summary.error);
        }
        audit(auditAction, `provider=${provider.id}${scopeDetail}`, 'ALLOWED');
        return { ok: true, provider: provider.id, connector: summary };
      } catch {
        audit(auditAction, `provider=${provider.id} code=${errorCode}`, 'ERROR');
        return fail(errorCode, errorMessage);
      }
    });
  }

  registerMutation('connectors-connect', {
    allowedKeys: ['provider', 'scopes'],
    scopeMode: 'optional',
    auditAction: 'CONNECTOR_CONNECT',
    errorCode: 'connect-failed',
    errorMessage: 'Could not connect this account. Please try again.',
    invoke: (connector, scopes) => connector.connect(scopes.length > 0 ? { scopes } : {}),
  });

  registerMutation('connectors-disconnect', {
    allowedKeys: ['provider'],
    auditAction: 'CONNECTOR_DISCONNECT',
    errorCode: 'disconnect-failed',
    errorMessage: 'Could not disconnect this account. Please try again.',
    invoke: connector => connector.disconnect(),
  });

  registerMutation('connectors-upgrade-scopes', {
    allowedKeys: ['provider', 'scopes'],
    scopeMode: 'required',
    auditAction: 'CONNECTOR_UPGRADE_SCOPES',
    errorCode: 'scope-upgrade-failed',
    errorMessage: 'Could not update connector permissions. Please try again.',
    invoke: async (connector, scopes, providerId) => {
      if (typeof connector.upgradeScopes === 'function') {
        return connector.upgradeScopes({ scopes });
      }
      // Fallback connect() may replace grants; merge with currently granted scopes first.
      const current = await readProviderSummary(providerId);
      if (current.errorCode) {
        throw new Error('Could not read existing connector scopes');
      }
      if (sessionState && typeof sessionState.state === 'string' && !isChannelAllowed('connectors-upgrade-scopes', sessionState.state)) {
        return { ok: false, code: 'SESSION_LOCKED' };
      }
      const existing = current.connected && Array.isArray(current.scopes) ? current.scopes : [];
      const merged = [...new Set([...existing, ...scopes])];
      return connector.connect({ scopes: merged });
    },
  });

  ipcMain.handle('connectors-last-sync', async (_event, rawPayload) => {
    const parsed = parsePayload(rawPayload, ['provider']);
    if (!parsed.ok) return parsed;
    if (!ensureRegistry()) return fail('connectors-disabled', DISABLED_ERROR);
    const provider = validateProvider(parsed.value, connectorRegistry);
    if (!provider.ok) return provider;

    const summary = await readProviderSummary(provider.id);
    if (summary.errorCode) {
      return fail(summary.errorCode, 'Could not read last sync time.');
    }
    return {
      ok: true,
      provider: provider.id,
      connected: summary.connected,
      lastSync: summary.lastSync,
    };
  });
};
