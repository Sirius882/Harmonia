import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { loadConfig } from '../lib/config.mjs';
import { normalizeHostPath } from '../lib/local-files.mjs';
import { createStickerManager, MAX_STICKER_BYTES } from '../lib/stickers.mjs';

const args = process.argv.slice(2);
const command = args.shift();

function parseFlags(tokens) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token === '--whitelist') { flags.whitelist = true; continue; }
    if (token === '--no-whitelist' || token === '--off') { flags.whitelist = false; continue; }
    if (token === '--no-auto') { flags.autoClassify = false; continue; }
    if (token.startsWith('--') && i + 1 < tokens.length) {
      flags[token.slice(2)] = tokens[++i];
      continue;
    }
    positional.push(token);
  }
  return { positional, flags };
}

function parseTags(raw) {
  if (raw === undefined) return undefined;
  return [...new Set(String(raw).split(/[,，、·]+/).map(tag => tag.trim()).filter(Boolean))];
}

function usage() {
  console.error([
    'Usage:',
    '  node scripts/sticker-tool.mjs list',
    '  node scripts/sticker-tool.mjs add <file...> [--whitelist] [--caption "..."] [--tags "a,b"] [--no-auto] [--source "..."]',
    '  node scripts/sticker-tool.mjs whitelist <id...> [--off]',
    '  node scripts/sticker-tool.mjs update <id> --caption "..." [--tags "a,b"] [--whitelist|--no-whitelist]',
    '  node scripts/sticker-tool.mjs block <id...>',
  ].join('\n'));
  process.exit(2);
}

if (!command || !['list', 'add', 'whitelist', 'update', 'block'].includes(command)) usage();

const config = loadConfig();
const tokenFile = path.join(config.root, 'runtime/plugin-admin.token');
const adminToken = await readFile(tokenFile, 'utf8').then(text => text.trim(), () => '');

async function callApi(payload) {
  if (!adminToken) throw Object.assign(new Error('Missing admin token'), { code: 'NO_ADMIN_API' });
  let response;
  try {
    response = await fetch(`http://127.0.0.1:${config.port}/plugins/api/stickers`, {
      method: payload ? 'POST' : 'GET',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        ...(payload ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(payload ? { body: JSON.stringify(payload) } : {}),
      signal: AbortSignal.timeout(45000),
    });
  } catch (error) {
    throw Object.assign(error, { code: 'NO_ADMIN_API' });
  }
  const result = await response.json().catch(() => null);
  if (!response.ok) throw new Error(result?.error || `HTTP ${response.status}`);
  return result;
}

async function runWithFallback(remoteFn, localFn) {
  try {
    return await remoteFn();
  } catch (error) {
    if (error?.code !== 'NO_ADMIN_API' && error?.cause?.code !== 'ECONNREFUSED' && !/fetch failed|ECONNREFUSED/i.test(error?.message || '')) {
      throw error;
    }
    const manager = await createStickerManager(config);
    try {
      return await localFn(manager);
    } finally {
      manager.close();
    }
  }
}

const { positional, flags } = parseFlags(args);

if (command === 'list') {
  const result = await runWithFallback(
    () => callApi(),
    manager => manager.list(),
  );
  console.log(JSON.stringify(result, null, 2));
} else if (command === 'add') {
  if (!positional.length) usage();
  const tags = parseTags(flags.tags);
  const results = [];
  for (const rawFile of positional) {
    const resolved = normalizeHostPath(rawFile, config) || path.resolve(rawFile);
    const info = await stat(resolved).catch(() => null);
    if (!info?.isFile() || !info.size || info.size > MAX_STICKER_BYTES) {
      throw new Error(`Invalid or oversized sticker file: ${rawFile}`);
    }
    const bytes = await readFile(resolved);
    const payload = {
      action: 'add',
      dataBase64: bytes.toString('base64'),
      ...(flags.caption !== undefined ? { caption: flags.caption } : {}),
      ...(tags !== undefined ? { tags } : {}),
      whitelist: flags.whitelist === true,
      autoClassify: flags.autoClassify !== false,
      source: flags.source || 'work',
    };
    const res = await runWithFallback(
      () => callApi(payload),
      manager => manager.add(bytes, {
        caption: payload.caption,
        tags: payload.tags,
        whitelist: payload.whitelist,
        autoClassify: payload.autoClassify,
        source: payload.source,
      }),
    );
    results.push({ file: resolved, ...res });
  }
  console.log(JSON.stringify({ ok: true, results }, null, 2));
} else if (command === 'whitelist') {
  if (!positional.length) usage();
  const enabled = flags.whitelist !== false;
  const results = [];
  for (const rawId of positional) {
    const id = Number(rawId);
    if (!Number.isSafeInteger(id) || id <= 0) throw new Error(`Invalid sticker id: ${rawId}`);
    const res = await runWithFallback(
      () => callApi({ action: 'whitelist', id, whitelist: enabled }),
      manager => ({ ok: true, row: manager.whitelist(id, enabled) }),
    );
    results.push(res);
  }
  console.log(JSON.stringify({ ok: true, results }, null, 2));
} else if (command === 'update') {
  const id = Number(positional[0]);
  if (!Number.isSafeInteger(id) || id <= 0 || flags.caption === undefined) usage();
  const tags = parseTags(flags.tags);
  const payload = {
    action: 'update',
    id,
    caption: flags.caption,
    ...(tags !== undefined ? { tags } : {}),
    ...(flags.whitelist !== undefined ? { whitelist: flags.whitelist } : {}),
  };
  const res = await runWithFallback(
    () => callApi(payload),
    manager => ({ ok: true, row: manager.update(id, payload) }),
  );
  console.log(JSON.stringify(res, null, 2));
} else if (command === 'block') {
  if (!positional.length) usage();
  const results = [];
  for (const rawId of positional) {
    const id = Number(rawId);
    if (!Number.isSafeInteger(id) || id <= 0) throw new Error(`Invalid sticker id: ${rawId}`);
    const res = await runWithFallback(
      () => callApi({ action: 'block', id }),
      async manager => ({ ok: await manager.block(id) }),
    );
    results.push({ id, ...res });
  }
  console.log(JSON.stringify({ ok: true, results }, null, 2));
}
