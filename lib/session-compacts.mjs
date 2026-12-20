import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { HISTORY_MAX_AGE_MS } from './history.mjs';
import { identity, readJson, scopeFor, writeJson } from './store.mjs';

export const MAX_COMPACT_CHARS = 150;
const MAX_OTHER_COMPACTS = 20;
const FLUSH_WAIT_MS = 8000;

export const COMPACT_SYSTEM = [
  '你是会话摘要压缩器。根据旧 compact、当前会话近期记录和本轮刚完成的对话，输出更新后的当前会话 compact。',
  '要求：',
  '1. 只记录当前会话最近还在聊什么、刚发生或尚未结束的事。',
  '2. 严格控制在 150 字以内，简明扼要，不要换行。',
  '3. 已经过去、翻篇或不再延续的话题要积极忘掉，不要堆砌陈旧细节。',
  '4. 不要臆测，不要把几张图片或表情包夸张成很多。',
  '5. 只输出 compact 纯文本本身，不要加标题、引号或多余解释。',
].join('\n');

const singleLine = value => String(value ?? '').replace(/\s+/g, ' ').trim();

export function normalizeCompact(text) {
  const cleaned = singleLine(text).replace(/^(?:compact|摘要)[：:]\s*/i, '');
  if (!cleaned) return '';
  const chars = Array.from(cleaned);
  return chars.length <= MAX_COMPACT_CHARS
    ? cleaned
    : `${chars.slice(0, MAX_COMPACT_CHARS - 1).join('')}…`;
}

export function compactLabel(message, config, privateContact) {
  const scope = scopeFor(message, config);
  if (scope === 'owner-private') return '主人私聊';
  if (message.kind === 'group') return `QQ 群 ${message.groupId}`;
  const name = singleLine(privateContact?.name || message.sender?.nickname || '');
  const prefix = message.channel === 'wechat' ? '微信私聊' : 'QQ 私聊';
  return `${prefix} · ${name || message.userId}`;
}

export function buildCompactPrompt({ previousCompact, label, history = [], message, replyText }) {
  const roleLabel = role => ({ OWNER: '主人', GUEST: '访客', assistant: '莉莉', schedule: '计划提醒' })[role] || '群友';
  const recent = history
    .filter(row => row && row.same !== false)
    .slice(-12)
    .map(row => {
      const who = row.role === 'assistant' ? '莉莉' : singleLine(row.sender?.card || row.sender?.nickname || roleLabel(row.role));
      const pics = row.pictureCount ? ` [附图 ${row.pictureCount} 张]` : '';
      return `${who}：${singleLine(row.text).slice(0, 300)}${pics}`;
    });
  const speaker = singleLine(message?.speaker || message?.sender?.card || message?.sender?.nickname || roleLabel(message?.role));
  const currentPics = message?.imageCount ? ` [本条附图 ${message.imageCount} 张]` : '';
  return [
    `当前会话：${label}`,
    `旧 compact：${previousCompact || '无'}`,
    recent.length ? `当前会话近期消息：\n${recent.join('\n')}` : '',
    `本轮新消息：\n${speaker}：${singleLine(message?.text).slice(0, 600)}${currentPics}`,
    `莉莉本轮回复：\n${singleLine(replyText).slice(0, 600)}`,
  ].filter(Boolean).join('\n\n');
}

