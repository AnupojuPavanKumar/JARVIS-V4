'use strict';

const dns = require('node:dns');
const net = require('node:net');

const DEFAULT_TIMEOUT_MS = 10000;
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_REDIRECTS = 3;

function parseIpv4Bytes(ip) {
  if (net.isIPv4(ip)) {
    return ip.split('.').map(n => parseInt(n, 10));
  }
  return null;
}

function isDisallowedIpv4(bytes) {
  const [a, b] = bytes;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // RFC1918
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a === 127) return true; // loopback
  if (a === 169 && b === 254) return true; // link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
  if (a === 192 && b === 0 && bytes[2] === 0) return true; // IETF protocol
  if (a === 192 && b === 0 && bytes[2] === 2) return true; // TEST-NET-1
  if (a === 192 && b === 168) return true; // RFC1918
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmark
  if (a === 198 && b === 51 && bytes[2] === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && bytes[2] === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // multicast / reserved
  return false;
}

function parseIpv6Groups(rawIp) {
  const ip = String(rawIp || '').split('%')[0].toLowerCase();
  if (!net.isIPv6(ip)) return null;
  const halves = ip.split('::');
  if (halves.length > 2) return null;

  const parseSide = side => {
    if (!side) return [];
    const parts = side.split(':');
    const groups = [];
    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i];
      if (part.includes('.')) {
        const v4 = parseIpv4Bytes(part);
        if (!v4) return null;
        groups.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      } else {
        groups.push(parseInt(part, 16));
      }
    }
    return groups;
  };

  const left = parseSide(halves[0]);
  if (!left) return null;
  const right = halves.length === 2 ? parseSide(halves[1]) : [];
  if (!right) return null;
  const fill = halves.length === 2 ? 8 - (left.length + right.length) : 0;
  if (fill < 0) return null;
  const groups = [...left, ...new Array(fill).fill(0), ...right];
  return groups.length === 8 ? groups : null;
}

function isDisallowedIp(rawIp) {
  const ip = String(rawIp || '').trim().replace(/^\[|\]$/g, '');
  const v4 = parseIpv4Bytes(ip);
  if (v4) return isDisallowedIpv4(v4);

  const groups = parseIpv6Groups(ip);
  if (!groups) return true;

  const isAllZeroExceptLast = groups.slice(0, 7).every(g => g === 0);
  if (isAllZeroExceptLast && (groups[7] === 0 || groups[7] === 1)) return true; // :: and ::1

  // IPv4-mapped (::ffff:a.b.c.d) or IPv4-compatible (::a.b.c.d) or 6to4 (2002::/16)
  if (groups.slice(0, 5).every(g => g === 0) && (groups[5] === 0xffff || groups[5] === 0)) {
    const mapped = [groups[6] >> 8, groups[6] & 0xff, groups[7] >> 8, groups[7] & 0xff];
    return isDisallowedIpv4(mapped);
  }
  if (groups[0] === 0x2002) {
    const relay = [groups[1] >> 8, groups[1] & 0xff, groups[2] >> 8, groups[2] & 0xff];
    return isDisallowedIpv4(relay);
  }
  if ((groups[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
  if ((groups[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((groups[0] & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  return false;
}

async function validatePublicUrl(rawUrl, { lookup = dns.promises.lookup } = {}) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new Error('URL must be a non-empty string');
  }
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch (_) {
    throw new Error('Invalid URL format');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Disallowed URL scheme: ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('Credentials in URL are not allowed');
  }

  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) {
    throw new Error(`Disallowed internal host: ${host}`);
  }

  if (net.isIP(host)) {
    if (isDisallowedIp(host)) {
      throw new Error(`Disallowed private or loopback IP: ${host}`);
    }
    return parsed;
  }

  const records = await lookup(host, { all: true });
  const list = Array.isArray(records) ? records : [records];
  if (list.length === 0) {
    throw new Error(`Could not resolve host: ${host}`);
  }
  for (const entry of list) {
    if (!entry || !entry.address || isDisallowedIp(entry.address)) {
      throw new Error(`Disallowed resolved IP for ${host}: ${entry?.address || 'unknown'}`);
    }
  }
  return parsed;
}

async function readBoundedText(response, maxBytes) {
  if (!response.body || typeof response.body.getReader !== 'function') {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new Error(`Response exceeded ${maxBytes} bytes`);
    }
    return text;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch (_) {}
        throw new Error(`Response exceeded ${maxBytes} bytes`);
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    try { reader.releaseLock(); } catch (_) {}
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function safeFetch(rawUrl, {
  method = 'GET',
  headers = {},
  body = undefined,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxBytes = DEFAULT_MAX_BYTES,
  maxRedirects = DEFAULT_MAX_REDIRECTS,
  signal = null,
  fetchImpl = globalThis.fetch,
  lookup = dns.promises.lookup,
} = {}) {
  if (typeof fetchImpl !== 'function') {
    throw new Error('fetch implementation is unavailable');
  }
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

  let currentUrl = (await validatePublicUrl(rawUrl, { lookup })).href;
  let currentMethod = method;
  let currentBody = body;

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const response = await fetchImpl(currentUrl, {
      method: currentMethod,
      headers,
      ...(currentBody !== undefined ? { body: currentBody } : {}),
      redirect: 'manual',
      signal: combinedSignal,
    });

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers && typeof response.headers.get === 'function'
        ? response.headers.get('location')
        : null;
      if (!location) return response;
      if (hop >= maxRedirects) {
        throw new Error(`Too many redirects (max ${maxRedirects})`);
      }
      const nextUrl = new URL(location, currentUrl).href;
      currentUrl = (await validatePublicUrl(nextUrl, { lookup })).href;
      if (response.status === 301 || response.status === 302 || response.status === 303) {
        currentMethod = 'GET';
        currentBody = undefined;
      }
      continue;
    }

    return response;
  }

  throw new Error('Redirect limit exceeded');
}

async function safeFetchText(rawUrl, options = {}) {
  const { maxBytes = DEFAULT_MAX_BYTES, allowStatuses = [], ...fetchOptions } = options;
  const response = await safeFetch(rawUrl, { ...fetchOptions, maxBytes });
  const text = await readBoundedText(response, maxBytes);
  if (!response.ok && !allowStatuses.includes(response.status)) {
    throw new Error(`HTTP ${response.status}${response.statusText ? `: ${response.statusText}` : ''}`);
  }
  return { status: response.status, ok: response.ok, text, url: response.url || rawUrl };
}

async function safeFetchJson(rawUrl, options = {}) {
  const { status, ok, text, url } = await safeFetchText(rawUrl, options);
  try {
    return { status, ok, data: JSON.parse(text), url };
  } catch (error) {
    throw new Error(`Invalid JSON response: ${error.message}`);
  }
}

module.exports = {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_REDIRECTS,
  DEFAULT_TIMEOUT_MS,
  isDisallowedIp,
  readBoundedText,
  safeFetch,
  safeFetchJson,
  safeFetchText,
  validatePublicUrl,
};
