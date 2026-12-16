const net = require('net');
const { safeFetchJson } = require('../core/net/safe-fetch');
const { parseSkillArgs } = require('../core/skills/path-confinement');

async function fetchJson(url) {
    const { data } = await safeFetchJson(url, {
        headers: {
            'User-Agent': 'JARVIS-Skill/1.0',
            'Accept': 'application/json'
        }
    });
    return data;
}

async function runIpLookup() {
    const parsed = parseSkillArgs(process.argv);
    if (!parsed.ok) {
        return console.log(JSON.stringify({ ok: false, skill: 'ip_lookup', error: parsed.error }));
    }
    const ip = String(parsed.args.ip || '').trim();
    if (ip && net.isIP(ip) === 0) {
        return console.log(JSON.stringify({ ok: false, skill: 'ip_lookup', error: 'Invalid IP address.' }));
    }

    // If no IP given, look up caller's own public IP
    const url = ip
        ? `https://ipapi.co/${encodeURIComponent(ip)}/json/`
        : 'https://ipapi.co/json/';

    try {
        const data = await fetchJson(url);

        if (data.error) {
            return console.log(JSON.stringify({
                ok: false,
                skill: 'ip_lookup',
                error: data.reason || data.error
            }));
        }

        console.log(JSON.stringify({
            ok: true,
            skill: 'ip_lookup',
            data: {
                ip: data.ip,
                city: data.city,
                region: data.region,
                country: data.country_name,
                country_code: data.country_code,
                latitude: data.latitude,
                longitude: data.longitude,
                timezone: data.timezone,
                utc_offset: data.utc_offset,
                isp: data.org,
                currency: data.currency
            }
        }));
    } catch (err) {
        console.log(JSON.stringify({
            ok: false,
            skill: 'ip_lookup',
            error: err.message || err.toString()
        }));
    }
}

runIpLookup();
