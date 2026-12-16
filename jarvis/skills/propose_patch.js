// propose_patch.js — JARVIS skill: Proposes a unified diff without writing to disk
// args: { targetPath: string, newContent: string }
'use strict';

const fs = require('fs');
const Diff = require('diff');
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
const targetPath = args.targetPath || '';

let workspaceRoot;
try {
  workspaceRoot = resolveWorkspaceRoot();
} catch (e) {
  console.log(JSON.stringify({ ok: false, error: `Invalid workspace root: ${e.message}` }));
  process.exit(0);
}

if (typeof targetPath !== 'string' || !targetPath.trim()) {
  console.log(JSON.stringify({ ok: false, error: 'Missing required param "targetPath"' }));
  process.exit(0);
}
if (typeof args.newContent !== 'string') {
  console.log(JSON.stringify({ ok: false, error: 'Missing required param "newContent"' }));
  process.exit(0);
}

const resolved = resolveConfinedPath(workspaceRoot, targetPath, { allowMissing: true });
if (!resolved.ok) {
  console.log(JSON.stringify({ ok: false, error: resolved.error }));
  process.exit(0);
}

const realPath = resolved.realPath;
const exists = resolved.exists;
if (exists) {
  const stat = fs.statSync(realPath);
  if (stat.isDirectory()) {
    console.log(JSON.stringify({ ok: false, error: 'Target path is a directory, not a file.' }));
    process.exit(0);
  }
  const binaryError = isBinaryFile(realPath);
  if (binaryError) {
    console.log(JSON.stringify({ ok: false, error: binaryError }));
    process.exit(0);
  }
}

let currentContent = '';
if (exists) {
  try {
    currentContent = fs.readFileSync(realPath, 'utf8');
  } catch (e) {
    console.log(JSON.stringify({ ok: false, error: 'Failed to read file: ' + e.message }));
    process.exit(0);
  }
}

let diff;
try {
  diff = Diff.createPatch(targetPath, currentContent, args.newContent);
} catch (e) {
  console.log(JSON.stringify({ ok: false, error: 'Failed to create patch: ' + e.message }));
  process.exit(0);
}

let truncated = false;
let data = diff;
if (diff.length > 20000) {
  truncated = true;
  data = diff.substring(0, 20000) + '\n\n...[FILE TRUNCATED DUE TO SIZE]...';
}

console.log(JSON.stringify({ ok: true, data, truncated }));
