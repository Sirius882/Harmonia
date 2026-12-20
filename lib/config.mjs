import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { loadLocalIdentities } from './local-identities.mjs';

export const ROOT = fileURLToPath(new URL('../', import.meta.url));
export const CACHE = path.resolve(ROOT, '../.cache/harmonia');
export const ENV_FILE = path.join(ROOT, 'config/.env');
export function loadConfig(file = ENV_FILE) {
  const env = parseEnv(readFileSync(file, 'utf8'));
  const list = key => (env[key] || '').split(',').map(x => x.trim()).filter(Boolean);
  const number = (key, fallback, min, max) => {
    const value = Number(env[key] || fallback);
    if (!Number.isFinite(value) || value < min || value > max) throw new Error(`Invalid ${key}`);
    return value;
  };
  const groupNumbers = key => Object.fromEntries(list(key).map(entry => {
    const [groupId, raw] = entry.split(':');
    const value = Number(raw);
    if (!/^\d{5,12}$/.test(groupId) || !Number.isFinite(value) || value < 0 || value > 1) throw new Error(`Invalid ${key}`);
    return [groupId, value];
  }));
  for (const key of ['OWNER_QQ_ID', 'BOT_QQ_ID']) {
    if (env[key] && !/^\d{5,12}$/.test(env[key])) throw new Error(`Invalid ${key}`);
  }
  if (list('QQ_GROUP_ALLOWLIST').some(x => !/^\d{5,12}$/.test(x))) throw new Error('Invalid QQ_GROUP_ALLOWLIST');
  const brain = (env.BRAIN_TYPE || 'agy').trim().toLowerCase();
  if (brain !== 'agy') throw new Error('BRAIN_TYPE must be agy');
  const agyRuntime = (env.AGY_RUNTIME || 'windows').trim().toLowerCase();
  if (agyRuntime !== 'windows') throw new Error('AGY_RUNTIME must be windows');
  const auxBackend = (env.AUX_BACKEND || 'auto').trim().toLowerCase();
  if (!['auto', 'api', 'agy'].includes(auxBackend)) throw new Error('AUX_BACKEND must be auto, api or agy');
  const guestBrain = (env.GUEST_BRAIN || 'inherit').trim().toLowerCase();
  if (!['inherit', 'api', 'off'].includes(guestBrain)) throw new Error('GUEST_BRAIN must be inherit, api or off');
  const geminiApiKey = (env.GEMINI_API_KEY || env.AUX_LLM_API_KEY || '').trim();
  const geminiApiBase = (env.GEMINI_API_BASE || 'https://generativelanguage.googleapis.com/v1beta').trim().replace(/\/+$/, '');
  const auxModel = (env.AUX_LLM_MODEL || 'gemini-2.5-flash-lite').trim();
  const identities = loadLocalIdentities(ROOT);
  return {
    root: ROOT, cache: CACHE, env, brain, agyRuntime, auxBackend, guestBrain, geminiApiKey, geminiApiBase, auxModel, identities,
    ownerQQ: env.OWNER_QQ_ID || '', botQQ: env.BOT_QQ_ID || '', ownerWechat: env.OWNER_WECHAT_ID || '',
    groups: list('QQ_GROUP_ALLOWLIST'), wechatUsers: list('WECHAT_ALLOW_FROM'),
    port: number('PORT', 8080, 1024, 65535), token: env.ONEBOT_ACCESS_TOKEN || '',
    aliases: list('BOT_ALIASES'), probability: number('GROUP_REPLY_PROBABILITY', 0.05, 0, 1),
    ownerProbability: number('GROUP_OWNER_REPLY_PROBABILITY', 0.2, 0, 1),
    guestProbabilities: groupNumbers('GROUP_GUEST_REPLY_PROBABILITIES'),
    ownerProbabilities: groupNumbers('GROUP_OWNER_REPLY_PROBABILITIES'),
    groupModerationEnabled: env.ENABLE_GROUP_MODERATION !== '0',
    cooldown: number('GROUP_COOLDOWN_MS', 90000, 0, 3600000),
    directCooldown: number('GROUP_DIRECT_COOLDOWN_MS', 8000, 0, 600000),
    timeout: number('BRAIN_TIMEOUT_MS', 180000, 1000, 600000),
    maxTurnMs: number('BRAIN_MAX_TURN_MS', 900000, 1000, 3600000),
    bubbleDelay: number('BUBBLE_DELAY_MS', 900, 0, 10000),
    qqEnabled: env.ENABLE_QQ !== '0', wechatEnabled: env.ENABLE_WECHAT !== '0',
  };
}
