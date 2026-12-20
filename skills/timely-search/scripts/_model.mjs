import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadConfig } from '../../../lib/config.mjs';
import { askAgyNews, closeAgyPools, screenTitles } from './_agy.mjs';

export const newsBackend = () => 'agy';

export async function askNews(prompt, config, options) {
  return askAgyNews(prompt, config, options);
}

export async function runSourceModel(input, config, { signal } = {}) {
  if (input.kind === 'harmonia') return askNews(input.prompt, config, { video: true, signal });
  if (input.kind === 'titles') return screenTitles(input, config, undefined, signal);
  throw new Error('Unknown news model task');
}

async function runViaHost(input, url, token) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(input),
    signal: AbortSignal.timeout(1800000),
  });
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    const code = typeof body?.error === 'string' && /^[\w-]{1,80}$/.test(body.error) ? body.error : undefined;
    throw Object.assign(new Error(`Host news model returned HTTP ${response.status}`), code ? { code } : {});
  }
  return response.json();
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  let tempCache;
  try {
    const input = JSON.parse(await readFile(process.argv[2], 'utf8'));
    const hostUrl = process.env.HARMONIA_TIMELY_MODEL_URL;
    const hostToken = process.env.HARMONIA_TIMELY_MODEL_TOKEN;
    if (hostUrl && hostToken) {
      console.log(JSON.stringify(await runViaHost(input, hostUrl, hostToken)));
    } else {
      const config = loadConfig();
      const backend = process.env.HARMONIA_TIMELY_BACKEND;
      await mkdir(config.cache, { recursive: true });
      tempCache = await mkdtemp(path.join(config.cache, 'timely-agy-'));
      const effective = { ...(backend ? { ...config, brain: backend } : config), cache: tempCache };
      console.log(JSON.stringify(await runSourceModel(input, effective)));
    }
  } catch (error) { console.error(error.code || error.name); process.exitCode = 1; }
  finally {
    await closeAgyPools().catch(() => {});
    if (tempCache) await rm(tempCache, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
  }
}
