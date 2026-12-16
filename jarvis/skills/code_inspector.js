// code_inspector.js — JARVIS skill: Securely reads and inspects text files
// args: { targetPath: string }
'use strict';

const fs = require('fs');
const {
  isBinaryFile,
  parseSkillArgs,
  resolveConfinedPath,
  resolveWorkspaceRoot,
} = require('../core/skills/path-confinement');

const parsed = parseSkillArgs(process.argv);
if (!parsed.ok) {
  console.log(JSON.stringify({ ok: false, error: parsed.error }));
  process.exit(0);
}

const args = parsed.args;
const targetPath = typeof args.targetPath === 'string' && args.targetPath.trim()
  ? args.targetPath.trim()
  : '.';

let workspaceRoot;
try {
  workspaceRoot = resolveWorkspaceRoot();
} catch (e) {
  console.log(JSON.stringify({ ok: false, error: `Invalid workspace root: ${e.message}` }));
  process.exit(0);
}

const resolved = resolveConfinedPath(workspaceRoot, targetPath);
if (!resolved.ok) {
  console.log(JSON.stringify({ ok: false, error: resolved.error }));
  process.exit(0);
}

const realPath = resolved.realPath;
const stat = fs.statSync(realPath);
if (stat.isDirectory()) {
  const files = fs.readdirSync(realPath);
  console.log(JSON.stringify({ ok: true, data: `Directory contents of [${targetPath}]:\n` + files.join('\n') }));
  process.exit(0);
}

const binaryError = isBinaryFile(realPath);
if (binaryError) {
  console.log(JSON.stringify({ ok: false, error: binaryError }));
  process.exit(0);
}

try {
  const content = fs.readFileSync(realPath, 'utf8');
  if (content.length > 20000) {
    console.log(JSON.stringify({ ok: true, data: content.substring(0, 20000) + '\n\n...[FILE TRUNCATED DUE TO SIZE]...' }));
  } else {
    console.log(JSON.stringify({ ok: true, data: content }));
  }
} catch (e) {
  console.log(JSON.stringify({ ok: false, error: 'Failed to read file: ' + e.message }));
}
