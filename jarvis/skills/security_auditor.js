'use strict';

const { parseSkillArgs } = require('../core/skills/path-confinement');

const parsed = parseSkillArgs(process.argv);
if (!parsed.ok) {
  console.log(JSON.stringify({ ok: false, error: parsed.error }));
  process.exit(0);
}
const args = parsed.args;
const targetProcess = typeof args.processName === 'string' ? args.processName : '';

const { createHostRuntime } = require('../platform/host');
const runtime = createHostRuntime();

runtime.audit.signedProcesses(targetProcess)
  .then(result => {
    console.log(JSON.stringify(result));
  })
  .catch(error => {
    console.log(JSON.stringify({ ok: false, error: error.message }));
  });
