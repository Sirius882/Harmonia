import path from 'node:path';
import { readJson, writeJson } from './store.mjs';
import { UUID } from './schedule-rules.mjs';

// A local installation request enrolls fixed owner plans once; cancelling them never reinstalls them.
export async function registerTimelySearchPlans(schedules, config, now = Date.now()) {
  const file = path.join(config.root, 'runtime/timely-search-registration.json');
  const request = await readJson(file, null);
  if (request?.state !== 'requested') return request;
  if (!UUID.test(request.id)) throw new Error('Invalid Timely Search installation request');
  if (!config.ownerQQ) throw new Error('Timely Search plans require owner QQ');
  const sessionId = `host-install-${request.id}`;
  const release = schedules.bind(sessionId, { channel: 'qq', kind: 'private', userId: config.ownerQQ });
  const taskIds = [];
  try {
    for (const [hour, title] of [[8, 'Timely Search 早报'], [20, 'Timely Search 晚报']]) {
      const local = new Date(now + 8 * 3600000);
      let at = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate(), hour - 8);
      if (at < now + 10000) at += 86400000;
      const result = await schedules.request({ sessionId, requestId: `${request.id}-${hour}`, args: {
        action: 'create', title, skill: 'timely-search', prompt: '使用timely-search技能，完整采集、阅读和整理新消息，通过本聊天发给主人。',
        trigger: { kind: 'daily', at: new Date(at).toISOString() },
      } });
      if (!result.ok) throw new Error('Timely Search plan registration failed');
      taskIds.push(result.task.id);
    }
    const result = { ...request, state: 'registered', taskIds, registeredAt: now };
    await writeJson(file, result);
    return result;
  } catch (error) {
    await writeJson(file, { ...request, state: 'failed', taskIds });
    throw error;
  } finally { release(); }
}
