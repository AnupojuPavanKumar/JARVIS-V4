const { safeFetchJson } = require('../core/net/safe-fetch');
const { parseSkillArgs } = require('../core/skills/path-confinement');

async function fetchJson(url) {
    const { data } = await safeFetchJson(url, {
        headers: {
            'User-Agent': 'JARVIS-Skill/1.0 (educational; contact@jarvis.local)',
            'Accept': 'application/json'
        }
    });
    return data;
}

async function runWikipedia() {
    const parsed = parseSkillArgs(process.argv);
    if (!parsed.ok) {
        return console.log(JSON.stringify({ ok: false, skill: 'wikipedia_summary', error: parsed.error }));
    }
    const query = String(parsed.args.query || '').trim();

    if (!query) {
        return console.log(JSON.stringify({
            ok: false,
            skill: 'wikipedia_summary',
            error: 'Missing required param "query"'
        }));
    }

    try {
        // Search for the best matching article title
        const encoded = encodeURIComponent(query);
        const searchUrl = `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encoded}&srlimit=1&format=json&origin=*`;
        const searchResult = await fetchJson(searchUrl);
        const hits = searchResult?.query?.search || [];

        if (!hits.length) {
            return console.log(JSON.stringify({
                ok: true,
                skill: 'wikipedia_summary',
                data: { found: false, query }
            }));
        }

        const title = hits[0].title;
        const encodedTitle = encodeURIComponent(title.replace(/ /g, '_'));
        const summaryUrl = `https://en.wikipedia.org/api/rest_v1/page/summary/${encodedTitle}`;
        const page = await fetchJson(summaryUrl);

        console.log(JSON.stringify({
            ok: true,
            skill: 'wikipedia_summary',
            data: {
                found: true,
                title: page.title,
                extract: page.extract || page.description || 'No summary available.',
                url: page.content_urls?.desktop?.page || `https://en.wikipedia.org/wiki/${encodedTitle}`
            }
        }));
    } catch (err) {
        console.log(JSON.stringify({
            ok: false,
            skill: 'wikipedia_summary',
            error: err.message || err.toString()
        }));
    }
}

runWikipedia();
