import dns from 'node:dns/promises';
import net from 'node:net';

const DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const MAX_FETCH_BYTES = 5 * 1024 * 1024;
const MAX_REDIRECTS = 5;

const NAMED_ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  copy: '©', reg: '®', trade: '™', hellip: '…', mdash: '—', ndash: '–',
  lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', middot: '·',
};

export function decodeHtmlEntities(input) {
  return String(input ?? '').replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (match, entity) => {
    if (entity[0] === '#') {
      const code = entity[1] === 'x' || entity[1] === 'X'
        ? parseInt(entity.slice(2), 16)
        : parseInt(entity.slice(1), 10);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return match;
      try { return String.fromCodePoint(code); } catch { return match; }
    }
    return NAMED_ENTITIES[entity] ?? match;
  });
}

function isPrivateIp(ip) {
  const version = net.isIP(ip);
  if (version === 4) {
    const [a, b] = ip.split('.').map(Number);
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a >= 224) return true;
    return false;
  }
  if (version === 6) {
    const norm = ip.toLowerCase();
    if (norm === '::' || norm === '::1') return true;
    if (norm.startsWith('fc') || norm.startsWith('fd') || norm.startsWith('fe80:')) return true;
    if (norm.startsWith('::ffff:')) {
      const tail = norm.slice(7);
      if (net.isIP(tail) === 4) return isPrivateIp(tail);
      const hex = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(tail);
      if (hex) {
        const hi = parseInt(hex[1], 16), lo = parseInt(hex[2], 16);
        return isPrivateIp(`${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`);
      }
      return true;
    }
    return false;
  }
  return false;
}

export async function validatePublicUrl(rawUrl, { allowProxyFakeIp = false, lookup = dns.lookup } = {}) {
  let parsed;
  try { parsed = new URL(rawUrl); } catch { throw new Error('Invalid URL'); }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw new Error('Only public http(s) URLs without credentials are allowed');
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) {
    throw new Error('Local or private URLs are blocked');
  }
  if (net.isIP(host)) {
    if (isPrivateIp(host)) throw new Error('Private IP URLs are blocked');
    return parsed;
  }
  if (!allowProxyFakeIp) {
    const records = await lookup(host, { all: true });
    if (!records.length || records.some(rec => isPrivateIp(rec.address))) {
      throw new Error('URL resolves to a private or non-routable IP');
    }
  }
  return parsed;
}

export function extractReadableText(raw, contentType = '') {
  const text = String(raw ?? '');
  if (/application\/json|\+json/i.test(contentType)) {
    try { return JSON.stringify(JSON.parse(text), null, 2); } catch { return text; }
  }
  if (!/text\/html|application\/xhtml/i.test(contentType) && !/<(?:html|body|p|div|article|main)\b/i.test(text.slice(0, 1000))) {
    return text.replace(/\r\n/g, '\n').trim();
  }
  const cleaned = text
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|template|iframe)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<(?:br|\/p|\/div|\/li|\/tr|\/h[1-6]|\/blockquote|\/pre|\/section|\/article)\b[^>]*>/gi, '\n')
    .replace(/<(?:p|div|li|h[1-6]|blockquote|pre|section|article)\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');
  return decodeHtmlEntities(cleaned)
    .replace(/[ \t\f\v]+/g, ' ')
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean)
    .join('\n');
}

function stripTags(raw) {
  const unwrapped = String(raw ?? '').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/<[^>]+>/g, '');
  return decodeHtmlEntities(unwrapped).replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
}

export function parseBingRss(xml, maxResults = 8) {
  const sources = [];
  for (const match of String(xml ?? '').matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)) {
    const block = match[1];
    const title = stripTags(/<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(block)?.[1] || '');
    const rawUrl = stripTags(/<link\b[^>]*>([\s\S]*?)<\/link>/i.exec(block)?.[1] || '');
    const snippet = stripTags(/<description\b[^>]*>([\s\S]*?)<\/description>/i.exec(block)?.[1] || '');
    if (!rawUrl || !/^https?:\/\//i.test(rawUrl)) continue;
    sources.push({ title: title || rawUrl, url: rawUrl, snippet });
    if (sources.length >= maxResults) break;
  }
  return sources;
}

