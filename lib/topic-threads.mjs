import path from 'node:path';
import { createHash } from 'node:crypto';
import { rm, readdir } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { HISTORY_MAX_AGE_MS, messageTime } from './history.mjs';
import { identity, readJson, scopeFor, stripTrailingPeriod, writeJson } from './store.mjs';
import {
  assembleGroupContext,
  assemblePrivateContext,
  blendVectors,
  cleanTopicText,
  fallbackTopicFeatures,
  scoreThread,
} from './context-assembler.mjs';
import { DEFAULT_GROUP_TOPIC_SETTINGS } from './group-topic-settings.mjs';

const MAX_STORED_MESSAGES = 160;
const MIN_PRIVATE_THREADS = 24;
const FLUSH_WAIT_MS = 4000;

export const TOPIC_SUMMARY_SYSTEM = [
  '你是对话话题线程摘要器。根据该话题线程内的对话，生成简短标题和一句话摘要。',
  '要求：',
  '1. 只输出 JSON 对象：{"title":"不超过16字的话题短标题","summary":"不超过70字的进展摘要"}。',
  '2. 只陈述对话里明确出现的事物、人名或话题内容，不要编造。',
  '3. 不要包含多余解释或 Markdown 代码块之外的文字。',
].join('\n');

const singleLine = value => String(value ?? '').replace(/\s+/g, ' ').trim();

function topicModeForScope(scope) {
  if (typeof scope !== 'string') return null;
  if (scope.startsWith('qq-group-')) return 'group';
  if (scope === 'owner-private' || scope.startsWith('qq-private-') || scope.startsWith('wechat-private-')) return 'private';
  return null;
}

function privateScopeLabel(scope) {
  if (scope === 'owner-private') return '主人私聊';
  const decodeHex = prefix => {
    try { return Buffer.from(scope.slice(prefix.length), 'hex').toString('utf8'); } catch { return ''; }
  };
  if (scope.startsWith('qq-private-')) {
    const id = decodeHex('qq-private-');
    return id ? `QQ 私聊 ${id}` : scope;
  }
  if (scope.startsWith('wechat-private-')) {
    const id = decodeHex('wechat-private-');
    return id ? `微信私聊 ${id}` : scope;
  }
  return scope;
}

function makeFallbackTitle(text, tokens = [], mode = 'group') {
  const cleaned = cleanTopicText(text);
  if (cleaned) {
    const chars = Array.from(cleaned);
    return chars.length <= 18 ? cleaned : `${chars.slice(0, 17).join('')}…`;
  }
  if (tokens.length) return tokens.slice(0, 3).join(' · ');
  return mode === 'private' ? '私聊新话题' : '群聊新话题';
}

function syntheticRowId(row, at) {
  const digest = createHash('sha1')
    .update(`${row.channel || ''}\0${row.role || ''}\0${row.userId || ''}\0${at}\0${String(row.text || '')}`)
    .digest('hex')
    .slice(0, 12);
  return `local-${at}-${digest}`;
}

function emptyState(resetAt = 0) {
  return { version: 1, resetAt, messages: [], threads: [], nextThreadNumber: 1 };
}

function mergeKeywords(existing = [], next = [], limit = 48) {
  const counts = new Map();
  for (const token of existing) counts.set(token, (counts.get(token) || 0) + 1);
  for (const token of next) counts.set(token, (counts.get(token) || 0) + 2);
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([token]) => token);
}

function pruneState(state, resetAt, maxThreads, now) {
  const floor = Math.max(resetAt || 0, now - HISTORY_MAX_AGE_MS);
  state.resetAt = Math.max(state.resetAt || 0, resetAt || 0);
  state.messages = (state.messages || [])
    .filter(row => row && Number.isFinite(row.at) && row.at > floor && row.at <= now + 60000)
    .sort((a, b) => a.at - b.at)
    .slice(-MAX_STORED_MESSAGES);
  const validIds = new Set(state.messages.map(row => String(row.id)));
  state.threads = (state.threads || [])
    .map(thread => ({
      ...thread,
      messageIds: (thread.messageIds || []).filter(id => validIds.has(String(id))),
    }))
    .filter(thread => thread.messageIds.length > 0 && thread.lastActiveAt > floor)
    .sort((a, b) => Number(b.status === 'active') - Number(a.status === 'active') || b.lastActiveAt - a.lastActiveAt)
    .slice(0, maxThreads);
  const keptThreads = new Set(state.threads.map(thread => thread.id));
  for (const row of state.messages) {
    if (row.threadId && !keptThreads.has(row.threadId)) delete row.threadId;
  }
}

