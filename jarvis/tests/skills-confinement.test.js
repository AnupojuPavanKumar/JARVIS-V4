'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { ToolRegistry } = require('../core/tools/tool-registry');
const { resolveConfinedPath } = require('../core/skills/path-confinement');
const { killProcess } = require('../skills/process_manager');

const SKILLS_DIR = path.join(__dirname, '..', 'skills');

function runSkillScript(scriptName, rawArg, envOverrides = {}) {
  const scriptPath = path.join(SKILLS_DIR, scriptName);
  const env = { ...process.env, ...envOverrides };
  if (!Object.prototype.hasOwnProperty.call(envOverrides, 'JARVIS_WORKSPACE_ROOT')) {
    delete env.JARVIS_WORKSPACE_ROOT;
  }
  const res = spawnSync(process.execPath, [scriptPath, rawArg], {
    env,
    encoding: 'utf8',
    timeout: 10000,
  });
  return JSON.parse(res.stdout);
}

test('S1-03: manifest rejects caller-supplied workspaceRoot and accepts pid in process_manager', async () => {
  const registry = new ToolRegistry({ skillsDir: SKILLS_DIR });
  const loaded = await registry.load();
  assert.equal(loaded.ok, true);

  for (const id of ['code_inspector', 'propose_patch', 'apply_patch']) {
    const check = registry.validateCall({
      tool: id,
      args: { targetPath: 'README.md', workspaceRoot: os.tmpdir(), newContent: 'x', patch: 'x' },
    });
    assert.equal(check.ok, false, `${id} should reject caller workspaceRoot`);
    assert.match(check.error, /Unknown param "workspaceRoot"/);
  }

  const pmCheck = registry.validateCall({
    tool: 'process_manager',
    args: { action: 'kill', pid: 1234, name: 'notepad' },
  });
  assert.equal(pmCheck.ok, true);
});

test('S1-03: workspace skills ignore args.workspaceRoot / args.allowedBase and block secrets & traversal', async () => {
  const outsideDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-outside-root-')));
  const workspaceDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-trusted-root-')));
  try {
    const outsideFile = path.join(outsideDir, 'secret.txt');
    fs.writeFileSync(outsideFile, 'outside-secret');
    fs.writeFileSync(path.join(workspaceDir, '.env'), 'API_KEY=secret123');
    fs.writeFileSync(path.join(workspaceDir, 'notes.txt'), 'hello workspace\n');
    fs.writeFileSync(path.join(workspaceDir, 'binary.dat'), Buffer.from([0x41, 0x00, 0x42]));

    // Passing outsideDir as args.workspaceRoot must NOT allow reading outsideFile.
    const ciEscape = runSkillScript('code_inspector.js', JSON.stringify({
      workspaceRoot: outsideDir,
      targetPath: 'secret.txt',
    }), { JARVIS_WORKSPACE_ROOT: workspaceDir });
    assert.equal(ciEscape.ok, false);

    // Reading .env inside trusted workspace must be denied.
    const ciSecret = runSkillScript('code_inspector.js', JSON.stringify({
      targetPath: '.env',
    }), { JARVIS_WORKSPACE_ROOT: workspaceDir });
    assert.equal(ciSecret.ok, false);
    assert.match(ciSecret.error, /Secret or credential/);

    // Reading normal file inside trusted workspace via ToolRegistry context succeeds.
    const registry = new ToolRegistry({ skillsDir: SKILLS_DIR });
    await registry.load();
    const readRes = await registry.execute(
      { tool: 'code_inspector', args: { targetPath: 'notes.txt' } },
      { context: { workspaceRoot: workspaceDir } }
    );
    assert.equal(readRes.ok, true);
    assert.equal(readRes.data, 'hello workspace\n');

    // workspace_navigator ignores args.allowedBase and blocks binaries & .env.
    const navBinary = runSkillScript('workspace_navigator.js', JSON.stringify({
      command: 'read-file',
      path: path.join(workspaceDir, 'binary.dat'),
      allowedBase: outsideDir,
    }), { JARVIS_WORKSPACE_ROOT: workspaceDir });
    assert.equal(navBinary.success, false);
    assert.match(navBinary.error, /binary/i);

    const navEscape = runSkillScript('workspace_navigator.js', JSON.stringify({
      command: 'read-file',
      path: outsideFile,
      allowedBase: outsideDir,
    }), { JARVIS_WORKSPACE_ROOT: workspaceDir });
    assert.equal(navEscape.success, false);
    assert.match(navEscape.error, /outside/i);

    // Traversal out of workspaceRoot via resolveConfinedPath fails.
    assert.equal(resolveConfinedPath(workspaceDir, '../secret.txt').ok, false);
  } finally {
    fs.rmSync(outsideDir, { recursive: true, force: true });
    fs.rmSync(workspaceDir, { recursive: true, force: true });
  }
});

test('S1-03: process_manager verifies live PID ownership and blocks protected PIDs', async () => {
  const terminated = [];
  const fakeRuntime = {
    processes: {
      isProtected(name) {
        return ['lsass', 'electron'].includes(String(name || '').toLowerCase().replace(/\.exe$/, ''));
      },
      async list() {
        return [
          { pid: 100, name: 'lsass.exe' },
          { pid: 200, name: 'chrome.exe' },
          { pid: 300, name: 'notepad.exe' },
        ];
      },
      async terminate(pid) {
        terminated.push(pid);
        return { ok: true };
      },
    },
  };

  // Protected PID paired with benign name must fail closed.
  const spoofProtected = await killProcess(100, 'notepad.exe', fakeRuntime);
  assert.equal(spoofProtected.ok, false);
  assert.match(spoofProtected.error, /system-critical/i);
  assert.equal(terminated.length, 0);

  // Mismatched name for live PID must fail closed.
  const mismatch = await killProcess(200, 'notepad.exe', fakeRuntime);
  assert.equal(mismatch.ok, false);
  assert.match(mismatch.error, /belongs to "chrome\.exe"/i);
  assert.equal(terminated.length, 0);

  // Non-existent PID must fail closed.
  const missing = await killProcess(9999, 'notepad.exe', fakeRuntime);
  assert.equal(missing.ok, false);
  assert.match(missing.error, /No live process/);

  // Matching unprotected live PID terminates.
  const valid = await killProcess(300, 'notepad.exe', fakeRuntime);
  assert.equal(valid.ok, true);
  assert.deepEqual(terminated, [300]);
});

test('S1-03: skills handle malformed JSON argv cleanly without uncaught SyntaxError', () => {
  for (const script of ['code_inspector.js', 'propose_patch.js', 'apply_patch.js', 'kill_process.js', 'open_app.js', 'open_url.js', 'open_search_in_browser.js', 'security_auditor.js']) {
    const out = runSkillScript(script, '{not-json');
    assert.equal(out.ok, false, `${script} should return structured error on bad JSON`);
    assert.match(out.error, /Invalid arguments JSON/);
  }
});

test('open_app and open_url parse CLI argv object instead of dropping args', () => {
  const disallowedApp = runSkillScript('open_app.js', JSON.stringify({ app: 'powershell' }));
  assert.equal(disallowedApp.ok, false);
  assert.match(disallowedApp.error, /App not in allowlist: powershell/);

  const badScheme = runSkillScript('open_url.js', JSON.stringify({ url: 'file:///C:/Windows/win.ini' }));
  assert.equal(badScheme.ok, false);
  assert.match(badScheme.error, /Unsupported or unsafe URL/);

  const nullAuditor = runSkillScript('security_auditor.js', 'null');
  assert.equal(nullAuditor.ok, false);
  assert.match(nullAuditor.error, /JSON object/);
});
