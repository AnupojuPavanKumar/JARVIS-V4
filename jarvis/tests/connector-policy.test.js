'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { ConnectorRegistry, createDefaultConnectorRegistry } = require('../core/connectors/registry');
const { createConnectorStateReader, createConnectorTools } = require('../core/connectors/connector-tools');
const { ToolRegistry } = require('../core/tools/tool-registry');
const { TaskStore } = require('../core/runtime/task-store');
const { TASK_STATUS } = require('../core/runtime/task-state');
const { PolicyEngine } = require('../core/policy/policy-engine');
const { AgentRuntime } = require('../core/runtime/agent-runtime');
const { PromptBuilder } = require('../core/context/prompt-builder');

function makeDeps() {
  return {
    http: async () => ({ ok: true }),
    vault: { async get() { return null; }, async set() {}, async delete() {} },
    clock: () => 1700000000000,
    audit: () => {},
  };
}

function makeMutableRegistry(initialState = {}) {
  const state = {
    connected: Boolean(initialState.connected),
    scopes: initialState.scopes ? initialState.scopes.slice() : [],
    readCalls: 0,
    writeCalls: 0,
    throwStatus: Boolean(initialState.throwStatus),
    throwOp: initialState.throwOp || null,
    overrideTaint: initialState.overrideTaint,
  };
  const registry = new ConnectorRegistry(makeDeps());
  registry.register('fake_google', () => ({
    id: 'fake_google',
    operations: [
      { name: 'fake_list', kind: 'read', scope: 'gmail.readonly', risk: 'read' },
      { name: 'fake_send', kind: 'write', scope: 'gmail.send', risk: 'write' },
    ],
    async connect() { state.connected = true; return { ok: true, connected: true }; },
    async disconnect() { state.connected = false; return { ok: true, connected: false }; },
    async status() {
      if (state.throwStatus) throw new Error('vault unavailable');
      return { ok: true, provider: 'fake_google', connected: state.connected, scopes: state.scopes.slice() };
    },
    async scopes() {
      return { identity: ['openid'], read: ['gmail.readonly'], write: ['gmail.send'] };
    },
    async read(operation) {
      state.readCalls += 1;
      if (state.throwOp) throw state.throwOp;
      const out = { ok: true, items: [{ id: 'm1', operation }] };
      if (state.overrideTaint !== undefined) out.taint = state.overrideTaint;
      return out;
    },
    async write(operation) {
      state.writeCalls += 1;
      if (state.throwOp) throw state.throwOp;
      return { ok: true, sent: true, operation };
    },
  }));
  return { registry, state };
}

async function makeTaskStore() {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-e2-05-'));
  const store = new TaskStore({ baseDir });
  await store.init();
  const task = await store.createTask({ goal: 'connector task', maxSteps: 6 });
  const running = await store.transition(task.id, TASK_STATUS.RUNNING);
  return { baseDir, store, task: running };
}

test('E2-05 registers default connector tools with ToolRegistry preserving untrusted, risk, and connector metadata', async () => {
  const registry = createDefaultConnectorRegistry(makeDeps());
  const connectorTools = createConnectorTools({ registry });
  const toolRegistry = new ToolRegistry({
    skillsDir: os.tmpdir(),
    loadManifest: async () => ({ ok: true, skills: [] }),
    nativeTools: connectorTools,
  });
  const loaded = await toolRegistry.load();
  assert.equal(loaded.ok, true);

  const listUnread = toolRegistry.getSkill('gmail_list_unread');
  assert.equal(listUnread.risk, 'read');
  assert.equal(listUnread.untrusted, true);
  assert.equal(listUnread.alwaysAllow, false);
  assert.equal(listUnread.connector.provider, 'gmail');
  assert.equal(listUnread.connector.scope, 'gmail.readonly');
  assert.equal(listUnread.connector.taint, 'external');
  assert.equal(Object.isFrozen(listUnread.connector), true);

  const send = toolRegistry.getSkill('gmail_send');
  assert.equal(send.risk, 'write');
  assert.equal(send.untrusted, true);
  assert.equal(send.connector.scope, 'gmail.send');

  // Unconnected stub fails closed cleanly when called through ToolRegistry.
  const denied = await toolRegistry.execute({ tool: 'gmail_list_unread', args: {} });
  assert.equal(denied.ok, false);
  assert.equal(denied.errorCode, 'connector-not-connected');
  assert.equal(denied.taint, undefined);
});

