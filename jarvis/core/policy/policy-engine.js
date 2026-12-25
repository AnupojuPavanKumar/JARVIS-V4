'use strict';

const { TASK_STATUS } = require('../runtime/task-state');

const DEFAULT_UNTRACKED_READ_LIMIT = 8;
const DEFAULT_UNTRACKED_WINDOW_MS = 60 * 1000;

// Persistent policy boundary for the durable runtime. The TaskStore is the
// source of truth for taint, status, and tool-call counts; approvals are
// returned as a decision and persisted by the runtime.
class PolicyEngine {
  constructor({
    taskStore,
    untrackedReadLimit = DEFAULT_UNTRACKED_READ_LIMIT,
    untrackedWindowMs = DEFAULT_UNTRACKED_WINDOW_MS,
    now = Date.now,
    backgroundApprovalAvailable = true,
    getConnectorState = null,
  } = {}) {
    if (!taskStore || typeof taskStore.getTask !== 'function') {
      throw new Error('PolicyEngine requires a TaskStore');
    }
    if (!Number.isInteger(untrackedReadLimit) || untrackedReadLimit < 0) {
      throw new Error('untrackedReadLimit must be a non-negative integer');
    }
    if (!Number.isInteger(untrackedWindowMs) || untrackedWindowMs < 1) {
      throw new Error('untrackedWindowMs must be a positive integer');
    }
    if (getConnectorState !== null && typeof getConnectorState !== 'function') {
      throw new Error('getConnectorState must be a function');
    }

    this.taskStore = taskStore;
    this.untrackedReadLimit = untrackedReadLimit;
    this.untrackedWindowMs = untrackedWindowMs;
    this.now = now;
    this.backgroundApprovalAvailable = backgroundApprovalAvailable !== false;
    this.getConnectorState = getConnectorState;
    this._untrackedCalls = [];
  }

  async _checkConnector(skill) {
    const deny = (reason, error, extra = {}) => ({
      decision: 'deny',
      reason,
      error,
      ...extra,
      taint: true,
      taintLabel: 'external',
    });
    const meta = skill.connector;
    const provider = meta && typeof meta.provider === 'string' ? meta.provider.trim() : '';
    const scope = meta && typeof meta.scope === 'string' ? meta.scope.trim() : '';
    const kind = meta && typeof meta.kind === 'string' ? meta.kind.trim() : '';
    if (!provider || !scope || (kind !== 'read' && kind !== 'write')) {
      return deny('invalid-connector-metadata', 'Connector tool has invalid provider, scope, or kind metadata');
    }
    if (typeof this.getConnectorState !== 'function') {
      return deny('connector-not-connected', `Connector "${provider}" is not connected`, { provider });
    }
    let state;
    try {
      state = await this.getConnectorState(provider);
    } catch {
      return deny('connector-state-unavailable', `Connector "${provider}" status could not be checked`, { provider });
    }
    if (!state || state.connected !== true) {
      return deny('connector-not-connected', `Connector "${provider}" is not connected`, { provider });
    }
    if (!Array.isArray(state.scopes) || !state.scopes.includes(scope)) {
      return deny(
        'missing-scope',
        `Connector "${provider}" is missing required scope "${scope}"`,
        { provider, missingScope: scope }
      );
    }
    return null;
  }

  _allowUntrackedRead() {
    const cutoff = this.now() - this.untrackedWindowMs;
    this._untrackedCalls = this._untrackedCalls.filter(timestamp => timestamp >= cutoff);
    if (this._untrackedCalls.length >= this.untrackedReadLimit) return false;
    this._untrackedCalls.push(this.now());
    return true;
  }

  async authorize({ taskId = null, toolCall, skill } = {}) {
    if (!toolCall || typeof toolCall !== 'object' || typeof toolCall.tool !== 'string') {
      return { decision: 'deny', reason: 'invalid-tool-call' };
    }
    if (!skill || typeof skill !== 'object') {
      return { decision: 'deny', reason: 'unknown-tool' };
    }

    const isConnector = Boolean(skill.connector && typeof skill.connector === 'object' && !Array.isArray(skill.connector));
    let risk = typeof skill.risk === 'string' ? skill.risk : 'read';
    if (isConnector && skill.connector.kind !== 'read' && risk === 'read') {
      risk = 'write';
    }
    const untrusted = isConnector ? true : Boolean(skill.untrusted);
    const alwaysAllow = isConnector ? false : Boolean(skill.alwaysAllow);
    const taintMeta = isConnector ? { taintLabel: 'external' } : {};

    if (!taskId) {
      if (risk !== 'read') {
        return { decision: 'deny', reason: 'unknown-task' };
      }
      if (isConnector) {
        const connectorDenial = await this._checkConnector(skill);
        if (connectorDenial) return connectorDenial;
      }
      if (!this._allowUntrackedRead()) {
        return { decision: 'deny', reason: 'untracked-rate-limit' };
      }
      return { decision: 'allow', taint: untrusted, ...taintMeta, throwaway: true };
    }

    const loadValidTask = async () => {
      const current = await this.taskStore.getTask(taskId);
      if (!current) return { denial: { decision: 'deny', reason: 'task-not-found' } };
      if (current.id !== taskId) return { denial: { decision: 'deny', reason: 'task-mismatch' } };
      if (current.status !== TASK_STATUS.RUNNING) {
        return { denial: { decision: 'deny', reason: `task-not-running(${current.status})` } };
      }
      const toolCalls = current.steps.filter(step => (
        step && step.kind === 'tool' && step.status !== 'denied'
      )).length;
      if (toolCalls >= current.maxSteps) return { denial: { decision: 'deny', reason: 'tool-cap' } };
      return { task: current };
    };

    let loaded = await loadValidTask();
    if (loaded.denial) return loaded.denial;
    let task = loaded.task;

    if (isConnector) {
      const connectorDenial = await this._checkConnector(skill);
      if (connectorDenial) return connectorDenial;
      // Re-read task after awaiting connector state so taint/status/cap changes apply.
      loaded = await loadValidTask();
      if (loaded.denial) return loaded.denial;
      task = loaded.task;
    }

    // Scheduled tasks run without a foreground user. If the host has no
    // approval channel at all, writes must fail closed instead of leaving an
    // invisible task parked forever. With a channel (the normal tray app), the
    // runtime persists an approval request and the main process notifies the
    // user.
    const backgroundRestricted = task.permissions && task.permissions.profile === 'background-restricted';
    if (backgroundRestricted && !this.backgroundApprovalAvailable && risk !== 'read') {
      return {
        decision: 'deny',
        reason: 'background-write-without-approval-channel',
        taint: untrusted,
        ...taintMeta,
      };
    }

    if (risk === 'write' || risk === 'destructive') {
      return {
        decision: 'require_approval',
        reason: `risk=${risk}`,
        taint: untrusted,
        ...taintMeta,
      };
    }

    if (risk !== 'read') {
      return {
        decision: 'require_approval',
        reason: `risk=${risk}`,
        taint: untrusted,
        ...taintMeta,
      };
    }

    if (task.tainted && !alwaysAllow) {
      return {
        decision: 'require_approval',
        reason: 'tainted-task',
        taint: untrusted,
        ...taintMeta,
      };
    }

    return { decision: 'allow', taint: untrusted, ...taintMeta };
  }
}

module.exports = {
  PolicyEngine,
  DEFAULT_UNTRACKED_READ_LIMIT,
  DEFAULT_UNTRACKED_WINDOW_MS,
};
