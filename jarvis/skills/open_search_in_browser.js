// open_search_in_browser.js — JARVIS skill: search the web via the default browser
// args: { query: string }
'use strict';

const { parseSkillArgs } = require('../core/skills/path-confinement');

const parsed = parseSkillArgs(process.argv);
if (!parsed.ok) {
  console.log(JSON.stringify({ ok: false, error: parsed.error }));
  process.exit(0);
}
const args = parsed.args;

const query = typeof args.query === 'string' ? args.query.trim() : '';
if (!query) {
  console.log(JSON.stringify({ ok: false, error: 'No search query provided.' }));
  process.exit(0);
}

const url = 'https://www.google.com/search?q=' + encodeURIComponent(query);
const { createHostRuntime } = require('../platform/host');
const runtime = createHostRuntime();

runtime.apps.openUrl(url).then(result => {
  if (result.ok) {
    console.log(JSON.stringify({ ok: true, result: `Searching for "${query}"...` }));
  } else {
    console.log(JSON.stringify({ ok: false, error: result.error }));
  }
}).catch(error => {
  console.log(JSON.stringify({ ok: false, error: error.message }));
});
