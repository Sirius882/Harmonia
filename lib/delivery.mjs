import path from 'node:path';
import { rm } from 'node:fs/promises';
import { readJson, writeJson, scopeFor, modeFor } from './store.mjs';
import { reviewGroup } from '../brain/moderation.mjs';
import { recentMessage } from './history.mjs';
import { isResetCommand, canReset, resetContext } from './reset.mjs';
import { createModelCommand, modelCommandArgument } from './model-command.mjs';
import { scheduledTask } from './scheduled-turn.mjs';
import { isWakeMessage } from './wake-turn.mjs';

export function brainFailureNotice(code) {
  if (code === 'AGY_EMPTY_PROMPT') return '请在 _ 后输入工作任务。';
  if (code === 'AGY_WORK_TIMEOUT') return '工作超时，已停止本轮。';
  if (code === 'AGY_EMPTY_OUTPUT') return '工作未返回结果。';
  if (code === 'AGY_TIMEOUT') return '这次回复等太久，已经停止本轮。可以稍后再发我一句。';
  if (code === 'AGY_QUOTA_REACHED') return '当前 Antigravity 额度已用完，暂时没能回复。请检查登录账号或等待额度重置。';
  if (code === 'AGY_ERROR_OUTPUT') return '当前模型服务返回了异常提示，本轮未发送。稍后再试试吧。';
  if (code === 'AGY_IMAGE_LIMIT') return '本轮图片超出读取上限。可以分几条消息发给我。';
  if (code === 'LOCAL_FILE_UNAVAILABLE') return '要发送的文件不存在、是文件夹、为空或无法读取。';
  return '这次推理出了点问题，暂时没能回复。稍后再发我一句吧。';
}

