import { createHash } from 'node:crypto';

export const canonicalMemory = value => Array.isArray(value) ? value.map(canonicalMemory)
  : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonicalMemory(value[key])])) : value;
export const memoryKey = entry => typeof entry?.id === 'string' || Number.isSafeInteger(entry?.id) ? String(entry.id)
  : createHash('sha256').update(JSON.stringify(canonicalMemory(entry))).digest('hex');

const dateFormat = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
});

export function memoryDate(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return '';
  const stamp = typeof value === 'number' ? value : Date.parse(value);
  return Number.isFinite(new Date(stamp).getTime()) ? dateFormat.format(stamp) : '';
}

export function memoryForPrompt(memory, view) {
  const keys = ['facts', 'todos'].flatMap(collection => (memory?.[collection] || []).map(entry => `${collection}:${memoryKey(entry)}`));
  const aliases = view?.aliases || Object.fromEntries(keys.map((key, index) => [key, index + 1]));
  return Object.fromEntries(['facts', 'todos'].map(collection => [collection, (memory?.[collection] || []).map(entry => {
    const text = typeof entry === 'string' ? entry : entry.text;
    const date = memoryDate(entry?.at ?? entry?.source?.at);
    const id = aliases[`${collection}:${memoryKey(entry)}`];
    if (!Number.isSafeInteger(id) || id < 1) throw new Error('Missing numeric memory ID');
    return { id, ...(date ? { date } : {}),
      ...(collection === 'facts' && (entry?.tier === 'ephemeral' || entry?.tier === 'core') ? { tier: entry.tier } : {}),
      text,
      ...(collection === 'todos' && typeof entry?.done === 'boolean' ? { done: entry.done } : {}) };
  }).sort((left, right) => left.id - right.id)]));
}

export const MEMORY_WRITE_INSTRUCTION = [
  '养成随手记下新事实的习惯，不要等重大事件才记：只要聊天中出现了对方或你自己新提到的信息（日常起居、饮食作息、临时行程、正在做的事、当下状态、喜好习惯、经历观点或关系细节），且当前召回记忆里还没有，就主动写进末尾内部块的 facts（或 todos）。',
  'facts 按留存时长分三档，可写纯文本（默认 normal）或对象 {"text":"...","tier":"ephemeral"|"normal"|"core"}：',
  '- ephemeral（日常小事/当日状态，最易遗忘，约 1 天自动淡忘）：当天做过或正在做的事、饮食起居与作息、临时安排、当日情绪或身体状态等只在近期有用的信息。不会污染长期记忆，出现就放心用 ephemeral 记下。',
  '- normal（常规记忆，默认）：近期经历、阶段性近况、一般兴趣偏好、人物与事件细节等。',
  '- core（核心记忆，不易遗忘）：长期稳定的喜好/忌口/习惯、重要身份与关系信息、长期规划或重要约定等。',
].join('\n');
export const MEMORY_EDIT_INSTRUCTION = '整理已有记忆可输出memoryEdits:[{id:1,text:"修正后的内容"}]（可选 tier:"ephemeral"|"normal"|"core" 调整留存档位），id使用资料中给出的数字编号；text为空表示遗忘。只用已提供的编号，不猜测编号。';
export const MEMORY_DELTA_INSTRUCTION = '长期记忆使用稳定快照和尾部增量，每条只含数字id、日期和正文，待办另含done完成状态；增量按id替换已有条目，没有对应条目则追加，以最新状态为准。';

