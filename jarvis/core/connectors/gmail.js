'use strict';

const { assertDependencies } = require('./connector');

const GMAIL_IDENTITY_SCOPES = Object.freeze(['openid', 'email', 'profile']);
const GMAIL_OPERATIONS = Object.freeze([
  Object.freeze({ name: 'gmail_list_unread', kind: 'read', scope: 'gmail.readonly', risk: 'read' }),
  Object.freeze({ name: 'gmail_search', kind: 'read', scope: 'gmail.readonly', risk: 'read' }),
  Object.freeze({ name: 'gmail_get_thread', kind: 'read', scope: 'gmail.readonly', risk: 'read' }),
  Object.freeze({ name: 'gmail_archive', kind: 'write', scope: 'gmail.modify', risk: 'write' }),
  Object.freeze({ name: 'gmail_label', kind: 'write', scope: 'gmail.modify', risk: 'write' }),
  Object.freeze({ name: 'gmail_create_draft', kind: 'write', scope: 'gmail.modify', risk: 'write' }),
  Object.freeze({ name: 'gmail_send', kind: 'write', scope: 'gmail.send', risk: 'write' }),
]);

function notImplemented(operation) {
  return {
    ok: false,
    provider: 'gmail',
    error: `Gmail connector ${operation} is not implemented yet (planned in E2-02..E5-04)`,
  };
}

function createGmailConnector(deps) {
  assertDependencies(deps);

  return Object.freeze({
    id: 'gmail',
    operations: GMAIL_OPERATIONS,
    async connect() {
      return notImplemented('connect');
    },
    async disconnect() {
      return notImplemented('disconnect');
    },
    async status() {
      return {
        ok: true,
        provider: 'gmail',
        connected: false,
        reason: 'OAuth not implemented yet (E2-02)',
      };
    },
    async scopes() {
      return {
        identity: GMAIL_IDENTITY_SCOPES,
        read: Object.freeze(['gmail.readonly']),
        write: Object.freeze(['gmail.modify', 'gmail.send']),
      };
    },
    async read(operation) {
      return notImplemented(`read(${String(operation || '')})`);
    },
    async write(operation) {
      return notImplemented(`write(${String(operation || '')})`);
    },
  });
}

module.exports = {
  GMAIL_IDENTITY_SCOPES,
  GMAIL_OPERATIONS,
  createGmailConnector,
};
