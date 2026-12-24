'use strict';

const {
  PROVIDER_ID_RE,
  assertConnector,
  assertDependencies,
} = require('./connector');
const { createGmailConnector } = require('./gmail');
const { createCalendarConnector } = require('./calendar');

class ConnectorRegistry {
  constructor(deps) {
    this.deps = assertDependencies(deps);
    this._providers = new Map();
  }

  register(id, factory) {
    if (typeof id !== 'string' || !PROVIDER_ID_RE.test(id)) {
      throw new TypeError(`Invalid connector provider id: ${String(id)}`);
    }
    if (this._providers.has(id)) {
      throw new Error(`Duplicate connector provider id: ${id}`);
    }
    if (typeof factory !== 'function') {
      throw new TypeError(`Connector provider "${id}" must be registered with a factory function`);
    }

    const connector = factory(this.deps);
    const operations = assertConnector(connector);
    if (connector.id !== id) {
      throw new TypeError(`Connector factory id "${connector.id}" does not match registered id "${id}"`);
    }

    const operationMap = new Map();
    for (const op of operations) {
      operationMap.set(op.name, op);
    }
    if (this._providers.has(id)) {
      throw new Error(`Duplicate connector provider id: ${id}`);
    }
    this._providers.set(id, Object.freeze({ id, connector, operations, operationMap }));
    return connector;
  }

  has(id) {
    return typeof id === 'string' && this._providers.has(id);
  }

  get(id) {
    if (!this.has(id)) {
      throw new Error(`Unknown connector provider: ${String(id)}`);
    }
    return this._providers.get(id).connector;
  }

  getOperation(id, operationName) {
    if (!this.has(id)) {
      throw new Error(`Unknown connector provider: ${String(id)}`);
    }
    const entry = this._providers.get(id);
    if (typeof operationName !== 'string' || !entry.operationMap.has(operationName)) {
      throw new Error(`Unknown operation "${String(operationName)}" for connector "${id}"`);
    }
    return entry.operationMap.get(operationName);
  }

  list() {
    return Object.freeze(Array.from(this._providers.values(), entry => Object.freeze({
      id: entry.id,
      operations: entry.operations,
      scopes: Object.freeze([...new Set(entry.operations.map(op => op.scope))]),
    })));
  }
}

function createDefaultConnectorRegistry(deps) {
  const registry = new ConnectorRegistry(deps);
  registry.register('gmail', createGmailConnector);
  registry.register('calendar', createCalendarConnector);
  return registry;
}

module.exports = {
  ConnectorRegistry,
  createDefaultConnectorRegistry,
};
