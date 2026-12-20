import { HISTORY_MAX_AGE_MS } from './history.mjs';

const FALLBACK_STOPWORDS = new Set([
  '的', '了', '呢', '吗', '啊', '吧', '呀', '哇', '哦', '嗯', '哈', '嘛',
  '我', '你', '他', '她', '它', '我们', '你们', '他们', '这', '那', '在', '是',
  '有', '和', '与', '就', '也', '都', '还', '很', '太', '真', '好', '去', '来',
  '说', '看', '想', '给', '把', '被', '让', '对', '于', '里', '上', '下', '中',
  '不', '没', '没有', '什么', '怎么', '为什么', '可以', '这个', '那个', '一个',
  '一些', '有点', '一下', '刚才', '刚刚', '现在', '今天', '昨天', '明天', '大家',
  '看看', '是不是', '感觉', '觉得', '好像', '其实', '就是', '然后', '或者', '因为',
]);

const VISUAL_CUE = /(?:图|照片|截图|表情|看看|长啥样|长什么样|好看|画得|拍的|哪张|这张|那张)/i;
const SHORT_VECTOR_DIM = 128;

export function cleanTopicText(text) {
  return String(text ?? '')
    .replace(/\[(?:附件说明|附件状态|合并转发|图片消息|语音消息|音频或视频消息|其他非文本消息)[^\]]*\]/g, ' ')
    .replace(/(?:引用消息（资料）|转发记录 \d+（资料）)/g, ' ')
    .replace(/^(?:发言人|文本)：/gm, ' ')
    .replace(/(?:引用附图从第 \d+ 张开始|本轮附图)[^\n]*/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function hashToken(token) {
  let hash = 2166136261;
  for (let i = 0; i < token.length; i++) {
    hash ^= token.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

export function normalizeVector(vec) {
  if (!Array.isArray(vec) || !vec.length) return [];
  let sum = 0;
  for (const x of vec) sum += x * x;
  const norm = Math.sqrt(sum);
  if (!(norm > 0)) return [];
  return vec.map(x => x / norm);
}

export function cosineSimilarity(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || !a.length || a.length !== b.length) return 0;
  let dot = 0, normA = 0, normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  const denom = Math.sqrt(normA * normB);
  return denom > 0 ? dot / denom : 0;
}

export function blendVectors(base, next, alpha = 0.25) {
  if (!Array.isArray(next) || !next.length) return Array.isArray(base) ? base : [];
  if (!Array.isArray(base) || base.length !== next.length) return normalizeVector(next);
  const merged = new Array(base.length);
  for (let i = 0; i < base.length; i++) merged[i] = (1 - alpha) * base[i] + alpha * next[i];
  return normalizeVector(merged);
}

export function fallbackTopicFeatures(texts) {
  return texts.map(raw => {
    const cleaned = cleanTopicText(raw);
    if (!cleaned) return { embedding: [], tokens: [] };
    const tokens = [];
    const seen = new Set();
    const push = token => {
      if (!token || FALLBACK_STOPWORDS.has(token) || seen.has(token)) return;
      seen.add(token);
      tokens.push(token);
    };
    for (const match of cleaned.matchAll(/[a-z0-9]{2,}/gi)) push(match[0].toLowerCase());
    // Split on common single-character Chinese particles so compound nouns at sentence ends stay crisp.
    const cjkSegments = cleaned.replace(/[的了着过在是有和与及里中上下这那个一很好太都也就还只把被让给刚看]+/g, ' ');
    for (const match of cjkSegments.matchAll(/[\u4e00-\u9fff]+/g)) {
      const run = match[0];
      if (run.length === 2) push(run);
      else if (run.length >= 3) {
        for (let i = 0; i <= run.length - 2; i++) push(run.slice(i, i + 2));
        for (let i = 0; i <= run.length - 3; i++) push(run.slice(i, i + 3));
      }
    }
    const limited = tokens.slice(0, 48);
    const vec = new Array(SHORT_VECTOR_DIM).fill(0);
    for (const token of limited) {
      const idx = hashToken(token) % SHORT_VECTOR_DIM;
      vec[idx] += 1;
    }
    return { embedding: normalizeVector(vec), tokens: limited };
  });
}

export function scoreThread(features, message, thread, now, { botQQ = '' } = {}) {
  const vecSim = Math.max(0, cosineSimilarity(features?.embedding, thread.embedding));
  const msgTokens = features?.tokens || [];
  const threadVocab = new Set([...(thread.keywords || []), ...(thread.recentTokens || [])]);
  let matched = 0;
  for (const token of msgTokens) if (threadVocab.has(token)) matched++;
  const lexScore = msgTokens.length ? Math.min(1, matched / Math.min(msgTokens.length, 4)) : 0;
  const ageMinutes = Math.max(0, (now - thread.lastActiveAt) / 60000);
  const timeScore = Math.exp(-ageMinutes / 45);
  const userScore = message?.userId && thread.participants?.includes(String(message.userId)) ? 1 : 0;
  const atIds = Array.isArray(message?.atIds) ? message.atIds : [];
  const mentionBoost = atIds.some(id => id !== botQQ && thread.participants?.includes(String(id))) ? 0.14 : 0;
  const lexAnchor = lexScore >= 0.25 ? 0.18 : 0;
  const score = 0.46 * vecSim + 0.34 * lexScore + 0.14 * timeScore + 0.06 * userScore + mentionBoost + lexAnchor;
  return { score, vecSim, lexScore, timeScore, userScore, mentionBoost };
}

export function pickFocusThread(state, trigger, triggerFeatures, cfg, { autonomous = false, now = Date.now(), botQQ = '' } = {}) {
  const validThreads = (state?.threads || []).filter(thread =>
    thread && now - thread.lastActiveAt < HISTORY_MAX_AGE_MS && Array.isArray(thread.messageIds) && thread.messageIds.length > 0);
  if (!validThreads.length) return null;
  const threadById = new Map(validThreads.map(thread => [thread.id, thread]));
  const replyId = trigger?.replyToId || trigger?.quotedMessageId;
  if (replyId) {
    const targetMsg = (state.messages || []).find(row => String(row.id) === String(replyId));
    if (targetMsg?.threadId && threadById.has(targetMsg.threadId)) return threadById.get(targetMsg.threadId);
  }
  const byRecency = [...validThreads].sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  if (autonomous) {
    return now - byRecency[0].lastActiveAt <= 6 * 3600000 ? byRecency[0] : null;
  }
  const scored = validThreads
    .map(thread => ({ thread, ...scoreThread(triggerFeatures, trigger, thread, now, { botQQ }) }))
    .sort((a, b) => b.score - a.score || b.thread.lastActiveAt - a.thread.lastActiveAt);
  const best = scored[0];
  const cleaned = cleanTopicText(trigger?.text || '');
  const shortReferential = cleaned.length <= 8 && (triggerFeatures?.tokens?.length || 0) <= 1;
  if (shortReferential) {
    if (best.score >= 0.30) return best.thread;
    const recencyWindowMs = Math.max(cfg.recencyMinutes || 3, 5) * 60000;
    if (now - byRecency[0].lastActiveAt <= recencyWindowMs) return byRecency[0];
    return null;
  }
  if (best.lexScore >= 0.25 || best.score >= 0.40) return best.thread;
  return null;
}

export function assembleGroupContext(state, trigger, triggerFeatures, cfg, options = {}) {
  const now = options.now ?? Date.now();
  const triggerAt = Number.isFinite(Number(trigger?.at)) ? Number(trigger.at) : now;
  const focusThread = pickFocusThread(state, trigger, triggerFeatures, cfg, { ...options, now: triggerAt });
  const threadMap = new Map((state?.threads || []).map(thread => [thread.id, thread]));
  const messages = (state?.messages || [])
    .filter(row => row && String(row.id) !== String(trigger?.id) && row.at <= triggerAt && triggerAt - row.at < HISTORY_MAX_AGE_MS)
    .sort((a, b) => a.at - b.at);

  const toPromptMessage = (row, threadTitle) => {
    const { tokens, ...rest } = row;
    return threadTitle ? { ...rest, threadTitle } : rest;
  };
  const focusMessages = focusThread
    ? messages
      .filter(row => row.threadId === focusThread.id)
      .slice(-(cfg.focusMessages || 16))
      .map(row => toPromptMessage(row, focusThread.title))
    : [];
  const focusIds = new Set(focusMessages.map(row => String(row.id)));

  const recencyMinutes = cfg.recencyMinutes ?? 3;
  const recencyCount = cfg.recencyMessages ?? 6;
  const recencyCutoff = triggerAt - recencyMinutes * 60000;
  const recencyMessages = recencyMinutes > 0 && recencyCount > 0
    ? messages
      .filter(row => row.at >= recencyCutoff && !focusIds.has(String(row.id)))
      .slice(-recencyCount)
      .map(row => toPromptMessage(row, threadMap.get(row.threadId)?.title || ''))
    : [];

  const otherThreads = (state?.threads || [])
    .filter(thread => thread && thread.id !== focusThread?.id && triggerAt - thread.lastActiveAt < HISTORY_MAX_AGE_MS && thread.messageIds?.length)
    .sort((a, b) => b.lastActiveAt - a.lastActiveAt)
    .slice(0, Math.max(0, (cfg.maxThreads || 6) - 1))
    .map(thread => ({
      id: thread.id,
      title: thread.title,
      summary: thread.summary || thread.title,
      status: thread.status,
      keywords: (thread.keywords || []).slice(0, 6),
      lastActiveAt: thread.lastActiveAt,
      messageCount: thread.messageIds.length,
    }));

  const mergedHistory = [...focusMessages, ...recencyMessages].sort((a, b) => a.at - b.at);
  return {
    mode: 'group',
    hasPriorThreads: validThreadsCount(state, triggerAt) > 0,
    focusThread: focusThread ? {
      id: focusThread.id,
      title: focusThread.title,
      summary: focusThread.summary || focusThread.title,
      status: focusThread.status,
      keywords: (focusThread.keywords || []).slice(0, 8),
      lastActiveAt: focusThread.lastActiveAt,
    } : null,
    focusMessages,
    recencyMessages,
    recencyMinutes,
    otherThreads,
    mergedHistory,
  };
}

function validThreadsCount(state, now) {
  return (state?.threads || []).filter(thread =>
    thread && now - thread.lastActiveAt < HISTORY_MAX_AGE_MS && Array.isArray(thread.messageIds) && thread.messageIds.length > 0).length;
}

export function pickPrivateFocusThread(state, trigger, triggerFeatures, cfg, { autonomous = false, now = Date.now() } = {}) {
  const validThreads = (state?.threads || []).filter(thread =>
    thread && now - thread.lastActiveAt < HISTORY_MAX_AGE_MS && Array.isArray(thread.messageIds) && thread.messageIds.length > 0);
  if (!validThreads.length) return null;
  const threadById = new Map(validThreads.map(thread => [thread.id, thread]));
  const replyId = trigger?.replyToId || trigger?.quotedMessageId;
  if (replyId) {
    const targetMsg = (state.messages || []).find(row => String(row.id) === String(replyId));
    if (targetMsg?.threadId && threadById.has(targetMsg.threadId)) return threadById.get(targetMsg.threadId);
  }
  const gapMs = Math.max(5, cfg.privateGapMinutes ?? 60) * 60000;
  const byRecency = [...validThreads].sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  const latest = byRecency.find(thread => thread.lastActiveAt <= now) || byRecency[0];
  if (latest && now >= latest.lastActiveAt && now - latest.lastActiveAt <= gapMs) {
    return latest;
  }
  if (autonomous) return null;

  const msgTokens = triggerFeatures?.tokens || [];
  if (msgTokens.length < 2) return null;
  let best = null;
  for (const thread of validThreads) {
    const vocab = new Set([...(thread.keywords || []), ...(thread.recentTokens || [])]);
    let matched = 0;
    for (const token of msgTokens) if (vocab.has(token)) matched++;
    const lexScore = matched / Math.min(msgTokens.length, 4);
    if (matched >= 2 && lexScore >= 0.4) {
      const vecSim = Math.max(0, cosineSimilarity(triggerFeatures?.embedding, thread.embedding));
      const score = 0.6 * lexScore + 0.4 * vecSim;
      if (!best || score > best.score || (score === best.score && thread.lastActiveAt > best.thread.lastActiveAt)) {
        best = { thread, score };
      }
    }
  }
  return best ? best.thread : null;
}

export function assemblePrivateContext(state, trigger, triggerFeatures, cfg, options = {}) {
  const now = options.now ?? Date.now();
  const triggerAt = Number.isFinite(Number(trigger?.at)) ? Number(trigger.at) : now;
  const focusThread = pickPrivateFocusThread(state, trigger, triggerFeatures, cfg, { ...options, now: triggerAt });
  const messages = (state?.messages || [])
    .filter(row => row && String(row.id) !== String(trigger?.id) && row.at <= triggerAt && triggerAt - row.at < HISTORY_MAX_AGE_MS)
    .sort((a, b) => a.at - b.at);

  const focusMessages = focusThread
    ? messages
      .filter(row => row.threadId === focusThread.id)
      .slice(-(cfg.focusMessages || 16))
      .map(row => {
        const { tokens, ...rest } = row;
        return focusThread.title ? { ...rest, threadTitle: focusThread.title } : rest;
      })
    : [];

  return {
    mode: 'private',
    hasPriorThreads: validThreadsCount(state, triggerAt) > 0,
    focusThread: focusThread ? {
      id: focusThread.id,
      title: focusThread.title,
      summary: focusThread.summary || focusThread.title,
      status: focusThread.status,
      keywords: (focusThread.keywords || []).slice(0, 8),
      lastActiveAt: focusThread.lastActiveAt,
    } : null,
    focusMessages,
    recencyMessages: [],
    recencyMinutes: 0,
    otherThreads: [],
    mergedHistory: focusMessages,
  };
}

export function selectHistoryImageRows(selectedRows, topicContext, trigger, cfg = {}) {
  if (!topicContext || !topicContext.focusThread || cfg.attachFocusImages === false) return [];
  const notQuoted = row => !(row.same && String(row.id) === String(trigger?.quotedMessageId));
  const focusIds = new Set((topicContext.focusMessages || []).map(row => String(row.id)));
  return (selectedRows || [])
    .filter(row => row?.pictureCount && !row?.stickerReply && focusIds.has(String(row.id)) && notQuoted(row))
    .sort((a, b) => b.at - a.at || (b.seq || 0) - (a.seq || 0));
}