export function createTopicManager(config, { settings, livingMemory, summarize, sessionCompacts, lifetime, now = Date.now } = {}) {
  const dir = path.join(config.root, 'runtime/topic-threads');
  const resetsFile = path.join(config.root, 'runtime/context-resets.json');
  const featureCache = new Map();
  let queue = Promise.resolve();

  const currentSettings = () => settings?.get ? settings.get() : { ...DEFAULT_GROUP_TOPIC_SETTINGS };
  const scopeFile = scope => path.join(dir, `${scope}.json`);

  const enqueue = task => {
    const next = queue.then(task, task);
    queue = next.catch(() => {});
    return next;
  };

  async function extractFeatures(texts) {
    const cleaned = texts.map(text => cleanTopicText(text));
    const missing = [];
    const results = new Array(cleaned.length);
    for (let i = 0; i < cleaned.length; i++) {
      if (!cleaned[i]) { results[i] = { embedding: [], tokens: [] }; continue; }
      const cached = featureCache.get(cleaned[i]);
      if (cached) results[i] = cached;
      else missing.push({ index: i, text: cleaned[i] });
    }
    if (missing.length) {
      let computed;
      if (livingMemory?.topicFeatures) {
        try {
          const response = await livingMemory.topicFeatures(missing.map(item => item.text));
          if (Array.isArray(response?.items) && response.items.length === missing.length) computed = response.items;
        } catch { /* Fall back to deterministic JS tokenization/shingles when LivingMemory is unavailable. */ }
      }
      computed ||= fallbackTopicFeatures(missing.map(item => item.text));
      for (let i = 0; i < missing.length; i++) {
        const feature = computed[i] || { embedding: [], tokens: [] };
        featureCache.set(missing[i].text, feature);
        if (featureCache.size > 600) featureCache.delete(featureCache.keys().next().value);
        results[missing[i].index] = feature;
      }
    }
    return results;
  }

  function updateThreadFields(state, target, entry, feature, mode) {
    const latestAfter = state.threads.reduce((max, thread) => Math.max(max, thread.lastActiveAt || 0), 0);
    target.createdAt = Math.min(target.createdAt ?? entry.at, entry.at);
    target.lastActiveAt = Math.max(target.lastActiveAt || 0, entry.at);
    if (target.lastActiveAt >= latestAfter) {
      for (const thread of state.threads) {
        if (thread.id !== target.id && thread.status === 'active') thread.status = 'paused';
      }
      target.status = 'active';
    } else if (!target.status) {
      target.status = 'paused';
    }
    target.keywords = mergeKeywords(target.keywords, feature.tokens, 48);
    target.recentTokens = [...new Set([...(feature.tokens || []), ...(target.recentTokens || [])])].slice(0, 48);
    if (entry.userId && !target.participants.includes(String(entry.userId))) {
      target.participants.push(String(entry.userId));
    }
    if (!target.messageIds.includes(String(entry.id))) target.messageIds.push(String(entry.id));
    if (feature.embedding?.length) target.embedding = blendVectors(target.embedding, feature.embedding, 0.25);
    if (!target.title || target.title === '群聊新话题' || target.title === '私聊新话题') {
      target.title = makeFallbackTitle(entry.text, target.keywords, mode);
    }
    if (!target.summary || target.summary === '群聊新话题' || target.summary === '私聊新话题') target.summary = target.title;
    return target;
  }

  function createThread(state, entry, feature, mode) {
    const id = `T${state.nextThreadNumber++}`;
    const title = makeFallbackTitle(entry.text, feature.tokens, mode);
    const thread = {
      id,
      title,
      summary: title,
      status: 'active',
      keywords: (feature.tokens || []).slice(0, 16),
      recentTokens: (feature.tokens || []).slice(0, 16),
      participants: entry.userId ? [String(entry.userId)] : [],
      messageIds: [],
      embedding: feature.embedding || [],
      createdAt: entry.at,
      lastActiveAt: entry.at,
      lastSummarizedCount: 0,
    };
    state.threads.push(thread);
    return thread;
  }

  function assignThread(state, entry, feature, cfg, { preferredThreadId } = {}) {
    const active = state.threads.filter(thread => thread.status === 'active').sort((a, b) => b.lastActiveAt - a.lastActiveAt);
    const byId = new Map(state.threads.map(thread => [thread.id, thread]));
    let target = preferredThreadId && byId.get(preferredThreadId);

    if (!target && entry.replyToId) {
      const parent = state.messages.find(row => String(row.id) === String(entry.replyToId));
      if (parent?.threadId && byId.has(parent.threadId)) target = byId.get(parent.threadId);
    }

    if (!target && state.threads.length) {
      const scored = state.threads
        .map(thread => ({ thread, ...scoreThread(feature, entry, thread, entry.at, { botQQ: config.botQQ }) }))
        .sort((a, b) => b.score - a.score || b.thread.lastActiveAt - a.thread.lastActiveAt);
      const best = scored[0];
      const cleaned = cleanTopicText(entry.text);
      const lowContent = (feature.tokens?.length || 0) <= 1 && cleaned.length <= 6;
      if (best && (best.lexScore >= 0.30 || best.score >= 0.46)) {
        target = best.thread;
      } else if (lowContent && active[0] && entry.at - active[0].lastActiveAt <= Math.max(cfg.recencyMinutes || 3, 3) * 60000) {
        target = active[0];
      }
    }

    target ||= createThread(state, entry, feature, 'group');
    return updateThreadFields(state, target, entry, feature, 'group');
  }

  function assignPrivateThread(state, entry, feature, cfg, { preferredThreadId } = {}) {
    const byId = new Map(state.threads.map(thread => [thread.id, thread]));
    let target = preferredThreadId && byId.get(preferredThreadId);
    if (!target) {
      const gapMs = Math.max(5, cfg.privateGapMinutes ?? 60) * 60000;
      const candidates = [...state.threads]
        .filter(thread => entry.at >= (thread.createdAt ?? thread.lastActiveAt) - gapMs
          && entry.at <= thread.lastActiveAt + gapMs)
        .sort((a, b) => Math.abs(entry.at - a.lastActiveAt) - Math.abs(entry.at - b.lastActiveAt));
      target = candidates[0];
    }
    target ||= createThread(state, entry, feature, 'private');
    return updateThreadFields(state, target, entry, feature, 'private');
  }

  async function ingestRows(scope, rawRows, { preferredThreadId, keepTurnTogether = false } = {}) {
    const cfg = currentSettings();
    const mode = topicModeForScope(scope);
    if (!cfg.enabled || !mode || !rawRows.length) return [];
    const ts = now();
    const resets = await readJson(resetsFile, {});
    const resetAt = resets[scope] || 0;
    const state = await readJson(scopeFile(scope), emptyState(resetAt));
    if ((state.resetAt || 0) < resetAt) Object.assign(state, emptyState(resetAt));

    const existingById = new Map(state.messages.map(row => [String(row.id), row]));
    const reconciledIds = new Set();
    let mutated = false;
    const candidates = rawRows
      .filter(Boolean)
      .map(row => {
        const at = Number.isFinite(messageTime(row.at)) ? messageTime(row.at) : ts;
        const syntheticId = Boolean(row.syntheticId || row.id === undefined);
        const id = row.id !== undefined ? String(row.id) : syntheticRowId(row, at);
        return {
          id,
          at,
          role: row.role || identity(row, config),
          userId: row.userId ? String(row.userId) : '',
          ...(row.sender ? { sender: row.sender } : {}),
          text: String(row.text || '').slice(0, 12000),
          ...(row.replyToId ? { replyToId: String(row.replyToId) } : {}),
          ...(Array.isArray(row.atIds) && row.atIds.length ? { atIds: row.atIds.map(String) } : {}),
          ...(row.pictureCount ? { pictureCount: row.pictureCount } : {}),
          ...(syntheticId ? { syntheticId: true } : {}),
        };
      })
      .filter(row => {
        const existing = existingById.get(row.id);
        if (existing) {
          if (!existing.pictureCount && row.pictureCount) { existing.pictureCount = row.pictureCount; mutated = true; }
          return false;
        }
        return row.at > resetAt && ts - row.at < HISTORY_MAX_AGE_MS && row.at <= ts + 60000;
      })
      .sort((a, b) => a.at - b.at);

    const fresh = [];
    for (const row of candidates) {
      const match = state.messages.find(existing =>
        existing.role === row.role
        && (existing.syntheticId || row.syntheticId || existing.role === 'assistant')
        && !reconciledIds.has(String(existing.id))
        && Math.abs(existing.at - row.at) <= 30000
        && stripTrailingPeriod(existing.text) === stripTrailingPeriod(row.text));
      if (match) {
        if (!row.syntheticId && (match.syntheticId || row.role === 'assistant')) {
          const oldId = String(match.id);
          const newId = String(row.id);
          match.id = newId;
          delete match.syntheticId;
          reconciledIds.add(newId);
          for (const thread of state.threads) {
            const idx = thread.messageIds.indexOf(oldId);
            if (idx >= 0) thread.messageIds[idx] = newId;
          }
          mutated = true;
        }
        continue;
      }
      fresh.push(row);
    }

    if (!fresh.length) {
      if (mutated) await writeJson(scopeFile(scope), state);
      return [];
    }
    const features = await extractFeatures(fresh.map(row => row.text));
    const assigned = [];
    let turnThreadId = preferredThreadId;
    for (let i = 0; i < fresh.length; i++) {
      const entry = fresh[i];
      const feature = features[i];
      entry.tokens = feature.tokens;
      state.messages.push(entry);
      const thread = mode === 'private'
        ? assignPrivateThread(state, entry, feature, cfg, { preferredThreadId: turnThreadId })
        : assignThread(state, entry, feature, cfg, { preferredThreadId: turnThreadId });
      if (keepTurnTogether || preferredThreadId === null || (turnThreadId === undefined && entry.role === 'assistant')) {
        // Keep all bubbles emitted by the same bot reply turn bound to a single thread.
        turnThreadId = thread.id;
      }
      entry.threadId = thread.id;
      assigned.push(thread.id);
    }
    pruneState(state, resetAt, mode === 'private' ? Math.max(cfg.maxThreads || 6, MIN_PRIVATE_THREADS) : cfg.maxThreads, ts);
    await writeJson(scopeFile(scope), state);
    scheduleThreadSummaries(scope, state, resetAt);
    return assigned;
  }

  function scheduleThreadSummaries(scope, state, resetAt) {
    if (!summarize || lifetime?.aborted) return;
    const candidates = state.threads.filter(thread =>
      thread.messageIds.length >= 2 && thread.messageIds.length - (thread.lastSummarizedCount || 0) >= 4);
    if (!candidates.length) return;
    const msgMap = new Map(state.messages.map(row => [String(row.id), row]));
    for (const thread of candidates.slice(0, 2)) {
      const lines = thread.messageIds.slice(-12).map(id => msgMap.get(String(id))).filter(Boolean)
        .map(row => `${row.role === 'assistant' ? '莉莉' : singleLine(row.sender?.card || row.sender?.nickname || row.userId)}：${cleanTopicText(row.text).slice(0, 160)}`);
      if (!lines.length) continue;
      const expectedCount = thread.messageIds.length;
      const prompt = `当前标题：${thread.title}\n当前摘要：${thread.summary}\n线程消息：\n${lines.join('\n')}`;
      void enqueue(async () => {
        if (lifetime?.aborted) return;
        const resets = await readJson(resetsFile, {});
        if ((resets[scope] || 0) > resetAt) return;
        let parsed;
        try {
          const deadline = AbortSignal.timeout(15000);
          const signal = lifetime ? AbortSignal.any([lifetime, deadline]) : deadline;
          const raw = await summarize({ instructions: TOPIC_SUMMARY_SYSTEM, prompt, signal });
          const clean = String(raw || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
          parsed = JSON.parse(clean);
        } catch { return; }
        const title = singleLine(parsed?.title).slice(0, 20);
        const summary = singleLine(parsed?.summary).slice(0, 80);
        if (!title && !summary) return;
        const latestResets = await readJson(resetsFile, {});
        if ((latestResets[scope] || 0) > resetAt) return;
        const latest = await readJson(scopeFile(scope), null);
        const target = latest?.threads?.find(item => item.id === thread.id);
        if (!target) return;
        if (title) target.title = title;
        if (summary) target.summary = summary;
        target.lastSummarizedCount = expectedCount;
        await writeJson(scopeFile(scope), latest);
      });
    }
  }

  function compactSummaryText(state) {
    const active = [...(state.threads || [])]
      .sort((a, b) => Number(b.status === 'active') - Number(a.status === 'active') || b.lastActiveAt - a.lastActiveAt)
      .slice(0, 2);
    if (!active.length) return '';
    return active.map(thread => `[${thread.title}] ${thread.summary || thread.title}`).join('；').slice(0, 150);
  }

  return {
    observe(message, options = {}) {
      if (!message || message.kind !== 'group') return Promise.resolve([]);
      const scope = scopeFor(message, config);
      return enqueue(() => ingestRows(scope, [message], options));
    },

    prepareTurn(message, nativeRows = [], { autonomous = false } = {}) {
      if (!message || !['group', 'private'].includes(message.kind)) return Promise.resolve(null);
      const cfg = currentSettings();
      if (!cfg.enabled) return Promise.resolve(null);
      const scope = scopeFor(message, config);
      const mode = topicModeForScope(scope);
      if (!mode) return Promise.resolve(null);
      return enqueue(async () => {
        if (nativeRows.length) await ingestRows(scope, nativeRows);
        const resets = await readJson(resetsFile, {});
        const resetAt = resets[scope] || 0;
        const ts = Number.isFinite(messageTime(message.at)) ? messageTime(message.at) : now();
        const state = await readJson(scopeFile(scope), emptyState(resetAt));
        if ((state.resetAt || 0) < resetAt) Object.assign(state, emptyState(resetAt));
        pruneState(state, resetAt, mode === 'private' ? Math.max(cfg.maxThreads || 6, MIN_PRIVATE_THREADS) : cfg.maxThreads, ts);
        const [triggerFeature] = autonomous ? [{ embedding: [], tokens: [] }] : await extractFeatures([message.text || '']);
        return mode === 'private'
          ? assemblePrivateContext(state, message, triggerFeature, cfg, { autonomous, now: ts })
          : assembleGroupContext(state, message, triggerFeature, cfg, { autonomous, now: ts, botQQ: config.botQQ });
      });
    },

    recordReply(message, bubbles = [], { focusThreadId, replyIds = [], at = now(), compactLabel } = {}) {
      if (!message || !['group', 'private'].includes(message.kind) || !bubbles.length) return Promise.resolve([]);
      const scope = scopeFor(message, config);
      const mode = topicModeForScope(scope);
      if (!mode) return Promise.resolve([]);
      return enqueue(async () => {
        const cfg = currentSettings();
        if (!cfg.enabled) return [];
        const rows = [];
        if (message.role !== 'schedule' && !String(message.id || '').startsWith('schedule-')) {
          rows.push(message);
        }
        bubbles.forEach((text, index) => {
          const explicitId = replyIds[index];
          rows.push({
            id: explicitId || `${message.id || 'reply'}-part-${index}-${at}`,
            ...(!explicitId ? { syntheticId: true } : {}),
            at: at + index,
            role: 'assistant',
            userId: config.botQQ || 'assistant',
            sender: { nickname: '莉莉' },
            text,
            ...(message.id && !String(message.id).startsWith('schedule-') ? { replyToId: String(message.id) } : {}),
          });
        });
        const assigned = await ingestRows(scope, rows, {
          preferredThreadId: mode === 'group' ? focusThreadId : undefined,
          keepTurnTogether: true,
        });
        if (sessionCompacts && compactLabel && mode === 'group') {
          const state = await readJson(scopeFile(scope), null);
          const text = state ? compactSummaryText(state) : '';
          if (text) {
            await sessionCompacts.scheduleUpdate({
              scope,
              label: compactLabel,
              meta: { channel: message.channel, kind: 'group', groupId: message.groupId },
              explicitCompact: text,
              at,
            });
          }
        }
        return assigned;
      });
    },

    clear(scope) {
      return enqueue(async () => {
        await rm(scopeFile(scope), { force: true }).catch(() => {});
      });
    },

    async inspect() {
      await Promise.race([queue, delay(FLUSH_WAIT_MS).catch(() => {})]);
      const files = await readdir(dir).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
      const resets = await readJson(resetsFile, {});
      const ts = now();
      const groups = [];
      const privates = [];
      for (const name of files.sort()) {
        if (!name.endsWith('.json')) continue;
        const scope = name.slice(0, -5);
        const mode = topicModeForScope(scope);
        if (!mode) continue;
        const state = await readJson(path.join(dir, name), null);
        if (!state || (state.resetAt || 0) < (resets[scope] || 0)) continue;
        const threads = (state.threads || [])
          .filter(thread => ts - thread.lastActiveAt < HISTORY_MAX_AGE_MS && thread.lastActiveAt > (resets[scope] || 0))
          .sort((a, b) => Number(b.status === 'active') - Number(a.status === 'active') || b.lastActiveAt - a.lastActiveAt)
          .map(thread => ({
            id: thread.id,
            title: thread.title,
            summary: thread.summary,
            status: thread.status,
            keywords: (thread.keywords || []).slice(0, 8),
            messageCount: (thread.messageIds || []).length,
            lastActiveAt: thread.lastActiveAt,
          }));
        if (mode === 'group') {
          const groupId = scope.slice('qq-group-'.length);
          groups.push({ groupId, scope, messageCount: (state.messages || []).length, threads });
        } else {
          privates.push({ scope, label: privateScopeLabel(scope), messageCount: (state.messages || []).length, threads });
        }
      }
      return { settings: currentSettings(), groups, privates };
    },

    flush: () => queue,
    async close() { await queue; },
  };
}