export function parseDuckDuckGoLite(html, maxResults = 8) {
  if (/anomaly-modal|captcha|challenge-form/i.test(html)) return [];
  const sources = [];
  const linkMatches = [...String(html ?? '').matchAll(/<a[^>]+class=['"][^'"]*result-link[^'"]*['"][^>]+href=['"]([^'"]+)['"][^>]*>([\s\S]*?)<\/a>/gi)];
  const snippetMatches = [...String(html ?? '').matchAll(/<td[^>]+class=['"][^'"]*result-snippet[^'"]*['"][^>]*>([\s\S]*?)<\/td>/gi)];
  for (let i = 0; i < linkMatches.length && sources.length < maxResults; i++) {
    let url = decodeHtmlEntities(linkMatches[i][1]);
    try {
      const parsed = new URL(url, 'https://lite.duckduckgo.com');
      const uddg = parsed.searchParams.get('uddg');
      if (uddg && /^https?:\/\//i.test(uddg)) url = uddg;
    } catch { continue; }
    if (!/^https?:\/\//i.test(url)) continue;
    const title = stripTags(linkMatches[i][2]);
    const snippet = stripTags(snippetMatches[i]?.[1] || '');
    sources.push({ title: title || url, url, snippet });
  }
  return sources;
}

async function readBoundedText(response, limitBytes = MAX_FETCH_BYTES) {
  const reader = response.body?.getReader?.();
  if (!reader) {
    const buf = Buffer.from(await response.arrayBuffer());
    return { text: buf.subarray(0, limitBytes).toString('utf8'), truncated: buf.length > limitBytes };
  }
  const chunks = [];
  let total = 0;
  let truncated = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (total + value.byteLength > limitBytes) {
        chunks.push(Buffer.from(value.subarray(0, limitBytes - total)));
        truncated = true;
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(Buffer.from(value));
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  return { text: Buffer.concat(chunks).toString('utf8'), truncated };
}

function combineSignal(signal, timeoutMs) {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

export async function searchWeb({ query, maxResults = 8 }, config = {}, signal, fetchImpl = fetch) {
  const trimmed = typeof query === 'string' ? query.trim() : '';
  if (!trimmed || trimmed.length > 1000) throw new Error('Invalid search query');
  const limit = Number.isInteger(maxResults) ? Math.max(1, Math.min(maxResults, 20)) : 8;
  const env = config?.env || {};
  const errors = [];

  if (env.SEARXNG_URL?.trim()) {
    try {
      const endpoint = new URL('/search', env.SEARXNG_URL.trim());
      endpoint.searchParams.set('q', trimmed);
      endpoint.searchParams.set('format', 'json');
      const res = await fetchImpl(endpoint, { headers: { Accept: 'application/json', 'User-Agent': DEFAULT_UA }, signal: combineSignal(signal, 15000) });
      if (!res.ok) throw new Error(`SearXNG HTTP ${res.status}`);
      const data = await res.json();
      const sources = (data?.results || []).filter(r => r?.url && /^https?:\/\//i.test(r.url)).slice(0, limit)
        .map(r => ({ title: String(r.title || r.url), url: String(r.url), snippet: String(r.content || '') }));
      if (sources.length) return { query: trimmed, provider: 'searxng', sources, content: '' };
    } catch (error) { errors.push(`searxng:${error.message}`); }
  }

  if (env.BRAVE_API_KEY?.trim()) {
    try {
      const endpoint = new URL('https://api.search.brave.com/res/v1/web/search');
      endpoint.searchParams.set('q', trimmed);
      endpoint.searchParams.set('count', String(limit));
      const res = await fetchImpl(endpoint, {
        headers: { Accept: 'application/json', 'X-Subscription-Token': env.BRAVE_API_KEY.trim() },
        signal: combineSignal(signal, 15000),
      });
      if (!res.ok) throw new Error(`Brave HTTP ${res.status}`);
      const data = await res.json();
      const sources = (data?.web?.results || []).filter(r => r?.url && /^https?:\/\//i.test(r.url)).slice(0, limit)
        .map(r => ({ title: String(r.title || r.url), url: String(r.url), snippet: String(r.description || '') }));
      if (sources.length) return { query: trimmed, provider: 'brave', sources, content: '' };
    } catch (error) { errors.push(`brave:${error.message}`); }
  }

  if (env.TAVILY_API_KEY?.trim()) {
    try {
      const res = await fetchImpl('https://api.tavily.com/search', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ api_key: env.TAVILY_API_KEY.trim(), query: trimmed, max_results: limit }),
        signal: combineSignal(signal, 15000),
      });
      if (!res.ok) throw new Error(`Tavily HTTP ${res.status}`);
      const data = await res.json();
      const sources = (data?.results || []).filter(r => r?.url && /^https?:\/\//i.test(r.url)).slice(0, limit)
        .map(r => ({ title: String(r.title || r.url), url: String(r.url), snippet: String(r.content || '') }));
      if (sources.length) return { query: trimmed, provider: 'tavily', sources, content: '' };
    } catch (error) { errors.push(`tavily:${error.message}`); }
  }

  try {
    const endpoint = new URL('https://www.bing.com/search');
    endpoint.searchParams.set('q', trimmed);
    endpoint.searchParams.set('format', 'rss');
    endpoint.searchParams.set('count', String(limit));
    const res = await fetchImpl(endpoint, {
      headers: { 'User-Agent': DEFAULT_UA, Accept: 'application/rss+xml, application/xml, text/xml' },
      signal: combineSignal(signal, 15000),
    });
    if (!res.ok) throw new Error(`Bing RSS HTTP ${res.status}`);
    const { text } = await readBoundedText(res, 2 * 1024 * 1024);
    if (!/<rss\b/i.test(text)) throw new Error('Bing RSS did not return XML');
    const sources = parseBingRss(text, limit);
    if (sources.length) return { query: trimmed, provider: 'bing-rss', sources, content: '' };
    errors.push('bing-rss:empty');
  } catch (error) { errors.push(`bing-rss:${error.message}`); }

  try {
    const res = await fetchImpl('https://lite.duckduckgo.com/lite/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': DEFAULT_UA },
      body: new URLSearchParams({ q: trimmed }).toString(),
      signal: combineSignal(signal, 15000),
    });
    if (!res.ok) throw new Error(`DuckDuckGo Lite HTTP ${res.status}`);
    const { text } = await readBoundedText(res, 2 * 1024 * 1024);
    const sources = parseDuckDuckGoLite(text, limit);
    if (sources.length) return { query: trimmed, provider: 'duckduckgo-lite', sources, content: '' };
    errors.push('duckduckgo-lite:empty-or-blocked');
  } catch (error) { errors.push(`duckduckgo-lite:${error.message}`); }

  throw new Error(`Web search unavailable (${errors.join('; ')})`);
}

export async function fetchWeb({ url, maxChars = 16000 }, config = {}, signal, fetchImpl = fetch, lookup = dns.lookup) {
  const allowProxyFakeIp = Boolean(config?.env?.OUTBOUND_PROXY?.trim());
  let current = await validatePublicUrl(url, { allowProxyFakeIp, lookup });
  let response;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    response = await fetchImpl(current.href, {
      redirect: 'manual',
      headers: { 'User-Agent': DEFAULT_UA, Accept: 'text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.5' },
      signal: combineSignal(signal, 20000),
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      await response.body?.cancel?.().catch(() => {});
      if (!location || hop === MAX_REDIRECTS) throw new Error('Too many or invalid redirects');
      current = await validatePublicUrl(new URL(location, current).href, { allowProxyFakeIp, lookup });
      continue;
    }
    break;
  }
  if (!response.ok) throw new Error(`Fetch returned HTTP ${response.status}`);
  const contentType = response.headers.get('content-type') || '';
  if (!/text\/|json|xml|javascript|html/i.test(contentType) && contentType) {
    await response.body?.cancel?.().catch(() => {});
    throw new Error(`Unsupported content type: ${contentType.split(';')[0]}`);
  }
  const { text, truncated: bytesTruncated } = await readBoundedText(response, MAX_FETCH_BYTES);
  const extracted = extractReadableText(text, contentType);
  const truncated = bytesTruncated || extracted.length > maxChars;
  return {
    url: current.href,
    body: { content: extracted.slice(0, maxChars) },
    truncated,
  };
}

export function createWebTools(config) {
  return {
    search: (args, signal) => searchWeb(args, config, signal),
    fetch: (args, signal) => fetchWeb(args, config, signal),
    close: () => {},
  };
}
