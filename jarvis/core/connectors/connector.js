'use strict';

/**
 * Provider-agnostic connector contract (`E2-01`).
 *
 * Connectors run inside the trusted core behind injected dependencies and must
 * never import Electron or read `process.env` directly.
 */

const CONNECTOR_METHODS = Object.freeze([
  'connect',
  'disconnect',
  'status',
  'scopes',
  'read',
  'write',
]);

const OPERATION_KINDS = Object.freeze(['read', 'write']);
const RISK_LEVELS = Object.freeze(['read', 'write', 'destructive']);
const CONNECTOR_TAINT = 'external';
const PROVIDER_ID_RE = /^[a-z][a-z0-9_-]{1,40}$/;
const OPERATION_NAME_RE = /^[a-z][a-z0-9_.-]{1,80}$/;

function assertDependencies(deps) {
  if (!deps || typeof deps !== 'object' || Array.isArray(deps)) {
    throw new TypeError('Connector dependencies object is required');
  }
  const hasHttp = typeof deps.http === 'function'
    || (deps.http && typeof deps.http === 'object'
      && (typeof deps.http.request === 'function' || typeof deps.http.fetch === 'function'));
  if (!hasHttp) {
    throw new TypeError('Connector dependencies require an injected http client');
  }
  const hasVault = deps.vault
    && typeof deps.vault === 'object'
    && typeof deps.vault.get === 'function'
    && typeof deps.vault.set === 'function'
    && typeof deps.vault.delete === 'function';
  if (!hasVault) {
    throw new TypeError('Connector dependencies require an injected vault (get/set/delete)');
  }
  const hasClock = typeof deps.clock === 'function'
    || (deps.clock && typeof deps.clock === 'object' && typeof deps.clock.now === 'function');
  if (!hasClock) {
    throw new TypeError('Connector dependencies require an injected clock');
  }
  if (typeof deps.audit !== 'function') {
    throw new TypeError('Connector dependencies require an injected audit function');
  }
  return Object.freeze({
    http: deps.http,
    vault: deps.vault,
    clock: deps.clock,
    audit: deps.audit,
  });
}

function validateOperationSpec(op, index = 0) {
  const errors = [];
  if (!op || typeof op !== 'object' || Array.isArray(op)) {
    return { errors: [`operations[${index}] must be an object`], value: null };
  }
  const name = typeof op.name === 'string' ? op.name.trim() : '';
  if (!OPERATION_NAME_RE.test(name)) {
    errors.push(`operations[${index}].name is invalid`);
  }
  const kind = typeof op.kind === 'string' ? op.kind.trim() : '';
  if (!OPERATION_KINDS.includes(kind)) {
    errors.push(`operations[${index}].kind must be one of ${OPERATION_KINDS.join(', ')}`);
  }
  const scope = typeof op.scope === 'string' ? op.scope.trim() : '';
  if (!scope) {
    errors.push(`operations[${index}].scope is required`);
  }
  const risk = typeof op.risk === 'string' ? op.risk.trim() : '';
  if (!RISK_LEVELS.includes(risk)) {
    errors.push(`operations[${index}].risk must be one of ${RISK_LEVELS.join(', ')}`);
  } else if (kind === 'write' && risk === 'read') {
    errors.push(`operations[${index}] cannot declare kind "write" with risk "read"`);
  }
  if (errors.length > 0) return { errors, value: null };
  return {
    errors: [],
    value: Object.freeze({
      name,
      kind,
      scope,
      risk,
      taint: CONNECTOR_TAINT,
      untrusted: true,
    }),
  };
}

function validateConnector(connector) {
  const errors = [];
  const operations = [];
  if (!connector || typeof connector !== 'object' || Array.isArray(connector)) {
    return { errors: ['connector must be an object'], operations };
  }
  if (typeof connector.id !== 'string' || !PROVIDER_ID_RE.test(connector.id)) {
    errors.push(`connector.id must match ${PROVIDER_ID_RE}`);
  }
  for (const method of CONNECTOR_METHODS) {
    if (typeof connector[method] !== 'function') {
      errors.push(`connector.${method} must be a function`);
    }
  }
  if (!Array.isArray(connector.operations) || connector.operations.length === 0) {
    errors.push('connector.operations must be a non-empty array');
  } else {
    const seen = new Set();
    for (let i = 0; i < connector.operations.length; i += 1) {
      const result = validateOperationSpec(connector.operations[i], i);
      errors.push(...result.errors);
      if (result.value) {
        if (seen.has(result.value.name)) {
          errors.push(`duplicate operation name: ${result.value.name}`);
        } else {
          seen.add(result.value.name);
          operations.push(result.value);
        }
      }
    }
  }
  return { errors, operations };
}

function assertConnector(connector) {
  const { errors, operations } = validateConnector(connector);
  if (errors.length > 0) {
    throw new TypeError(`Invalid connector: ${errors.join('; ')}`);
  }
  return Object.freeze(operations);
}

module.exports = {
  CONNECTOR_METHODS,
  CONNECTOR_TAINT,
  OPERATION_KINDS,
  PROVIDER_ID_RE,
  RISK_LEVELS,
  assertConnector,
  assertDependencies,
  validateConnector,
  validateOperationSpec,
};
