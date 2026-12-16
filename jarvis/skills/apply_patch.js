// apply_patch.js — JARVIS skill: Applies a unified diff with a .bak backup
// args: { targetPath: string, patch: string }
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
if (typeof args.patch !== 'string' || !args.patch) {
  console.log(JSON.stringify({ ok: false, error: 'Missing required param "patch"' }));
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
  console.log(JSON.stringify({ ok: false, error: 'Target path is a directory, not a file.' }));
  process.exit(0);
}

const binaryError = isBinaryFile(realPath);
if (binaryError) {
  console.log(JSON.stringify({ ok: false, error: binaryError }));
  process.exit(0);
}

let currentContent;
try {
  currentContent = fs.readFileSync(realPath, 'utf8');
} catch (e) {
  console.log(JSON.stringify({ ok: false, error: 'Failed to read file: ' + e.message }));
  process.exit(0);
}

let patched;
try {
  patched = Diff.applyPatch(currentContent, args.patch);
} catch (e) {
  console.log(JSON.stringify({ ok: false, error: 'Patch did not apply cleanly — file may have changed since propose_patch was called.' }));
  process.exit(0);
}

if (patched === false) {
  console.log(JSON.stringify({ ok: false, error: 'Patch did not apply cleanly — file may have changed since propose_patch was called.' }));
  process.exit(0);
}

const backupPath = realPath + '.bak';
try {
  fs.rmSync(backupPath, { force: true });
  fs.copyFileSync(realPath, backupPath);
} catch (e) {
  console.log(JSON.stringify({ ok: false, error: 'Failed to create backup: ' + e.message }));
  process.exit(0);
}

try {
  fs.writeFileSync(realPath, patched, 'utf8');
} catch (e) {
  console.log(JSON.stringify({ ok: false, error: 'Failed to write file: ' + e.message }));
  process.exit(0);
}

console.log(JSON.stringify({ ok: true, backupPath: targetPath + '.bak' }));
