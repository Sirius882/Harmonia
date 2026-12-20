import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import { validateFetchUrl, looksLikeImageBuffer, isProxyFakeIp } from '../vendor/qq-bridge/src/safe-fetch.js';
import { MAX_DOWNLOAD_BYTES } from './media.mjs';

// These requests already validate and pin DNS. A proxy would resolve the host again,
// and Node's environment proxy rejects the upstream IP + original Host combination.
const agents = { 'http:': new http.Agent({ keepAlive: true, proxyEnv: undefined }),
  'https:': new https.Agent({ keepAlive: true, proxyEnv: undefined }) };

function hasActiveProxy() {
  const env = http.globalAgent?.options?.proxyEnv;
  return Boolean(env?.HTTPS_PROXY || env?.HTTP_PROXY || process.env.HTTPS_PROXY || process.env.HTTP_PROXY);
}

export async function downloadImage(url, limit = MAX_DOWNLOAD_BYTES, allowUrl, signal, options = {}) {
  const result = await downloadMedia(url, limit, 0, allowUrl, signal, options);
  if (!looksLikeImageBuffer(result.buffer)) throw new Error('Invalid image response');
  return result;
}

// Reuse upstream DNS/SSRF validation, pin the connection and check every redirect; never give FFmpeg a remote URL.
export async function downloadMedia(url, limit = MAX_DOWNLOAD_BYTES, redirects = 0, allowUrl, signal, options = {}) {
  signal?.throwIfAborted();
  if (allowUrl && !allowUrl(url)) throw new Error('Media origin rejected');
  if (redirects > 4) throw new Error('Too many media redirects');
  const allowProxyFakeIp = options.allowProxyFakeIp ?? hasActiveProxy();
  const safe = await validateFetchUrl(url, { allowProxyFakeIp });
  let lastError;
  // Preserve upstream's IPv4-first failover, without consulting DNS a second time.
  for (const address of safe.addresses.slice(0, 4)) {
    try { return await downloadPinned(safe, address, limit, redirects, allowUrl, signal, options); }
    catch (error) {
      if (!['ETIMEDOUT', 'ECONNREFUSED', 'ECONNRESET', 'ENETUNREACH', 'EHOSTUNREACH', 'EPIPE'].includes(error.code)) throw error;
      lastError = error;
    }
  }
  if (allowProxyFakeIp && safe.addresses.some(isProxyFakeIp) && hasActiveProxy()) {
    return downloadPinned(safe, null, limit, redirects, allowUrl, signal, options);
  }
  throw lastError || new Error('Media download timeout');
}
function downloadPinned(safe, address, limit, redirects, allowUrl, signal, options) {
  return new Promise((resolve, reject) => {
    const mod = safe.url.protocol === 'https:' ? https : http;
    const reqOptions = {
      signal,
      headers: { 'User-Agent': 'Harmonia/1.0' },
      ...(address ? {
        agent: agents[safe.url.protocol],
        lookup: (_host, lookupOpts, callback) => lookupOpts?.all ? callback(null, [{ address, family: isIP(address) }]) : callback(null, address, isIP(address)),
      } : { agent: mod.globalAgent }),
    };
    const request = mod.get(safe.url, reqOptions, response => {
      if ([301,302,303,307,308].includes(response.statusCode)) {
        response.destroy();
        try {
          if (!response.headers.location) throw new Error('Missing media redirect location');
          resolve(downloadMedia(new URL(response.headers.location, safe.url).href, limit, redirects + 1, allowUrl, signal, options));
        } catch (error) { reject(error); }
        return;
      }
      if (response.statusCode < 200 || response.statusCode >= 300 || Number(response.headers['content-length']) > limit) { response.destroy(); reject(new Error('Media response rejected')); return; }
      let size = 0; const chunks = [];
      response.on('data', chunk => { size += chunk.length; if (size > limit) { response.destroy(new Error('Media exceeds download limit')); } else chunks.push(chunk); });
      response.on('end', () => resolve({ buffer: Buffer.concat(chunks) })); response.on('error', reject);
    });
    const timer = setTimeout(() => request.destroy(Object.assign(new Error('Media download timeout'), { code: 'ETIMEDOUT' })), 20000);
    request.on('close', () => clearTimeout(timer)); request.on('error', reject);
  });
}