export function createDelivery(config, route, status, { review = (message, history) => reviewGroup(message, config, undefined, history), reset = message => resetContext(message, config),
  model = createModelCommand(config, status) } = {}) {
  let queue = Promise.resolve(), pending = 0;
  const jobs = new Map();
  const file = path.join(config.root, 'runtime/receipts.json');
  return (message, transport) => {
    if (!recentMessage(message)) return Promise.resolve();
    const key = `${message.channel}:${message.kind}:${message.groupId || message.userId}:${message.id}`;
    if (jobs.has(key)) return jobs.get(key).result;
    const resetCommand = isResetCommand(message), authorizedReset = resetCommand && canReset(message, config);
    const modelArgument = modelCommandArgument(message);
    const work = !scheduledTask(message) && modeFor(message, config) === 'work';
    if (pending >= 50 && !authorizedReset) return Promise.reject(new Error('Delivery queue full'));
    pending++;
    const controller = new AbortController(), scope = scopeFor(message, config);
    const previous = [...jobs.values()].filter(job => job.scope === scope);
    // Check durable dedup before interrupting: a replayed reset must not cancel a newer turn.
    const interrupt = authorizedReset ? readJson(file, {}).then(receipts => {
      if (!receipts[key]) for (const job of previous) job.controller.abort();
    }) : Promise.resolve();
    interrupt.catch(() => {});
    const result = queue.then(async () => {
      await interrupt;
      const receipts = await readJson(file, {});
      if (receipts[key]) return;
      // Persist before any side effect. Interrupted or uncertain deliveries require a new explicit user request.
      const excludeHistory = message.channel === 'qq' && (work || resetCommand || modelArgument !== undefined);
      receipts[key] = { state: 'processing', at: new Date().toISOString(), ...(excludeHistory ? { excludeFromHistory: [] } : {}) };
      const onAcknowledged = message.channel === 'qq' ? (id, part, index, meta) => {
        if (excludeHistory) receipts[key].excludeFromHistory.push(id);
        else if (part === 'record') (receipts[key].voiceReplies ||= []).push({ id, index });
        else if (part === 'sticker') (receipts[key].stickerReplies ||= []).push({
          id,
          stickerId: meta?.id,
          caption: meta?.caption || '',
          tags: Array.isArray(meta?.tags) ? meta.tags : [],
        });
      } : undefined;
      await writeJson(file, receipts);
      let stage = 'prepare';
      try {
        controller.signal.throwIfAborted();
        let response;
        if (resetCommand) {
          stage = 'reset';
          receipts[key].review = 'skipped-command';
          response = authorizedReset ? await reset(message) : { bubbles: ['只有主人能重置上下文；群聊中请主人直接 @机器人发送 /reset。'] };
        } else if (modelArgument !== undefined) {
          stage = 'model';
          receipts[key].review = 'skipped-command';
          response = await model(message, { signal: controller.signal });
        } else {
          await transport.prepare?.();
          controller.signal.throwIfAborted();
          if (work) receipts[key].review = 'skipped-owner';
          else if (message.channel !== 'qq' || message.kind !== 'group') receipts[key].review = 'skipped-private';
          else if (config.groupModerationEnabled === false) receipts[key].review = 'skipped-disabled';
          else {
            stage = 'moderation';
            const history = await transport.reviewHistory?.();
            const decision = await review(transport.reviewMessage?.() ?? message, history);
            receipts[key].review = decision.reason;
            if (!decision.approved) {
              receipts[key].state = 'blocked'; receipts[key].review = decision.reason;
              status.blocked = (status.blocked || 0) + 1;
              return;
            }
          }
          controller.signal.throwIfAborted();
          stage = 'brain';
          response = transport.run ? await transport.run({ signal: controller.signal }) : await route(message, { signal: controller.signal });
        }
        controller.signal.throwIfAborted();
        stage = 'send';
        const speak = message.channel === 'qq' && !transport.run && !resetCommand
          && modelArgument === undefined && !response.textOnly && modeFor(message, config) === 'chat';
        await transport.send(response, { signal: controller.signal, speak, onAcknowledged });
        receipts[key].state = 'completed';
        status.completed++;
      } catch (error) {
        if (error.code === 'WAKE_CANCELLED' && isWakeMessage(message)) {
          receipts[key].state = 'cancelled'; receipts[key].failedStage = stage; receipts[key].errorCode = error.code;
          return;
        }
        if (controller.signal.aborted) { receipts[key].state = stage === 'send' ? 'failed-or-uncertain' : 'cancelled'; return; }
        receipts[key].state = 'failed-or-uncertain';
        receipts[key].failedStage = stage;
        receipts[key].errorCode = typeof error.code === 'string' && /^[\w-]{1,80}$/.test(error.code) ? error.code : error.name;
        status.failed++;
        console.error(`[${message.channel}] turn ${message.id} failed at ${stage} (${receipts[key].errorCode}); no automatic resend; npm run check`);
        if (!scheduledTask(message) && (['reset', 'model'].includes(stage) || stage === 'brain' && (message.kind === 'private' || work))) {
          // Reserve before notifying so reconnects cannot repeat even an uncertain failure notice.
          receipts[key].failureNotice = 'sending-or-uncertain';
          await writeJson(file, receipts);
          try {
            const notice = {
              reset: '重置未完成，未能确认当前任务已停止或上下文已清空，请稍后重新发送 /reset。',
              model: '无法确认当前模型状态，请重新发送 /model 查询。',
            };
            await transport.send({ bubbles: [notice[stage] || brainFailureNotice(receipts[key].errorCode)] }, { onAcknowledged });
            receipts[key].failureNotice = 'sent';
          } catch { receipts[key].failureNotice = 'failed-or-uncertain'; }
        }
      } finally {
        await writeJson(file, receipts);
        for (const image of new Set([...(message.images || []), ...(message.cleanup || [])])) await rm(image, { force: true }).catch(() => {});
      }
    });
    jobs.set(key, { scope, controller, result });
    queue = result.catch(() => {}).finally(() => { pending--; jobs.delete(key); });
    return result;
  };
}
