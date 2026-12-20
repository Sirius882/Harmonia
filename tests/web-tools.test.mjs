import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  extractReadableText,
  fetchWeb,
  parseBingRss,
  parseDuckDuckGoLite,
  searchWeb,
  validatePublicUrl,
} from '../lib/web-tools.mjs';

test('validatePublicUrl blocks local, private, credentialed and non-http URLs', async () => {
  const publicLookup = async () => [{ address: '93.184.216.34' }];
  const privateLookup = async () => [{ address: '10.0.0.5' }];

  const ok = await validatePublicUrl('https://example.com/page', { lookup: publicLookup });
  assert.equal(ok.hostname, 'example.com');

  for (const bad of [
    'file:///etc/passwd',
    'ftp://example.com/a',
    'https://user:pass@example.com/',
    'http://localhost:8080/health',
    'http://sub.local/test',
    'http://127.0.0.1/admin',
    'http://169.254.169.254/latest/meta-data/',
    'http://192.168.1.1/',
    'http://[::1]/',
    'http://[::ffff:127.0.0.1]/',
    'https://private.example/',
  ]) {
    await assert.rejects(() => validatePublicUrl(bad, { lookup: bad.includes('private.example') ? privateLookup : publicLookup }));
  }

  const fakeIpOk = await validatePublicUrl('https://example.com', { allowProxyFakeIp: true, lookup: privateLookup });
  assert.equal(fakeIpOk.hostname, 'example.com');
  await assert.rejects(() => validatePublicUrl('http://127.0.0.1:8080/', { allowProxyFakeIp: true, lookup: privateLookup }));
});

test('extractReadableText, parseBingRss and parseDuckDuckGoLite parse cleanly and reject challenges', () => {
  const html = '<html><head><style>.x{}</style><script>alert(1)</script></head><body><h1>Hello &amp; Hi</h1><p>Line 1<br>Line 2</p></body></html>';
  assert.equal(extractReadableText(html, 'text/html'), 'Hello & Hi\nLine 1\nLine 2');
  assert.equal(extractReadableText('{"a":1}', 'application/json'), '{\n  "a": 1\n}');

  const rss = `<?xml version="1.0"?><rss><channel>
    <item><title><![CDATA[Node.js &amp; Docs]]></title><link>https://nodejs.org/</link><description>Official &lt;b&gt;docs&lt;/b&gt;</description></item>
    <item><title>Skip bad</title><link>javascript:alert(1)</link><description>Bad</description></item>
  </channel></rss>`;
  assert.deepEqual(parseBingRss(rss, 5), [
    { title: 'Node.js & Docs', url: 'https://nodejs.org/', snippet: 'Official docs' },
  ]);

  const ddg = `<a class="result-link" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fdocs">Example</a>
    <td class="result-snippet">Clean snippet</td>`;
  assert.deepEqual(parseDuckDuckGoLite(ddg, 5), [
    { title: 'Example', url: 'https://example.com/docs', snippet: 'Clean snippet' },
  ]);
  assert.deepEqual(parseDuckDuckGoLite('<div class="anomaly-modal">captcha</div>', 5), []);
});

test('searchWeb supports configured providers and falls back from Bing RSS to DuckDuckGo Lite', async () => {
  const calls = [];
  const searx = await searchWeb({ query: 'test', maxResults: 2 }, { env: { SEARXNG_URL: 'https://searx.example' } }, undefined, async url => {
    calls.push(String(url));
    return new Response(JSON.stringify({ results: [{ title: 'S1', url: 'https://s1.example', content: 'c1' }] }), { status: 200 });
  });
  assert.equal(searx.provider, 'searxng');
  assert.equal(searx.sources[0].url, 'https://s1.example');

  const fallback = await searchWeb({ query: 'fallback test', maxResults: 2 }, { env: {} }, undefined, async url => {
    calls.push(String(url));
    if (String(url).includes('bing.com')) return new Response('blocked', { status: 403 });
    return new Response('<a class="result-link" href="https://ddg.example/">DDG</a><td class="result-snippet">ok</td>', { status: 200 });
  });
  assert.equal(fallback.provider, 'duckduckgo-lite');
  assert.equal(fallback.sources[0].url, 'https://ddg.example/');

  await assert.rejects(() => searchWeb({ query: 'none' }, { env: {} }, undefined, async () => new Response('nope', { status: 403 })), /Web search unavailable/);
  await assert.rejects(() => searchWeb({ query: '   ' }, { env: {} }));
});

test('fetchWeb validates redirects, rejects binary content and truncates output', async () => {
  const publicLookup = async () => [{ address: '93.184.216.34' }];
  await assert.rejects(() => fetchWeb({ url: 'https://example.com/start' }, { env: {} }, undefined, async () => {
    return new Response('', { status: 302, headers: { location: 'http://127.0.0.1/secret' } });
  }, publicLookup), /Private IP|blocked/i);

  await assert.rejects(() => fetchWeb({ url: 'https://example.com/bin' }, { env: {} }, undefined, async () => {
    return new Response('bytes', { status: 200, headers: { 'content-type': 'image/png' } });
  }, publicLookup), /Unsupported content type/);

  const res = await fetchWeb({ url: 'https://example.com/a', maxChars: 10 }, { env: {} }, undefined, async url => {
    if (url === 'https://example.com/a') return new Response('', { status: 301, headers: { location: '/b' } });
    return new Response('<p>Hello wonderful world</p>', { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
  }, publicLookup);
  assert.equal(res.url, 'https://example.com/b');
  assert.equal(res.body.content, 'Hello wond');
  assert.equal(res.truncated, true);
});
