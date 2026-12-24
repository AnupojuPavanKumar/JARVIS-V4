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

const PLATFORM_ALLOWLIST = new Set([]);

const PLATFORM_BRANCH_ALLOWLIST = new Set([]);
const WIN_EXEC_ALLOWLIST = new Set([
  'ipc-policy.js',
]);
const EXE_PATH_ALLOWLIST = new Set([
  'backend/voice/whisper-assets-manifest.js',
]);

const PLATFORM_HYGIENE_RULES = [
  {
    name: 'process.platform',
    regex: /\bprocess\.platform\b/g,
    allowlist: PLATFORM_ALLOWLIST,
  },
  {
    name: 'direct OS equality branch',
    regex: /(?:===|!==|==|!=)\s*['"](?:win32|darwin|linux)['"]|\bcase\s+['"](?:win32|darwin|linux)['"]/g,
    allowlist: PLATFORM_BRANCH_ALLOWLIST,
  },
  {
    name: 'Windows executable/shell invocation',
    regex: /\b(?:spawn(?:Sync)?|execFile(?:Sync)?|exec(?:Sync)?|launch)\s*\([^);]{0,200}(?:powershell|pwsh|taskkill|cmd\.exe)|\b(?:taskkill|cmd\.exe)\b/gi,
    allowlist: WIN_EXEC_ALLOWLIST,
  },
  {
    name: 'hardcoded Windows path/env',
    regex: /[A-Za-z]:\\(?:Windows|Users|Program Files)|%APPDATA%|%USERPROFILE%/gi,
    allowlist: new Set([]),
  },
  {
    name: '.exe binary path literal',
    regex: /['"][^'"\r\n]*[A-Za-z0-9_-]+\.exe['"]/gi,
    allowlist: EXE_PATH_ALLOWLIST,
  },
];

function scanPlatformHygiene(entries) {
  const findings = [];
  for (const entry of entries) {
    const rel = String(entry.rel || '').replace(/\\/g, '/');
    if (rel.startsWith('platform/') || rel.startsWith('tests/') || rel.startsWith('scripts/')) continue;
    if (rel.startsWith('renderer/vendor/') || rel.startsWith('renderer/dist/')) continue;
    if (!rel.endsWith('.js') && !rel.endsWith('.mjs') && !rel.endsWith('.cjs')) continue;

    const cleaned = stripComments(String(entry.content || ''));
    for (const rule of PLATFORM_HYGIENE_RULES) {
      if (rule.allowlist.has(rel)) continue;
      for (const match of cleaned.matchAll(rule.regex)) {
        const lineNum = cleaned.slice(0, match.index).split(/\r?\n/).length;
        findings.push(`${rel}:${lineNum} [${rule.name}]`);
      }
    }
  }
  return findings;
}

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

test('E1-04 hygiene: zero setUsePlainTextEncryption calls in source', () => {
  const hits = [];
  for (const file of SOURCE_FILES) {
    const code = stripComments(fs.readFileSync(file.full, 'utf8'));
    if (/\bsetUsePlainTextEncryption\b/.test(code)) {
      hits.push(file.rel);
    }
  }
  assert.deepEqual(hits, [], `Forbidden setUsePlainTextEncryption call in: ${hits.join(', ')}`);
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

test('E0-07 platform hygiene guard rejects hardcoded OS/executable patterns outside platform/', () => {
  const entries = SOURCE_FILES
    .filter(f => f.ext !== '.html')
    .map(f => ({ rel: f.rel, content: fs.readFileSync(f.full, 'utf8') }));
  assert.deepEqual(scanPlatformHygiene(entries), []);

  const fixtureFindings = scanPlatformHygiene([
    { rel: 'backend/bad.js', content: "if (process.platform === 'win32') {\n  spawn(\n    'powershell',\n    ['-c']\n  );\n}" },
    { rel: 'backend/bad2.js', content: "const p = '%USERPROFILE%\\\\foo'; const e = 'bin/app.exe'; const bare = 'piper.exe';" },
    { rel: 'platform/ok.js', content: "if (process.platform === 'win32') {}" },
    { rel: 'renderer/ui.js', content: 'const label = "PowerShell";' },
  ]);
  assert.ok(fixtureFindings.some(f => f.includes('backend/bad.js:1 [process.platform]')));
  assert.ok(fixtureFindings.some(f => f.includes('backend/bad.js:1 [direct OS equality branch]')));
  assert.ok(fixtureFindings.some(f => f.includes('backend/bad.js:2 [Windows executable/shell invocation]')));
  assert.ok(fixtureFindings.some(f => f.includes('backend/bad2.js:1 [hardcoded Windows path/env]')));
  assert.ok(fixtureFindings.some(f => f.includes('bin/app.exe') || f.includes('backend/bad2.js:1 [.exe binary path literal]')));
  assert.equal(fixtureFindings.filter(f => f.includes('backend/bad2.js:1 [.exe binary path literal]')).length, 2);
  assert.equal(fixtureFindings.some(f => f.startsWith('platform/')), false);
  assert.equal(fixtureFindings.some(f => f.startsWith('renderer/ui.js')), false);

  const allowlisted = scanPlatformHygiene([
    { rel: 'ipc-policy.js', content: "if (/\\btaskkill\\b/.test(cmd)) {}" },
    { rel: 'backend/voice/whisper-assets-manifest.js', content: "const p = 'bin/whisper/whisper-cli.exe';" },
  ]);
  assert.deepEqual(allowlisted, []);
});
