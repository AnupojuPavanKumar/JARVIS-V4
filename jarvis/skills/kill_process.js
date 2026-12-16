// kill_process.js — JARVIS skill: terminate a process by name
// Security: argv-only platform process adapter; no shell interpolation.
// Platform details live in jarvis/platform/processes.js.
// args: { name: string }

'use strict';

const { parseSkillArgs } = require('../core/skills/path-confinement');

const parsed = parseSkillArgs(process.argv);
if (!parsed.ok) {
  console.log(JSON.stringify({ ok: false, error: parsed.error }));
  process.exit(0);
}
const args = parsed.args;
const name = typeof args.name === 'string' ? args.name.trim() : '';

if (!name) {
  console.log(JSON.stringify({ ok: false, error: 'No process name provided.' }));
  process.exit(0);
}

// ── Strict allowlist: only safe filename-like characters ──────────────────
const SAFE_NAME_RE = /^[A-Za-z0-9_.\- ]{1,64}$/;
if (!SAFE_NAME_RE.test(name)) {
  console.log(JSON.stringify({ ok: false, error: 'Process name contains illegal characters.' }));
  process.exit(0);
}

const { createHostRuntime } = require('../platform/host');
const runtime = createHostRuntime();

if (runtime.processes.isProtected(name)) {
  console.log(JSON.stringify({
    ok: false,
    error: `⛔ "${name}" is a protected system process and cannot be terminated.`
  }));
  process.exit(0);
}

runtime.processes.killByName(name)
  .then(result => {
    if (result.ok) {
      console.log(JSON.stringify({ ok: true, result: `Terminated "${name}".` }));
    } else {
      console.log(JSON.stringify({ ok: false, error: result.error }));
    }
  })
  .catch(error => {
    console.log(JSON.stringify({ ok: false, error: error.message }));
  });