export function createSessionCompacts(config, { summarize, lifetime, maxAgeMs = HISTORY_MAX_AGE_MS } = {}) {
  const file = path.join(config.root, 'runtime/session-compacts.json');
  const resetsFile = path.join(config.root, 'runtime/context-resets.json');
  let queue = Promise.resolve();

  const enqueue = task => {
    const next = queue.then(task, task);
    queue = next.catch(() => {});
    return next;
  };

  async function flush({ signal, waitMs = FLUSH_WAIT_MS } = {}) {
    await Promise.race([
      queue,
      delay(waitMs, undefined, signal ? { signal } : undefined).catch(() => {}),
    ]);
  }

  async function readValidMap(now = Date.now(), resets) {
    const [compacts, resetMap] = await Promise.all([
      readJson(file, {}),
      resets ? Promise.resolve(resets) : readJson(resetsFile, {}),
    ]);
    return { compacts: compacts && typeof compacts === 'object' ? compacts : {}, resets: resetMap || {}, now };
  }

  return {
    file,
    async listOther(currentScope, { now = Date.now(), resets, signal } = {}) {
      await flush({ signal });
      signal?.throwIfAborted();
      const { compacts, resets: resetMap } = await readValidMap(now, resets);
      const targetReset = resetMap[currentScope] || 0;
      return Object.entries(compacts)
        .filter(([scope, entry]) => {
          if (scope === currentScope || !entry || typeof entry.compact !== 'string') return false;
          if (!Number.isFinite(entry.at) || entry.at > now || now - entry.at >= maxAgeMs) return false;
          return entry.at > Math.max(targetReset, resetMap[scope] || 0);
        })
        .map(([scope, entry]) => ({
          scope,
          label: singleLine(entry.label) || scope,
          at: entry.at,
          compact: normalizeCompact(entry.compact),
        }))
        .filter(entry => entry.compact)
        .sort((a, b) => b.at - a.at)
        .slice(0, MAX_OTHER_COMPACTS);
    },
    async get(scope, { now = Date.now(), resets } = {}) {
      await flush();
      const { compacts, resets: resetMap } = await readValidMap(now, resets);
      const entry = compacts[scope];
      if (!entry || typeof entry.compact !== 'string') return '';
      if (!Number.isFinite(entry.at) || entry.at > now || now - entry.at >= maxAgeMs) return '';
      if (entry.at <= (resetMap[scope] || 0)) return '';
      return normalizeCompact(entry.compact);
    },
    clear(scope) {
      return enqueue(async () => {
        const compacts = await readJson(file, {});
        if (compacts && Object.hasOwn(compacts, scope)) {
          delete compacts[scope];
          await writeJson(file, compacts);
        }
      });
    },
    scheduleUpdate({ scope, label, meta = {}, history = [], message, replyText, explicitCompact, at = Date.now() }) {
      return enqueue(async () => {
        if (lifetime?.aborted) return '';
        const { compacts, resets } = await readValidMap(at);
        const resetAt = resets[scope] || 0;
        if (at <= resetAt) return '';
        const prev = compacts[scope];
        const previousCompact = prev && typeof prev.compact === 'string' && Number.isFinite(prev.at)
          && prev.at > resetAt && at - prev.at < maxAgeMs
          ? normalizeCompact(prev.compact)
          : '';
        let nextText = '';
        if (typeof explicitCompact === 'string' && explicitCompact.trim()) {
          nextText = normalizeCompact(explicitCompact);
        } else if (summarize) {
          const prompt = buildCompactPrompt({
            previousCompact,
            label,
            history,
            message: {
              ...message,
              role: message?.role || identity(message, config),
            },
            replyText,
          });
          const deadline = AbortSignal.timeout(25000);
          const signal = lifetime ? AbortSignal.any([lifetime, deadline]) : deadline;
          try {
            nextText = normalizeCompact(await summarize({ instructions: COMPACT_SYSTEM, prompt, signal }));
          } catch {
            console.error(`[compact] update failed for ${scope}; keeping previous compact`);
            return '';
          }
        }
        if (!nextText) return '';
        const latestResets = await readJson(resetsFile, {});
        if (at <= (latestResets[scope] || 0)) return '';
        const latestCompacts = await readJson(file, {});
        latestCompacts[scope] = {
          compact: nextText,
          at,
          label: singleLine(label) || scope,
          ...meta,
        };
        await writeJson(file, latestCompacts);
        return nextText;
      });
    },
    flush: () => queue,
  };
}
