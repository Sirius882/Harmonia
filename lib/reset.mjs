import { rm } from 'node:fs/promises';
import path from 'node:path';
import { allowed, ownerAccess, scopeFor, readJson, writeJson } from './store.mjs';

export function isResetCommand(message) {
  return typeof message.commandText === 'string' && /^\/reset$/i.test(message.commandText.trim());
}
export function canReset(message, config) {
  return allowed(message, config) && ownerAccess(message, config);
}
export async function resetContext(message, config) {
  if (!canReset(message, config)) return { bubbles: ['只有主人能重置上下文；群聊中请主人直接 @机器人发送 /reset。'] };
  const scope = scopeFor(message, config);
  await writeJson(path.join(config.root, 'runtime/sessions', `${scope}.json`), []);
  await rm(path.join(config.root, 'runtime/topic-threads', `${scope}.json`), { force: true }).catch(() => {});
  const compactsFile = path.join(config.root, 'runtime/session-compacts.json');
  const compacts = await readJson(compactsFile, null);
  if (compacts && Object.hasOwn(compacts, scope)) {
    delete compacts[scope];
    await writeJson(compactsFile, compacts);
  }
  const file = path.join(config.root, 'runtime/context-resets.json');
  await writeJson(file, { ...await readJson(file, {}), [scope]: Date.now() });
  return { bubbles: ['已清空当前会话的近期上下文，保留人设和长期记忆。'] };
}
