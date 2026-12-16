'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const { loadVerifiedSkillsManifest } = require('../core/skills/manifest');

const SKILLS_DIR = path.join(__dirname, '..', 'skills');
const MANIFEST_PATH = path.join(SKILLS_DIR, 'manifest.json');

const VALID_PARAM_TYPES = new Set(['string', 'number', 'integer', 'boolean']);
const VALID_RISK_LEVELS = new Set(['read', 'write', 'destructive']);

test('S1-08 manifest parity: Ed25519 signature verifies against bundled manifest', async () => {
  const verification = await loadVerifiedSkillsManifest({ skillsDir: SKILLS_DIR });
  assert.equal(verification.ok, true, verification.error || 'Manifest verification failed');
});

test('S1-08 manifest parity: every manifest skill has valid risk, params schema, and scriptHash', () => {
  const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
  assert.equal(Array.isArray(manifest.skills), true);

  const declaredScripts = new Set();
  for (const skill of manifest.skills) {
    assert.equal(typeof skill.id, 'string', 'skill.id must be a string');
    assert.equal(VALID_RISK_LEVELS.has(skill.risk), true, `${skill.id} invalid risk: ${skill.risk}`);
    assert.equal(Boolean(skill.params && typeof skill.params === 'object' && !Array.isArray(skill.params)), true, `${skill.id} missing params object`);

    for (const [paramName, spec] of Object.entries(skill.params)) {
      assert.equal(
        VALID_PARAM_TYPES.has(spec && spec.type),
        true,
        `${skill.id}.${paramName} has invalid param type: ${spec && spec.type}`,
      );
      if (spec.required !== undefined) {
        assert.equal(typeof spec.required, 'boolean', `${skill.id}.${paramName}.required must be boolean`);
      }
    }

    if (skill.type === 'js' || skill.script) {
      assert.equal(typeof skill.script, 'string', `${skill.id} missing script path`);
      declaredScripts.add(skill.script);
      const scriptPath = path.join(SKILLS_DIR, skill.script);
      assert.equal(fs.existsSync(scriptPath), true, `${skill.id} missing script file: ${skill.script}`);
      const actualHash = crypto.createHash('sha256').update(fs.readFileSync(scriptPath)).digest('hex');
      assert.equal(skill.scriptHash, actualHash, `${skill.id} scriptHash stale — run npm run sign-skills`);
    }
  }

  // Write/destructive skill scripts must guard JSON argv parsing via parseSkillArgs
  for (const skill of manifest.skills) {
    if (skill.risk !== 'read' && skill.script) {
      const source = fs.readFileSync(path.join(SKILLS_DIR, skill.script), 'utf8');
      assert.match(source, /parseSkillArgs|try\s*\{\s*args\s*=\s*JSON\.parse/, `${skill.id} must safely parse argv JSON`);
    }
  }
});
