import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { CACHE } from './config.mjs';
import { closeSync, fsyncSync, mkdirSync, openSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { recentHistory } from './history.mjs';
import { newsContext } from './news-context.mjs';
import { exportLivingMemory, livingMemoryActive } from './livingmemory.mjs';

export async function readJson(file, fallback) {
  try { return JSON.parse(await readFile(file, 'utf8')); }
  catch (e) { if (e.code === 'ENOENT') return structuredClone(fallback); throw e; }
}
export async function writeJson(file, value, { tempDir = path.join(CACHE, 'atomic') } = {}) {
  const payload = JSON.stringify(value, null, 2) + '\n';
  await mkdir(path.dirname(file), { recursive: true });
  await mkdir(tempDir, { recursive: true });
  const temporary = path.join(tempDir, `${randomUUID()}.tmp`);
  try {
    const handle = await open(temporary, 'w', 0o600);
    try {
      await handle.writeFile(payload, 'utf8');
      await handle.sync();
    } finally { await handle.close(); }
    await rename(temporary, file);
  } finally { await rm(temporary, { force: true }); }
}
export function writeJsonSync(file, value) {
  const payload = JSON.stringify(value, null, 2) + '\n';
  mkdirSync(path.dirname(file), { recursive: true });
  mkdirSync(path.join(CACHE, 'atomic'), { recursive: true });
  const temporary = path.join(CACHE, 'atomic', `${randomUUID()}.tmp`);
  try {
    const fd = openSync(temporary, 'w', 0o600);
    try {
      writeFileSync(fd, payload, 'utf8');
      fsyncSync(fd);
    } finally { closeSync(fd); }
    renameSync(temporary, file);
  } finally { rmSync(temporary, { force: true }); }
}

export function stripTrailingPeriod(text) {
  return typeof text === 'string' && text.endsWith('。') ? text.slice(0, -1) : text;
}
export function formatLilyResponse(response) {
  if (!response || response.verbatim || response.textOnly || !Array.isArray(response.bubbles)) return response;
  return {
    ...response,
    bubbles: response.bubbles.map(stripTrailingPeriod).filter(text => typeof text === 'string' && text.length > 0),
  };
}

export function identity(message, config) {
  const owner = message.channel === 'qq' ? config.ownerQQ : config.ownerWechat;
  return owner && String(message.userId) === owner ? 'OWNER' : 'GUEST';
}
export function ownerAccess(message, config) {
  return identity(message, config) === 'OWNER' && (message.kind === 'private'
    || message.channel === 'qq' && message.kind === 'group' && (message.mentioned === true || hasWorkPrefix(message)));
}
export function hasWorkPrefix(message) {
  return typeof message.commandText === 'string' && /^_(?!_)/.test(message.commandText.trimStart());
}
export function modeFor(message, config) {
  return identity(message, config) === 'OWNER' && hasWorkPrefix(message) ? 'work' : 'chat';
}
export function allowed(message, config) {
  if (!['qq', 'wechat'].includes(message.channel) || !['private', 'group'].includes(message.kind)) return false;
  if (message.channel === 'wechat' && message.kind !== 'private') return false;
  if (message.kind === 'group') return config.groups.includes(String(message.groupId));
  if (message.channel === 'qq') return true;
  if (identity(message, config) === 'OWNER') return true;
  return config.wechatUsers.includes(String(message.userId));
}
export function scopeFor(message, config) {
  if (message.kind === 'group') return `qq-group-${message.groupId}`;
  if (identity(message, config) === 'OWNER') return 'owner-private';
  return `${message.channel}-private-${Buffer.from(String(message.userId)).toString('hex')}`;
}
export const EMPTY_MEMORY = { version: 2, facts: [], todos: [] };
export const memoryFile = config => path.join(config.root, 'memory/memories.json');
export function memorySource(message) {
  return Object.fromEntries(['channel', 'kind', 'groupId', 'userId', 'id', 'at'].filter(key => message[key] !== undefined)
    .map(key => [key === 'id' ? 'messageId' : key, message[key]]));
}

export async function contextFor(message, config, mode = modeFor(message, config), { recall, nativeHistory } = {}) {
  const scope = scopeFor(message, config);
  // Native work has its own conversation and never reads the roleplay context.
  if (mode === 'work') return { scope, history: [], memory: structuredClone(EMPTY_MEMORY) };
  const localHistory = recentHistory(await readJson(path.join(config.root, 'runtime/sessions', `${scope}.json`), []));
  const history = nativeHistory ? nativeHistory.merge(localHistory) : localHistory;
  const livingMemory = Boolean(recall) || livingMemoryActive(config.root);
  const memory = recall ? await recall(history) : livingMemory ? JSON.parse(exportLivingMemory(config.root))
    : await readJson(memoryFile(config), EMPTY_MEMORY);
  let news = scope === 'owner-private' ? await newsContext(config, history.filter(row => row.same !== false)) : undefined;
  if (news && config.brain === 'agy') {
    const resetAt = nativeHistory?.resetAt ?? (await readJson(path.join(config.root, 'runtime/context-resets.json'), {}))[scope] ?? 0;
    news = { ...news, reports: news.reports.filter(report => Date.parse(report.sentAt) > resetAt) };
  }
  return { scope, history, localHistory, memory, ...(nativeHistory ? { nativeUnavailable: nativeHistory.unavailable } : {}),
    ...(livingMemory ? { livingMemory } : {}), ...(news ? { news } : {}) };
}
