'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  isDisallowedIp,
  validatePublicUrl,
  safeFetch,
  safeFetchText,
  safeFetchJson,
} = require('../core/net/safe-fetch');

const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];
const privateLookup = async () => [{ address: '127.0.0.1', family: 4 }];
const metadataLookup = async () => [{ address: '169.254.169.254', family: 4 }];
const ipv6MappedLookup = async () => [{ address: '::ffff:127.0.0.1', family: 6 }];

test('isDisallowedIp blocks loopback, private, CGNAT, link-local/metadata, and special IPv6 ranges', () => {
  for (const ip of [
    '127.0.0.1',
    '10.0.0.1',
    '172.16.0.5',
    '192.168.1.10',
    '100.64.0.1',
    '169.254.169.254',
    '0.0.0.0',
    '224.0.0.1',
    '::',
    '::1',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    'fc00::1',
    'fd12::1',
    'fe80::1',
    '2002:7f00:0001::1',
    'ff02::1',
  ]) {
    assert.equal(isDisallowedIp(ip), true, `expected ${ip} to be disallowed`);
  }
  assert.equal(isDisallowedIp('93.184.216.34'), false);
  assert.equal(isDisallowedIp('2606:2800:220:1:248:1893:25c8:1946'), false);
});

test('validatePublicUrl rejects non-http, embedded credentials, localhost, and private DNS targets', async () => {
  await assert.rejects(() => validatePublicUrl('file:///etc/passwd', { lookup: publicLookup }), /disallowed url scheme/i);
  await assert.rejects(() => validatePublicUrl('https://user:pass@example.com/', { lookup: publicLookup }), /credential/i);
  await assert.rejects(() => validatePublicUrl('http://localhost/test', { lookup: publicLookup }), /disallowed|blocked/i);
  await assert.rejects(() => validatePublicUrl('https://evil.test/', { lookup: privateLookup }), /disallowed/i);
  await assert.rejects(() => validatePublicUrl('https://meta.test/', { lookup: metadataLookup }), /disallowed/i);
  await assert.rejects(() => validatePublicUrl('https://mapped.test/', { lookup: ipv6MappedLookup }), /disallowed/i);
});

test('safeFetch re-validates HTTP redirects and blocks redirect to private IP', async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return new Response('', {
      status: 302,
      headers: { Location: 'http://127.0.0.1:8080/secret' },
    });
  };
  await assert.rejects(
    () => safeFetch('https://example.com/start', { fetchImpl, lookup: publicLookup }),
    /disallowed/i
  );
  assert.equal(calls, 1);
});

test('safeFetchText enforces maxBytes and returns parsed JSON via safeFetchJson', async () => {
  const fetchImpl = async () => new Response('x'.repeat(200), { status: 200 });
  await assert.rejects(
    () => safeFetchText('https://example.com/big', { fetchImpl, lookup: publicLookup, maxBytes: 50 }),
    /limit|size|byte/i
  );

  const jsonFetch = async () => new Response(JSON.stringify({ ok: true }), { status: 200 });
  const res = await safeFetchJson('https://example.com/ok', { fetchImpl: jsonFetch, lookup: publicLookup });
  assert.deepEqual(res.data, { ok: true });
});

test('safeFetch propagates AbortSignal timeout', async () => {
  const fetchImpl = async (_url, init) => new Promise((_resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(new Error('aborted')));
  });
  await assert.rejects(
    () => safeFetch('https://example.com/slow', { fetchImpl, lookup: publicLookup, timeoutMs: 25 }),
    /aborted/i
  );
});
