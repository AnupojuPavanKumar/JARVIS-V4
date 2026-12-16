// open_url.js — JARVIS skill: open a URL in the default browser
// args: { url: string }
'use strict';

const { parseSkillArgs } = require('../core/skills/path-confinement');

const parsedArgs = parseSkillArgs(process.argv);
if (!parsedArgs.ok) { console.log(JSON.stringify({ ok: false, error: parsedArgs.error })); process.exit(0); }
const args = parsedArgs.args;
let urlStr = (typeof args.url === 'string' ? args.url : '').trim();
if (!urlStr) { console.log(JSON.stringify({ ok: false, error: 'No URL provided.' })); process.exit(0); }
const hasScheme = /^[A-Za-z][A-Za-z0-9+.-]*:/.test(urlStr);
if (!hasScheme) {
    if (/^[A-Za-z0-9.-]+\.[A-Za-z]{2,}(:\d+)?([/?#].*)?$/.test(urlStr)) {
        urlStr = 'https://' + urlStr;
    } else {
        console.log(JSON.stringify({ ok: false, error: 'Invalid URL.' })); process.exit(0);
    }
}

let parsed;
try {
  parsed = new URL(urlStr);
} catch (e) {
  console.log(JSON.stringify({ ok: false, error: 'Invalid URL.' })); process.exit(0);
}

if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
  || parsed.username || parsed.password) {
  console.log(JSON.stringify({ ok: false, error: 'Unsupported or unsafe URL.' }));
  process.exit(0);
}

const { createHostRuntime } = require('../platform/host');
const runtime = createHostRuntime();

runtime.apps.openUrl(parsed.href).then(result => {
  if (result.ok) {
    console.log(JSON.stringify({ ok: true, result: `Opened ${parsed.href} in browser.` }));
  } else {
    console.log(JSON.stringify({ ok: false, error: result.error }));
  }
}).catch(error => {
  console.log(JSON.stringify({ ok: false, error: error.message }));
});