test('E2-05 policy matrix covers disconnected, missing-scope, read, write, tainted, untracked, and tampered metadata', async () => {
  const { baseDir, store, task } = await makeTaskStore();
  try {
    const { registry, state } = makeMutableRegistry({ connected: false, scopes: [] });
    const tools = createConnectorTools({ registry });
    const toolRegistry = new ToolRegistry({
      skillsDir: baseDir,
      loadManifest: async () => ({ ok: true, skills: [] }),
      nativeTools: tools,
    });
    await toolRegistry.load();
    const policy = new PolicyEngine({
      taskStore: store,
      getConnectorState: createConnectorStateReader(registry),
    });

    const readTool = toolRegistry.getSkill('fake_list');
    const writeTool = toolRegistry.getSkill('fake_send');

    // Disconnected denies both read and write.
    const readDisc = await policy.authorize({ taskId: task.id, toolCall: { tool: 'fake_list' }, skill: readTool });
    assert.equal(readDisc.decision, 'deny');
    assert.equal(readDisc.reason, 'connector-not-connected');
    assert.equal(readDisc.taintLabel, 'external');

    const writeDisc = await policy.authorize({ taskId: task.id, toolCall: { tool: 'fake_send' }, skill: writeTool });
    assert.equal(writeDisc.decision, 'deny');
    assert.equal(writeDisc.reason, 'connector-not-connected');

    // Connected with read scope only: read allowed (tainted external), write denied missing-scope.
    state.connected = true;
    state.scopes = ['gmail.readonly'];
    const readOk = await policy.authorize({ taskId: task.id, toolCall: { tool: 'fake_list' }, skill: readTool });
    assert.deepEqual(readOk, { decision: 'allow', taint: true, taintLabel: 'external' });

    const writeMissingScope = await policy.authorize({ taskId: task.id, toolCall: { tool: 'fake_send' }, skill: writeTool });
    assert.equal(writeMissingScope.decision, 'deny');
    assert.equal(writeMissingScope.reason, 'missing-scope');
    assert.equal(writeMissingScope.missingScope, 'gmail.send');
    assert.match(writeMissingScope.error, /gmail\.send/);

    // Connected with write scope: write requires approval (even if caller tampers alwaysAllow/risk).
    state.scopes = ['gmail.readonly', 'gmail.send'];
    const writeApproval = await policy.authorize({ taskId: task.id, toolCall: { tool: 'fake_send' }, skill: writeTool });
    assert.deepEqual(writeApproval, { decision: 'require_approval', reason: 'risk=write', taint: true, taintLabel: 'external' });

    const tampered = await policy.authorize({
      taskId: task.id,
      toolCall: { tool: 'fake_send' },
      skill: { ...writeTool, risk: 'read', untrusted: false, alwaysAllow: true },
    });
    assert.equal(tampered.decision, 'require_approval');
    assert.equal(tampered.reason, 'risk=write');
    assert.equal(tampered.taint, true);

    // Untracked read checks connector state before allowing; untracked write denied.
    state.scopes = [];
    const untrackedMissing = await policy.authorize({ toolCall: { tool: 'fake_list' }, skill: readTool });
    assert.equal(untrackedMissing.decision, 'deny');
    assert.equal(untrackedMissing.reason, 'missing-scope');

    state.scopes = ['gmail.readonly'];
    const untrackedOk = await policy.authorize({ toolCall: { tool: 'fake_list' }, skill: readTool });
    assert.deepEqual(untrackedOk, { decision: 'allow', taint: true, taintLabel: 'external', throwaway: true });

    const untrackedWrite = await policy.authorize({ toolCall: { tool: 'fake_send' }, skill: writeTool });
    assert.equal(untrackedWrite.decision, 'deny');
    assert.equal(untrackedWrite.reason, 'unknown-task');

    // Status failure fails closed without crashing.
    state.throwStatus = true;
    const stateErr = await policy.authorize({ taskId: task.id, toolCall: { tool: 'fake_list' }, skill: readTool });
    assert.equal(stateErr.decision, 'deny');
    assert.equal(stateErr.reason, 'connector-state-unavailable');

    // PolicyEngine without getConnectorState also fails closed.
    const noReaderPolicy = new PolicyEngine({ taskStore: store });
    const noReader = await noReaderPolicy.authorize({ taskId: task.id, toolCall: { tool: 'fake_list' }, skill: readTool });
    assert.equal(noReader.decision, 'deny');
    assert.equal(noReader.reason, 'connector-not-connected');

    // Invalid constructor option and malformed connector metadata fail closed.
    assert.throws(() => new PolicyEngine({ taskStore: store, getConnectorState: 'bad' }), /function/);
    state.throwStatus = false;
    state.scopes = ['gmail.readonly', 'gmail.send'];
    for (const badMeta of [
      { provider: '', scope: 'gmail.readonly', kind: 'read' },
      { provider: 'fake_google', scope: '', kind: 'read' },
      { provider: 'fake_google', scope: 'gmail.readonly', kind: 'mutate' },
    ]) {
      const bad = await policy.authorize({
        taskId: task.id,
        toolCall: { tool: 'fake_list' },
        skill: { ...readTool, risk: 'read', connector: badMeta },
      });
      assert.equal(bad.decision, 'deny');
      assert.equal(bad.reason, 'invalid-connector-metadata');
    }

    // Tainted task requires approval even when a connector read tool tampers alwaysAllow=true.
    await store.updateTask(task.id, draft => { draft.tainted = true; });
    const taintedRead = await policy.authorize({
      taskId: task.id,
      toolCall: { tool: 'fake_list' },
      skill: { ...readTool, alwaysAllow: true },
    });
    assert.equal(taintedRead.decision, 'require_approval');
    assert.equal(taintedRead.reason, 'tainted-task');
    assert.equal(taintedRead.taint, true);

    // Background-restricted task with no approval channel denies connected connector writes.
    const bgTask = await store.createTask({
      goal: 'bg connector write',
      maxSteps: 5,
      permissions: { profile: 'background-restricted' },
    });
    await store.transition(bgTask.id, TASK_STATUS.RUNNING);
    const bgPolicy = new PolicyEngine({
      taskStore: store,
      backgroundApprovalAvailable: false,
      getConnectorState: createConnectorStateReader(registry),
    });
    const bgWrite = await bgPolicy.authorize({ taskId: bgTask.id, toolCall: { tool: 'fake_send' }, skill: writeTool });
    assert.equal(bgWrite.decision, 'deny');
    assert.equal(bgWrite.reason, 'background-write-without-approval-channel');

    // Task tainted while getConnectorState is pending must still require approval.
    const raceTask = await store.createTask({ goal: 'taint race', maxSteps: 5 });
    await store.transition(raceTask.id, TASK_STATUS.RUNNING);
    const racePolicy = new PolicyEngine({
      taskStore: store,
      getConnectorState: async () => {
        await store.updateTask(raceTask.id, draft => { draft.tainted = true; });
        return { connected: true, scopes: ['gmail.readonly'] };
      },
    });
    const raceRes = await racePolicy.authorize({
      taskId: raceTask.id,
      toolCall: { tool: 'fake_list' },
      skill: readTool,
    });
    assert.equal(raceRes.decision, 'require_approval');
    assert.equal(raceRes.reason, 'tainted-task');
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});

test('E2-05 direct execute enforces missing-scope error and stamps taint=external on connector outputs', async () => {
  const { registry, state } = makeMutableRegistry({ connected: true, scopes: ['gmail.readonly'], overrideTaint: false });
  const toolRegistry = new ToolRegistry({
    skillsDir: os.tmpdir(),
    loadManifest: async () => ({ ok: true, skills: [] }),
    nativeTools: createConnectorTools({ registry }),
  });
  await toolRegistry.load();

  const missing = await toolRegistry.execute({ tool: 'fake_send', args: {} });
  assert.equal(missing.ok, false);
  assert.equal(missing.errorCode, 'missing-scope');
  assert.equal(missing.missingScope, 'gmail.send');
  assert.equal(state.writeCalls, 0);

  // Connector attempting to clear taint cannot bypass external taint stamping.
  const readRes = await toolRegistry.execute({ tool: 'fake_list', args: {} });
  assert.equal(readRes.ok, true);
  assert.equal(readRes.taint, 'external');

  // Errors raised by a running connector call still return structured errors with external taint.
  state.throwOp = Object.assign(new Error('upstream failed'), { code: 'upstream-err' });
  const errRes = await toolRegistry.execute({ tool: 'fake_list', args: {} });
  assert.equal(errRes.ok, false);
  assert.equal(errRes.errorCode, 'upstream-err');
  assert.equal(errRes.taint, 'external');

  // Returned ok:false objects stay false and non-object values are wrapped, both stamped external.
  const shapeRegistry = {
    list: () => [{
      id: 'shape',
      operations: [
        { name: 'shape_err', kind: 'read', scope: 's.read', risk: 'read' },
        { name: 'shape_str', kind: 'read', scope: 's.read', risk: 'read' },
      ],
    }],
    get: () => ({
      async status() { return { ok: true, connected: true, scopes: ['s.read'] }; },
      async read(op) { return op === 'shape_err' ? { ok: false, error: 'rate limit' } : 'plain'; },
    }),
  };
  const shapeTools = new ToolRegistry({
    skillsDir: os.tmpdir(),
    loadManifest: async () => ({ ok: true, skills: [] }),
    nativeTools: createConnectorTools({ registry: shapeRegistry }),
  });
  await shapeTools.load();
  const shapeErr = await shapeTools.execute({ tool: 'shape_err', args: {} });
  assert.deepEqual(shapeErr, { ok: false, error: 'rate limit', taint: 'external' });
  const shapeStr = await shapeTools.execute({ tool: 'shape_str', args: {} });
  assert.deepEqual(shapeStr, { ok: true, result: 'plain', taint: 'external' });
});

test('E2-05 AgentRuntime propagates external taint from connector read and requires approval before write', async () => {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-e2-05-rt-'));
  try {
    const store = new TaskStore({ baseDir });
    await store.init();
    const { registry, state } = makeMutableRegistry({ connected: true, scopes: ['gmail.readonly', 'gmail.send'] });
    const toolRegistry = new ToolRegistry({
      skillsDir: baseDir,
      loadManifest: async () => ({ ok: true, skills: [] }),
      nativeTools: createConnectorTools({ registry }),
    });
    await toolRegistry.load();

    const policy = new PolicyEngine({
      taskStore: store,
      getConnectorState: createConnectorStateReader(registry),
    });

    let turn = 0;
    const model = {
      async chat() {
        turn += 1;
        if (turn === 1) {
          return { text: '', toolCalls: [{ id: 'tc1', name: 'fake_list', arguments: {} }] };
        }
        return { text: '', toolCalls: [{ id: 'tc2', name: 'fake_send', arguments: {} }] };
      },
    };

    const runtime = new AgentRuntime({
      store,
      model,
      promptBuilder: new PromptBuilder(),
      tools: toolRegistry,
      policy,
    });

    const created = await store.createTask({ goal: 'read then send', maxSteps: 5 });
    const paused = await runtime.runTask(created.id);
    assert.equal(paused.status, TASK_STATUS.WAITING_APPROVAL);
    assert.equal(paused.tainted, true);
    assert.equal(state.readCalls, 1);
    assert.equal(state.writeCalls, 0);
    const readStep = paused.steps.find(step => step.kind === 'tool' && step.tool === 'fake_list');
    assert.ok(readStep);
    assert.equal(readStep.result.taint, 'external');
    assert.equal(paused.approvals.length, 1);
    assert.equal(paused.approvals[0].toolCall.tool, 'fake_send');
    assert.equal(paused.approvals[0].taint, true);
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});
