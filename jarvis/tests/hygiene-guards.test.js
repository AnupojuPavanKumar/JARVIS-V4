'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');

const IGNORED_DIRS = new Set([
  'node_modules',
  'dist',
  'tests',
  'scripts',
  '.git',
]);

const IGNORED_REL_PREFIXES = [
  'renderer/vendor/',
  'renderer/dist/',
];

const PLATFORM_ALLOWLIST = new Set([
  'backend/ambient/ambient-service.js',
  'backend/voice/whisper-sidecar.js',
  'main.js',
]);

function walkSourceFiles(dir = ROOT, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      walkSourceFiles(path.join(dir, entry.name), out);
      continue;
    }
    const full = path.join(dir, entry.name);
    const rel = path.relative(ROOT, full).replace(/\\/g, '/');
    if (IGNORED_REL_PREFIXES.some(prefix => rel.startsWith(prefix))) continue;
    if (!/\.(js|mjs|cjs|html)$/i.test(entry.name)) continue;
    out.push({ full, rel, ext: path.extname(entry.name).toLowerCase() });
  }
  return out;
}

const SOURCE_FILES = walkSourceFiles();

function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:\\])\/\/.*$/gm, '$1');
}

test('S1-08 hygiene: zero shell:true invocations in runtime/backend/skills/renderer', () => {
  const hits = [];
  for (const file of SOURCE_FILES) {
    const code = stripComments(fs.readFileSync(file.full, 'utf8'));
    // Allow static capability declaration `createCapabilities({ ..., shell: true })`
    // in platform adapters, but reject `shell: true` everywhere else.
    const withoutCaps = file.rel.startsWith('platform/adapters/')
      ? code.replace(/createCapabilities\s*\(\{[\s\S]*?\}\)/g, '')
      : code;
    if (/\bshell\s*:\s*true\b/.test(withoutCaps)) hits.push(file.rel);
  }
  assert.deepEqual(hits, [], `Unexpected shell: true in: ${hits.join(', ')}`);
});

test('S1-08 hygiene: zero eval() or new Function() in source', () => {
  const hits = [];
  for (const file of SOURCE_FILES) {
    const code = stripComments(fs.readFileSync(file.full, 'utf8'));
    if (/\beval\s*\(/.test(code) || /\bnew\s+Function\s*\(/.test(code)) {
      hits.push(file.rel);
    }
  }
  assert.deepEqual(hits, [], `Unexpected dynamic code evaluation in: ${hits.join(', ')}`);
});

test('S1-08 hygiene: every safeStorage.isEncryptionAvailable call enforces basic_text rejection', () => {
  const hits = [];
  for (const file of SOURCE_FILES) {
    const text = fs.readFileSync(file.full, 'utf8');
    if (/isEncryptionAvailable\s*\(/.test(text) && !/basic_text/.test(text)) {
      hits.push(file.rel);
    }
  }
  assert.deepEqual(hits, [], `safeStorage without basic_text check in: ${hits.join(', ')}`);
});

test('S1-08 hygiene: process.platform stays confined to platform/ and shrink-only allowlist', () => {
  const unexpected = [];
  for (const file of SOURCE_FILES) {
    if (file.rel.startsWith('platform/')) continue;
    const text = fs.readFileSync(file.full, 'utf8');
    if (/\bprocess\.platform\b/.test(text) && !PLATFORM_ALLOWLIST.has(file.rel)) {
      unexpected.push(file.rel);
    }
  }
  assert.deepEqual(unexpected, [], `New process.platform usage outside platform/: ${unexpected.join(', ')}`);
});

test('S1-08 hygiene: renderer/vendor/purify.min.js stays synced with node_modules/dompurify', () => {
  const distPath = path.join(ROOT, 'node_modules', 'dompurify', 'dist', 'purify.min.js');
  const vendorPath = path.join(ROOT, 'renderer', 'vendor', 'purify.min.js');
  assert.equal(fs.existsSync(distPath), true, 'dompurify dist file must exist');
  assert.equal(fs.existsSync(vendorPath), true, 'vendored purify.min.js must exist');
  assert.equal(
    Buffer.compare(fs.readFileSync(distPath), fs.readFileSync(vendorPath)),
    0,
    'Run `npm run vendor:sync` after upgrading dompurify',
  );
});
