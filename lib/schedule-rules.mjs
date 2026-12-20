import { allowed, identity, scopeFor } from './store.mjs';

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const SYSTEM_TRIGGERS = ['boot', 'logon', 'idle', 'session', 'event', 'registration'];
export const LOCAL_TRIGGERS = ['message', 'inactivity'];
const TYPES = ['once', 'interval', 'daily', 'weekly', 'monthly', 'monthly_weekday', ...SYSTEM_TRIGGERS, ...LOCAL_TRIGGERS];
const fail = text => { throw new Error(text); };
export function exact(value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !keys.includes(key))) fail('不接受额外字段、执行命令、接收人或权限参数');
}
function text(value, max) {
  return typeof value === 'string' && value.trim() && value.length <= max ? value.trim() : fail('文字为空或过长');
}
function integer(value, min, max) {
  return Number.isInteger(value) && value >= min && value <= max ? value : fail('数值超出范围');
}
function integers(value, min, max) {
  if (!Array.isArray(value) || !value.length || value.length > max || new Set(value).size !== value.length) fail('无效的日历列表');
  return value.map(item => integer(item, min, max)).sort((a, b) => a - b);
}
function instant(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/.test(value) || !Number.isFinite(Date.parse(value))) fail('时间必须是带时区的ISO日期，例如2026-11-13T14:50:00+08:00');
  const [year, month, day] = value.slice(0, 10).split('-').map(Number);
  if (month < 1 || month > 12 || day < 1 || day > new Date(Date.UTC(year, month, 0)).getUTCDate()) fail('日期不存在');
  return new Date(value).toISOString();
}
export function normalizeTrigger(value, origin, config, now) {
  exact(value, ['kind', 'at', 'seconds', 'weekdays', 'days', 'months', 'weeks', 'state', 'log', 'eventId', 'provider']);
  if (!TYPES.includes(value.kind)) fail('不支持此触发器');
  const result = { kind: value.kind }, fields = ['kind'];
  if (SYSTEM_TRIGGERS.includes(value.kind) && identity(origin, config) !== 'OWNER') fail('系统状态触发器仅OWNER可安排；其他人可用时间、消息或聊天静默触发器');
  if (['once', 'interval', 'daily', 'weekly', 'monthly', 'monthly_weekday'].includes(value.kind)) {
    fields.push('at'); result.at = instant(value.at);
    if (Date.parse(result.at) < now + 10000 || Date.parse(result.at) > now + 366 * 86400000) fail('开始时间须在10秒至366天后');
  }
  if (['interval', 'inactivity', 'idle'].includes(value.kind)) {
    fields.push('seconds'); result.seconds = integer(value.seconds, value.kind === 'idle' ? 60 : 300, 30 * 86400);
  }
  if (['weekly', 'monthly_weekday'].includes(value.kind)) { fields.push('weekdays'); result.weekdays = integers(value.weekdays, 1, 7); }
  if (value.kind === 'monthly') { fields.push('days'); result.days = integers(value.days, 1, 31); }
  if (['monthly', 'monthly_weekday'].includes(value.kind)) { fields.push('months'); result.months = integers(value.months ?? Array.from({ length: 12 }, (_, i) => i + 1), 1, 12); }
  if (value.kind === 'monthly_weekday') { fields.push('weeks'); result.weeks = integers(value.weeks, 1, 5); }
  if (value.kind === 'session') {
    fields.push('state');
    if (!['lock', 'unlock', 'console_connect', 'console_disconnect', 'remote_connect', 'remote_disconnect'].includes(value.state)) fail('无效的会话事件');
    result.state = value.state;
  }
  if (value.kind === 'event') {
    fields.push('log', 'eventId', 'provider');
    if (!['Application', 'System', 'Microsoft-Windows-NetworkProfile/Operational', 'Microsoft-Windows-TaskScheduler/Operational'].includes(value.log)) fail('此事件日志不在只读允许列表');
    result.log = value.log; result.eventId = integer(value.eventId, 1, 65535);
    if (value.provider !== undefined) {
      if (typeof value.provider !== 'string' || !/^[A-Za-z0-9_. -]{1,128}$/.test(value.provider)) fail('无效的事件提供程序');
      result.provider = value.provider;
    }
  }
  exact(value, fields);
  return result;
}
export function normalizePlan(value, origin, config, now = Date.now()) {
  exact(value, ['title', 'prompt', 'trigger', 'maxRuns', 'expiresAt', 'skill']);
  if (!allowed(origin, config)) fail('创建者或聊天已不在白名单');
  const trigger = normalizeTrigger(value.trigger, origin, config, now);
  const skill = value.skill;
  if (skill !== undefined && (skill !== 'timely-search' || origin.channel !== 'qq' || origin.kind !== 'private' || identity(origin, config) !== 'OWNER'
    || trigger.kind !== 'daily' || !['00:00:00', '12:00:00'].includes(trigger.at.slice(11, 19)))) fail('timely-search仅可由主人QQ私聊安排每日北京时间08:00或20:00');
  const expiresAt = value.expiresAt ? instant(value.expiresAt)
    : skill ? null : new Date(trigger.kind === 'once' ? Date.parse(trigger.at) + 15 * 60000 : now + 30 * 86400000).toISOString();
  if (expiresAt && (Date.parse(expiresAt) <= (trigger.at ? Date.parse(trigger.at) : now) || Date.parse(expiresAt) > now + 367 * 86400000)) fail('无效的计划失效时间');
  return { title: text(value.title, 120), prompt: text(value.prompt, 2000), trigger,
    maxRuns: skill && value.maxRuns == null ? null : integer(value.maxRuns ?? (['interval', 'daily', 'weekly', 'monthly', 'monthly_weekday'].includes(trigger.kind) ? 30 : 1), 1, 100), expiresAt,
    ...(skill ? { skill } : {}) };
}

export function dailySkillDue(task, now) {
  const start = Date.parse(task.trigger.at);
  const due = start + Math.floor((now - start) / 86400000) * 86400000;
  return now >= start && now - due < 15 * 60000 && due > task.lastAt;
}
export function planOrigin(message) {
  return Object.fromEntries(['channel', 'kind', 'userId', 'groupId'].filter(key => message[key] !== undefined).map(key => [key, message[key]]));
}
export const targetKey = origin => `${origin.channel}:${origin.kind}:${origin.groupId || origin.userId}`;
export const creatorKey = origin => `${origin.channel}:${origin.userId}`;
export function mayManage(task, origin, config) {
  return scopeFor(task.origin, config) === scopeFor(origin, config)
    && (creatorKey(task.origin) === creatorKey(origin) || identity(origin, config) === 'OWNER');
}
