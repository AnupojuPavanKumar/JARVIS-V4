'use strict';

const { assertDependencies } = require('./connector');

const CALENDAR_IDENTITY_SCOPES = Object.freeze(['openid', 'email', 'profile']);
const CALENDAR_OPERATIONS = Object.freeze([
  Object.freeze({ name: 'calendar_list', kind: 'read', scope: 'calendar.readonly', risk: 'read' }),
  Object.freeze({ name: 'calendar_events_today', kind: 'read', scope: 'calendar.readonly', risk: 'read' }),
  Object.freeze({ name: 'calendar_events_range', kind: 'read', scope: 'calendar.readonly', risk: 'read' }),
  Object.freeze({ name: 'calendar_create_event', kind: 'write', scope: 'calendar.events', risk: 'write' }),
  Object.freeze({ name: 'calendar_update_event', kind: 'write', scope: 'calendar.events', risk: 'write' }),
]);

function notImplemented(operation) {
  return {
    ok: false,
    provider: 'calendar',
    error: `Calendar connector ${operation} is not implemented yet (planned in E2-02..E5-02)`,
  };
}

function createCalendarConnector(deps) {
  assertDependencies(deps);

  return Object.freeze({
    id: 'calendar',
    operations: CALENDAR_OPERATIONS,
    async connect() {
      return notImplemented('connect');
    },
    async disconnect() {
      return notImplemented('disconnect');
    },
    async status() {
      return {
        ok: true,
        provider: 'calendar',
        connected: false,
        reason: 'OAuth not implemented yet (E2-02)',
      };
    },
    async scopes() {
      return {
        identity: CALENDAR_IDENTITY_SCOPES,
        read: Object.freeze(['calendar.readonly']),
        write: Object.freeze(['calendar.events']),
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
  CALENDAR_IDENTITY_SCOPES,
  CALENDAR_OPERATIONS,
  createCalendarConnector,
};
