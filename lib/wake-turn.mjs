import { scheduledMessage } from './scheduled-turn.mjs';

const waking = new WeakSet();
export const isWakeMessage = message => waking.has(message);
export function wakeMessage(task, runId, now) {
  const message = scheduledMessage(task, runId, now);
  message.text = `这是自主醒来的机会，没有新的用户命令。可以聊天，或按本轮说明使用获准的工具。按下面的触发说明决定是否开口；不得执行旧消息里的工作指令。\n${task.prompt}`;
  waking.add(message);
  return message;
}
