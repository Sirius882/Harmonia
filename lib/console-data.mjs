import { open } from 'node:fs/promises';
import path from 'node:path';
import { readJson } from './store.mjs';

const logFiles = { 'bridge-out': 'service.out.log', 'bridge-err': 'service.err.log' };
const logBytes = 128 * 1024;
const SAFE_LABEL = /^[\w-]{1,80}$/;
const receiptStates = new Set(['completed', 'blocked', 'failed-or-uncertain', 'processing', 'cancelled']);
const hideDetails = [
  [/^\[Harmonia\] OneBot reverse WS:/, 'OneBot 监听已启动'],
  [/^\[Harmonia\] chat persona:/, 'Harmonia 聊天服务已启动'],
  [/^\[QQ\] authenticated reverse WebSocket connected$/, 'QQ 反向连接已认证'],
  [/^\[QQ\] WebSocket error$/, 'QQ WebSocket 异常'],
  [/^\[QQ\] event failed/, 'QQ 事件处理失败'],
  [/^\[QQ\] (\d+) image\(s\) unavailable/, match => `${match[1]} 张 QQ 图片读取失败`],
  [/^\[WeChat\] poll failure (\d+)/, match => `微信轮询失败 ${match[1]} 次，正在重试`],
  [/^\[WeChat\] login required/, '微信需要重新登录'],
  [/^\[WeChat\] unavailable/, '微信轮询不可用'],
  [/^\[WeChat\] invalid cursor/, '微信已恢复异常游标'],
  [/^\[(wake|schedule|stickers|plugins|timely-search)\] (?:state |library |local management |plan registration |dispatch |delivery check |activity observation |notebook preview |check )?(unavailable|failed)/,
    match => `${match[1]} · ${match[2] === 'failed' ? '执行失败' : '暂不可用'}`],
  [/^\[(qq|wechat)\] turn \S+ failed at ([\w-]{1,30}) \(([\w-]{1,80})\);/, match => `${match[1] === 'qq' ? 'QQ' : '微信'} · ${match[2]} · ${match[3]}`],
];

export async function consoleLogs(config, source) {
  if (source === 'deliveries') {
    const receipts = await readJson(path.join(config.root, 'runtime/receipts.json'), {});
    return { entries: Object.entries(receipts).slice(-150).reverse().flatMap(([key, row]) => {
      const channel = key.split(':', 1)[0];
      if (!['qq', 'wechat'].includes(channel) || !receiptStates.has(row?.state) || !Number.isFinite(Date.parse(row.at))) return [];
      return [{ channel, at: row.at, state: row.state,
        ...(SAFE_LABEL.test(row.failedStage || '') ? { stage: row.failedStage } : {}),
        ...(SAFE_LABEL.test(row.errorCode || '') ? { code: row.errorCode } : {}) }];
    }) };
  }
  if (!Object.hasOwn(logFiles, source)) return null;
  let file;
  try { file = await open(path.join(config.cache, logFiles[source]), 'r'); }
  catch (error) { if (error.code === 'ENOENT') return { entries: [], missing: true }; throw error; }
  try {
    const { size } = await file.stat();
    const position = Math.max(0, size - logBytes);
    const buffer = Buffer.alloc(size - position);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, position);
    const lines = buffer.subarray(0, bytesRead).toString('utf8').split(/\r?\n/);
    if (position) lines.shift();
    const entries = [];
    for (const line of lines) {
      for (const [pattern, summary] of hideDetails) {
        const match = pattern.exec(line);
        if (!match) continue;
        entries.push({ text: typeof summary === 'string' ? summary : summary(match) });
        break;
      }
    }
    return { entries: entries.slice(-100).reverse() };
  } finally { await file.close(); }
}

export async function consoleSchedules(config) {
  const { tasks = [] } = await readJson(path.join(config.root, 'runtime/schedules.json'), {});
  const fields = ['id', 'title', 'state', 'runCount', 'maxRuns', 'lastAt', 'lastOutcome', 'expiresAt', 'skill'];
  return { tasks: [...tasks].reverse().sort((a, b) => Number(b.state === 'active') - Number(a.state === 'active'))
    .slice(0, 100).map(task => ({ ...Object.fromEntries(fields.map(field => [field, task[field]])), trigger: task.trigger?.kind })) };
}

export async function consoleOverview(config, status) {
  const startup = await readJson(path.join(config.root, 'runtime/autostart-state.json'), {}).catch(() => ({}));
  return {
    status, links: { snowluma: 'http://127.0.0.1:5099' },
    startup: { checkedAt: startup.checkedAt, qq: startup.qq, hasError: Boolean(startup.error) },
  };
}
