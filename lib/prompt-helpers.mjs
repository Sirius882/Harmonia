import { memoryForPrompt } from './memory-prompt.mjs';
import { livingMemoryPrompt } from './livingmemory.mjs';

export function resolveMemoryPrompt(context, snapshotFallback = false) {
  if (context.livingMemory) return livingMemoryPrompt(context.memory);
  const source = snapshotFallback ? (context.memoryView?.snapshot || context.memory) : context.memory;
  return memoryForPrompt(source, context.memoryView);
}

export function selectTurnBrain(config, role) {
  if (role === 'OWNER') return config.brain;
  const guest = (config.guestBrain || 'inherit').trim().toLowerCase();
  if (!guest || guest === 'inherit') return config.brain;
  return guest;
}

export function guestGuidanceLines(role, kind, autonomous) {
  if (kind !== 'private' || role !== 'GUEST') return [];
  return [
    '以当前联系人的话、你们自己的聊天和能明确归属于这位联系人的记忆为依据。主人和其他人的爱好、常聊话题、称呼只属于各自的关系，不能套给这位联系人。未知对方喜好时，从自然问候、眼下语境或开放的近况问题聊起，不预设对方玩某款游戏或喜欢某个具体话题。聊自己的兴趣时也给对方留出选择话题的空间。',
    ...(!autonomous ? ['这段私聊中的故事、共同经历和关系也可以记进统一长期记忆。用事实记忆自然注明是谁的故事，区分对方讲述与自己亲历，方便以后认出是谁。'] : []),
  ];
}
