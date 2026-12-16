#!/usr/bin/env node
// ═══════════════════════════════════════════════════════════════
// JARVIS Skill — Process Manager
// Lists and optionally kills processes with security guards.
// Usage: node process_manager.js '{"action":"list"}'
//        node process_manager.js '{"action":"kill","pid":1234,"name":"chrome.exe"}'
// Platform behavior (process listing and signals) lives in
// jarvis/platform/processes.js.
// ═══════════════════════════════════════════════════════════════

'use strict';

const { createHostRuntime } = require('../platform/host');
const { normalizeProcessName } = require('../platform/processes');
const { parseSkillArgs } = require('../core/skills/path-confinement');

const runtime = createHostRuntime({});

// Hard character allowlist for process names — anything else is rejected
// before it reaches the platform layer.
const PROCESS_NAME_RE = /^[A-Za-z0-9_.\- ]{1,64}$/;

async function listProcesses() {
  try {
    const processes = await runtime.processes.list();
    const data = processes
      .map(entry => ({
        name: entry.name,
        pid: entry.pid,
        protected: runtime.processes.isProtected(entry.name),
      }))
      .sort((a, b) => a.name.localeCompare(b.name))
      .slice(0, 50);
    return { ok: true, data };
  } catch (error) {
    return { ok: false, error: error.message, data: [] };
  }
}

async function killProcess(pid, name, runtimeOverride = runtime) {
  const numPid = Number(pid);
  if (!Number.isInteger(numPid) || numPid <= 0) {
    return { ok: false, error: 'Invalid PID.' };
  }
  if (name && !PROCESS_NAME_RE.test(name)) {
    return { ok: false, error: '⛔ Process name contains illegal characters.' };
  }
  if (name && runtimeOverride.processes.isProtected(name)) {
    return { ok: false, error: `⛔ "${name}" is a system-critical process and cannot be terminated.` };
  }

  // Always verify the live process table so a caller cannot pair a benign name
  // with the PID of a protected system process.
  let live;
  try {
    live = await runtimeOverride.processes.list();
  } catch (error) {
    return { ok: false, error: `Could not verify target PID: ${error.message}` };
  }
  const match = live.find(entry => entry.pid === numPid);
  if (!match) {
    return { ok: false, error: `No live process found for PID ${numPid}.` };
  }
  if (runtimeOverride.processes.isProtected(match.name)) {
    return { ok: false, error: `⛔ "${match.name}" (PID ${numPid}) is a system-critical process and cannot be terminated.` };
  }
  if (name && normalizeProcessName(name) !== normalizeProcessName(match.name)) {
    return {
      ok: false,
      error: `⛔ PID ${numPid} belongs to "${match.name}", not "${name}".`,
    };
  }

  const targetName = match.name || name;
  try {
    const result = await runtimeOverride.processes.terminate(numPid);
    return {
      ok: true,
      data: {
        pid: numPid,
        name: targetName,
        alreadyExited: result && result.alreadyExited === true,
        message: `Process ${targetName} (PID ${numPid}) terminated.`,
      },
    };
  } catch (error) {
    return { ok: false, error: error.message };
  }
}

async function main() {
  const parsed = parseSkillArgs(process.argv);
  if (!parsed.ok) {
    process.stdout.write(JSON.stringify({ ok: false, error: parsed.error, skill: 'process_manager' }));
    return;
  }
  const args = parsed.args;

  let result;
  if (args.action === 'kill') {
    result = await killProcess(args.pid, args.name || '');
  } else {
    result = await listProcesses();
  }

  process.stdout.write(JSON.stringify({ ...result, skill: 'process_manager' }));
}

if (require.main === module) {
  main().catch(e => {
    process.stdout.write(JSON.stringify({ ok: false, error: e.message, skill: 'process_manager' }));
  });
} else {
  module.exports = { killProcess, listProcesses };
}
