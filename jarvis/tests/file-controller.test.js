'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const registerFileController = require('../backend/controllers/FileController');
const { createProjectRegistry } = require('../backend/security/project-registry');

function makeHarness({ durable = true, savePath = null } = {}) {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-file-controller-test-'));
  const handles = new Map();
  const audits = [];
  const projectRegistry = createProjectRegistry({ audit: () => {} });

  registerFileController({
    ipcMain: {
      handle(channel, fn) { handles.set(channel, fn); },
    },
    app: { getPath: () => userData },
    paths: { userData },
    mainWindowProvider: () => ({ isDestroyed: () => false }),
    secAudit: (action, detail, verdict) => audits.push({ action, detail, verdict }),
    projectRegistry,
    auditStatus: () => ({ durable }),
    nativeDialog: {
      async showSaveDialog() {
        if (!savePath) return { canceled: true };
        return { canceled: false, filePath: savePath };
      },
      async showOpenDialog() {
        return { canceled: true, filePaths: [] };
      },
    },
  });

  return {
    userData,
    audits,
    invoke(channel, ...args) {
      return handles.get(channel)({}, ...args);
    },
    cleanup() {
      fs.rmSync(userData, { recursive: true, force: true });
    },
  };
}

test('S1-05: fs-dialog-save fails closed when durable audit logging is unavailable', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-save-target-'));
  const target = path.join(dir, 'export.md');
  const h = makeHarness({ durable: false, savePath: target });
  try {
    const res = await h.invoke('fs-dialog-save', 'export.md', '# hello');
    assert.equal(res.ok, false);
    assert.match(res.error, /durable audit/i);
    assert.equal(fs.existsSync(target), false);
    assert.ok(h.audits.some(a => a.action === 'EXPORT_SAVE' && a.verdict === 'FAIL_CLOSED'));
  } finally {
    h.cleanup();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('S1-05: fs-dialog-save validates content and audits successful exports', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-save-target-'));
  const target = path.join(dir, 'export.md');
  const h = makeHarness({ durable: true, savePath: target });
  try {
    const badType = await h.invoke('fs-dialog-save', 'export.md', { bad: true });
    assert.equal(badType.ok, false);
    assert.match(badType.error, /must be a string/i);

    const huge = await h.invoke('fs-dialog-save', 'export.md', 'x'.repeat(10 * 1024 * 1024 + 10));
    assert.equal(huge.ok, false);
    assert.match(huge.error, /too large/i);

    const ok = await h.invoke('fs-dialog-save', 'export.md', '# exported');
    assert.equal(ok.ok, true);
    assert.equal(fs.readFileSync(target, 'utf8'), '# exported');
    assert.ok(h.audits.some(a => a.action === 'EXPORT_SAVE' && a.verdict === 'ALLOWED'));
  } finally {
    h.cleanup();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
