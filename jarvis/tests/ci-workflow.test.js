'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const REPO_ROOT = path.join(__dirname, '..', '..');
const WORKFLOW_PATH = path.join(REPO_ROOT, '.github', 'workflows', 'ci.yml');

test('E0-09 CI workflow configures three-OS matrix, pinned actions, least-privilege permissions, and required gates', () => {
  const yml = fs.readFileSync(WORKFLOW_PATH, 'utf8');

  assert.match(yml, /^permissions:\s*\r?\n\s+contents:\s*read\b/m);
  for (const runner of ['windows-latest', 'macos-latest', 'ubuntu-latest']) {
    assert.ok(yml.includes(runner), `missing matrix runner: ${runner}`);
  }
  assert.match(yml, /fail-fast:\s*false/);
  assert.match(yml, /working-directory:\s*jarvis/);

  const usesMatches = [...yml.matchAll(/uses:\s*([^\s#]+)/g)].map(m => m[1]);
  assert.ok(usesMatches.length >= 2);
  for (const ref of usesMatches) {
    assert.match(ref, /@[0-9a-f]{40}$/, `action must be pinned to a 40-char commit SHA: ${ref}`);
  }

  for (const required of [
    'npm ci --engine-strict',
    'npm test',
    'node --test tests/hygiene-guards.test.js',
    'npm run eval:phase3',
    'npm audit --omit=dev --audit-level=high',
    'xvfb-run',
    'npm run package:win',
    'npm run package:mac',
    'npm run package:linux',
  ]) {
    assert.ok(yml.includes(required), `missing required CI command: ${required}`);
  }

  assert.doesNotMatch(yml, /\$\{\{\s*secrets\./);
  assert.doesNotMatch(yml, /CSC_IDENTITY_AUTO_DISCOVERY\s*:\s*['"]?false/);
  assert.doesNotMatch(yml, /\$\{\{\s*github\.event\./);
});

test('E1-03 dependency hygiene removes unused root manifest and enforces engines.node', () => {
  assert.equal(fs.existsSync(path.join(REPO_ROOT, 'package.json')), false);
  assert.equal(fs.existsSync(path.join(REPO_ROOT, 'package-lock.json')), false);

  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'jarvis', 'package.json'), 'utf8'));
  const lock = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'jarvis', 'package-lock.json'), 'utf8'));
  assert.equal(pkg.engines?.node, '>=22.12.0');
  assert.equal(lock.packages?.['']?.engines?.node, pkg.engines.node);
  assert.deepEqual(lock.packages?.['']?.dependencies, pkg.dependencies);
});
