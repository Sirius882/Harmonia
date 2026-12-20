import { agyModel, agyWorkModel } from '../brain/agy.mjs';
import { allowed, ownerAccess } from './store.mjs';

export function modelCommandArgument(message) {
  if (typeof message.commandText !== 'string') return undefined;
  const match = /^\/model(?:\s+([\s\S]+))?$/i.exec(message.commandText.trim());
  return match ? (match[1] ?? '') : undefined;
}

export function createModelCommand(config) {
  return async message => {
    const argument = modelCommandArgument(message);
    if (argument === undefined) throw new Error('Expected literal /model command');
    if (!allowed(message, config) || !ownerAccess(message, config)) {
      return { bubbles: ['只有主人能查看当前模型。群聊中请主人直接 @机器人发送 /model。'] };
    }
    return { bubbles: [`当前聊天模型为 Antigravity CLI 的 ${agyModel(config)}，工作模式使用 ${agyWorkModel(config)}。`] };
  };
}
