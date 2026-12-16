// open_app.js — JARVIS skill: open a local application or allowlisted site
// args: { app: string }
'use strict';

const { parseSkillArgs } = require('../core/skills/path-confinement');

const parsed = parseSkillArgs(process.argv);
if (!parsed.ok) { console.log(JSON.stringify({ ok: false, error: parsed.error })); process.exit(0); }
const args = parsed.args;
const app = (typeof args.app === 'string' ? args.app : '').trim();
if (!app) { console.log(JSON.stringify({ ok: false, error: 'No app name provided.' })); process.exit(0); }

const { createHostRuntime } = require('../platform/host');
const runtime = createHostRuntime();

const WEB_SHORTCUTS = {
  youtube: 'https://youtube.com',
  github: 'https://github.com',
  gamma: 'https://gamma.app',
};
const FRIENDLY_SYNONYMS = {
  google: 'chrome',
  'google chrome': 'chrome',
  edge: 'msedge',
  'vs code': 'code',
  paint: 'mspaint',
};
const key = app.toLowerCase();
const webTarget = Object.prototype.hasOwnProperty.call(WEB_SHORTCUTS, key) ? WEB_SHORTCUTS[key] : null;
const appTarget = Object.prototype.hasOwnProperty.call(FRIENDLY_SYNONYMS, key) ? FRIENDLY_SYNONYMS[key] : key;

const launch = webTarget
  ? runtime.apps.openUrl(webTarget)
  : runtime.apps.open(appTarget);

launch.then(result => {
  if (result.ok) {
    console.log(JSON.stringify({ ok: true, result: `Launched ${app}.` }));
  } else {
    console.log(JSON.stringify({ ok: false, error: result.error }));
  }
}).catch(error => {
  console.log(JSON.stringify({ ok: false, error: error.message }));
});
