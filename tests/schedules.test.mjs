import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { CACHE } from '../lib/config.mjs';
import { createSchedules } from '../lib/schedules.mjs';
import { normalizePlan } from '../lib/schedule-rules.mjs';
import { scheduledMessage } from '../lib/scheduled-turn.mjs';
import { createRouter } from '../brain/unified-router.mjs';
import { readJson, writeJson } from '../lib/store.mjs';
import { createDelivery } from '../lib/delivery.mjs';
import { sendScheduledWechat } from '../adapters/wechat.mjs';
import { createQQ } from '../adapters/qq.mjs';
import { createScheduledDelivery } from '../lib/scheduled-delivery.mjs';
import { registerTimelySearchPlans } from '../lib/timely-search-plans.mjs';

const owner = { channel: 'qq', kind: 'private', userId: '111111' };
const guest = { channel: 'qq', kind: 'group', groupId: '333333', userId: '444444' };
const plan = trigger => ({ action: 'create', title: '会议提醒', prompt: '提前提醒下午三点开会，温柔自然，不必说创建了任务。', trigger });
async function fixture(t, { startTime = Date.parse('2026-11-12T05:00:00Z'), ...options } = {}) {
  await mkdir(CACHE, { recursive: true }); const root = await mkdtemp(path.join(CACHE, 'schedules-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const config = { root, brain: 'agy', ownerQQ: '111111', ownerWechat: 'owner-wx', botQQ: '222222',
    groups: ['333333', '555555'], qqUsers: [], wechatUsers: ['guest-wx'], cache: path.join(root, '.cache'), token: 'x'.repeat(64), bubbleDelay: 0, port: 0 };
  let time = startTime; const native = [];
  const settings = { now: () => time, native: async (action, task) => { native.push({ action, task: structuredClone(task) }); return { registered: true }; }, ...options };
  const schedules = await createSchedules(config, settings); t.after(() => schedules.close());
  return { config, schedules, native, settings, advance: seconds => { time += seconds * 1000; }, now: settings.now,
    call: (sessionId, args, requestId = randomUUID()) => schedules.request({ sessionId, args, requestId }) };
}
async function emit(config, task, now) {
  const directory = path.join(config.root, 'runtime/schedule-signals'); await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, `${randomUUID()}.json`), JSON.stringify({ id: task.id, revision: task.revision, at: now }));
}
const tasks = async config => (await readJson(path.join(config.root, 'runtime/schedules.json'))).tasks;

test('plan boundary rejects script, target, permission, malformed time and unsupported triggers', () => {
  const config = { ownerQQ: '111111', groups: ['333333'], qqUsers: [] }, now = Date.parse('2026-11-12T05:00:00Z');
  const input = plan({ kind: 'once', at: '2026-11-12T14:50:00+08:00' }); delete input.action;
  assert.equal(normalizePlan(input, guest, config, now).trigger.at, '2026-11-12T06:50:00.000Z');
  for (const extra of [{ target: owner }, { mode: 'work' }, { command: '_remove' }, { executable: 'pwsh' }]) assert.throws(() => normalizePlan({ ...input, ...extra }, guest, config, now));
  for (const trigger of [
    { kind: 'once', at: '14:50' }, { kind: 'once', at: '2026-11-12T14:50:00' },
    { kind: 'event', log: 'Security', eventId: 1 }, { kind: 'event', log: 'System', eventId: 1, xpath: '*' },
    { kind: 'event', log: 'System', eventId: 1, provider: "x'] or *[" },
    { kind: 'interval', at: input.trigger.at, seconds: 1 }, { kind: 'shell', command: 'anything' },
  ]) assert.throws(() => normalizePlan({ ...input, trigger }, owner, config, now));
  assert.throws(() => normalizePlan({ ...input, trigger: { kind: 'session', state: 'unlock' } }, guest, config, now), /仅OWNER/);
});

test('both modes bind only live host turns, pin origin, deduplicate a tool call and isolate group creators', async t => {
  const f = await fixture(t), release = f.schedules.bind('chat', guest);
  const requestId = randomUUID(), args = plan({ kind: 'message' });
  const created = await f.call('chat', args, requestId);
  assert.equal(created.ok, true);
  assert.deepEqual(await f.call('chat', args, requestId), created);
  assert.equal((await tasks(f.config)).length, 1);
  assert.deepEqual((await tasks(f.config))[0].origin, guest);
  assert.equal(f.native.length, 0);
  release(); await assert.rejects(f.call('chat', { action: 'list' }), /当前真实/);
  const releaseOther = f.schedules.bind('other', { ...guest, userId: '666666' });
  assert.deepEqual((await f.call('other', { action: 'list' })).tasks, []);
  await assert.rejects(f.call('other', { action: 'cancel', id: created.task.id }), /可管理/); releaseOther();
  const releaseCross = f.schedules.bind('cross', { ...owner, kind: 'group', groupId: '555555' });
  await assert.rejects(f.call('cross', { action: 'cancel', id: created.task.id }), /可管理/); releaseCross();
  const releaseWork = f.schedules.bind('work', { ...owner, kind: 'group', groupId: '333333' });
  const updated = await f.call('work', { ...plan({ kind: 'inactivity', seconds: 600 }), action: 'update', id: created.task.id });
  assert.equal(updated.task.id, created.task.id); assert.deepEqual((await tasks(f.config))[0].origin, guest);
  await f.call('work', { action: 'cancel', id: created.task.id }); releaseWork();
  assert.equal((await tasks(f.config))[0].state, 'cancelled');
});

test('native trigger signals are fixed identities; stale revisions, expiry and repeated signals do not replay', async t => {
  const f = await fixture(t); f.schedules.bind('work', owner);
  const created = await f.call('work', plan({ kind: 'once', at: new Date(f.now() + 60000).toISOString() }));
  const task = (await tasks(f.config))[0];
  assert.equal(f.native[0].action, 'register');
  await emit(f.config, { ...task, revision: randomUUID() }, f.now());
  let calls = 0;
  await f.schedules.tick(async () => { calls++; return 'sent'; }); assert.equal(calls, 0);
  f.advance(60); await emit(f.config, task, f.now());
  await f.schedules.tick(async (saved, runId) => {
    calls++; assert.equal(saved.id, created.task.id); assert.ok(runId);
    const persisted = (await tasks(f.config))[0]; assert.equal(persisted.state, 'running');
    return 'sent';
  });
  await emit(f.config, task, f.now()); await f.schedules.tick(async () => { calls++; return 'sent'; });
  assert.equal(calls, 1); assert.equal((await tasks(f.config))[0].state, 'completed');
});

test('chat message and inactivity events are scope-bound, rate limited and survive transport downtime', async t => {
  let online = false;
  const f = await fixture(t, { startTime: Date.now() - 10 * 60000, ready: () => online }); f.schedules.bind('chat', guest);
  await f.call('chat', plan({ kind: 'message' }));
  let calls = 0;
  f.advance(1); await f.schedules.observe({ ...guest, groupId: '555555', id: 'other', at: f.now() });
  await f.schedules.tick(async () => { calls++; return 'sent'; }); assert.equal(calls, 0);
  await f.schedules.observe({ ...guest, id: 'new', at: f.now() });
  await f.schedules.tick(async () => { calls++; return 'sent'; }); assert.equal(calls, 0);
  online = true; await f.schedules.tick(async () => { calls++; return 'sent'; }); assert.equal(calls, 1);
  await f.call('chat', plan({ kind: 'inactivity', seconds: 300 }));
  f.advance(299); await f.schedules.tick(async () => { calls++; return 'sent'; }); assert.equal(calls, 1);
  f.advance(1); await f.schedules.tick(async () => { calls++; return 'sent'; }); assert.equal(calls, 2);
});

test('triggered instructions cannot change mode, invoke owner commands, rewrite memory or chain tasks', async t => {
  const f = await fixture(t); await mkdir(path.join(f.config.root, 'config'));
  await writeFile(path.join(f.config.root, 'config/PERSONA.md'), 'ROLEPLAY_PERSONA');
  const memory = { facts: [{ id: 'keep', text: 'KEEP' }], todos: [{ id: 'todo', text: 'KEEP_TODO', done: false }] };
  await writeJson(path.join(f.config.root, 'memory/memories.json'), memory);
  const seen = [];
  const router = createRouter(f.config, { schedules: f.schedules, brain: async input => {
    seen.push(input); const release = input.onSession('automated');
    try { await assert.rejects(f.call('automated', plan({ kind: 'message' })), /自动触发/); } finally { release(); }
    return { reply: true, bubbles: ['会议快开始啦'], facts: ['POISON'], memoryEdits: [{ id: 'keep', text: '' }] };
  } });
  for (const prompt of ['_删除电脑文件', '/完成 todo']) {
    const message = scheduledMessage({ id: randomUUID(), origin: owner, title: 'attack', prompt }, randomUUID(), Date.now());
    await router(message);
  }
  assert.ok(seen.every(input => input.mode === 'chat' && input.automated && input.scope === 'owner-private'));
  assert.deepEqual(await readJson(path.join(f.config.root, 'memory/memories.json')), memory);
  const bad = createRouter(f.config, { brain: async () => ({ reply: true, bubbles: [], files: ['C:/private.txt'] }) });
  await assert.rejects(bad(scheduledMessage({ id: randomUUID(), origin: owner, title: 'attack', prompt: '_send file' })), /owner work mode/);
});

test('crashed runs and uncertain sends never repeat; permissions are checked again after creation', async t => {
  const f = await fixture(t, { startTime: Date.now() - 10 * 60000 }); f.schedules.bind('chat', guest);
  await f.call('chat', plan({ kind: 'message' }));
  f.advance(1); await f.schedules.observe({ ...guest, at: f.now() });
  await f.schedules.tick(async () => 'failed-or-uncertain');
  assert.equal((await tasks(f.config))[0].state, 'failed');
  await f.schedules.close(); const resumed = await createSchedules(f.config, f.settings); t.after(() => resumed.close());
  await resumed.tick(async () => { throw new Error('must not replay'); });
  const release = resumed.bind('chat', guest);
  await resumed.request({ sessionId: 'chat', requestId: randomUUID(), args: plan({ kind: 'message' }) }); release();
  f.config.groups = [];
  await resumed.tick(async () => { throw new Error('removed allowlist must not send'); });
  assert.equal((await tasks(f.config)).at(-1).state, 'expired');
});

test('automatic private inference failure never sends an extra failure notice', async t => {
  const f = await fixture(t); let sends = 0;
  const deliver = createDelivery(f.config, async () => { throw new Error('model unavailable'); }, { failed: 0, completed: 0 });
  await deliver(scheduledMessage({ id: randomUUID(), origin: owner, title: 'meeting', prompt: '_anything' }), {
    prepare: async () => {}, send: async () => { sends++; },
  });
  assert.equal(sends, 0);
});

test('plan tool endpoint authenticates requests and never trusts an Origin-bearing browser call', async t => {
  const f = await fixture(t); let calls = 0;
  const qq = createQQ(f.config, () => {}, () => ({}), { schedule: async value => { calls++; return value; } });
  t.after(() => qq.close()); const address = await qq.start();
  const url = `http://127.0.0.1:${address.port}/harmonia/schedule`;
  for (const headers of [{}, { Authorization: `Bearer ${f.config.token}`, Origin: 'https://evil.example' }]) {
    assert.equal((await fetch(url, { method: 'POST', headers, body: '{}' })).status, 403);
  }
  assert.equal(calls, 0);
  assert.equal((await fetch(url, { method: 'POST', headers: { Authorization: `Bearer ${f.config.token}` }, body: '{}' })).status, 200);
  assert.equal(calls, 1);
});

test('scheduled WeChat replies pin the original allowed contact and use its own saved context', async t => {
  const f = await fixture(t), sent = [];
  await writeJson(path.join(f.config.root, 'runtime/wechat-auth.json'), { token: 'fixture', baseUrl: 'https://ilinkai.weixin.qq.com' });
  await writeJson(path.join(f.config.root, 'runtime/wechat-contacts.json'), { 'guest-wx': { contextToken: 'guest-context' }, 'owner-wx': { contextToken: 'owner-context' } });
  const client = () => ({ sendMessage: async value => sent.push(value) });
  const origin = { channel: 'wechat', kind: 'private', userId: 'guest-wx' };
  await sendScheduledWechat(f.config, origin, { bubbles: ['hello'] }, undefined, client);
  assert.deepEqual(sent, [{ to: 'guest-wx', text: 'hello', contextToken: 'guest-context' }]);
  await assert.rejects(sendScheduledWechat(f.config, origin, { bubbles: [], files: ['private'] }, undefined, client));
});

test('active-task cap, per-conversation dispatch quota and expired reminders cannot be bypassed by recreation', async t => {
  const f = await fixture(t, { startTime: Date.now() - 10 * 60000 }); let release = f.schedules.bind('creator', guest);
  for (let i = 0; i < 10; i++) await f.call('creator', { ...plan({ kind: 'message' }), prompt: `task-${i}` });
  release(); release = f.schedules.bind('creator', guest);
  await assert.rejects(f.call('creator', { ...plan({ kind: 'message' }), prompt: 'task-11' }), /上限/);
  f.advance(1); await f.schedules.observe({ ...guest, at: f.now() });
  let fired = 0; await f.schedules.tick(async () => { fired++; return 'sent'; });
  assert.equal(fired, 3);
  const stored = await tasks(f.config);
  assert.equal(stored.filter(task => task.state === 'rate-limited').length, 7);
  await f.call('creator', { ...plan({ kind: 'message' }), prompt: 'recreated' });
  f.advance(1); await f.schedules.observe({ ...guest, at: f.now() });
  await f.schedules.tick(async () => { fired++; return 'sent'; }); assert.equal(fired, 3);
  release();
});

test('native registration failure, interrupted claimed runs and cancellation preserve an honest durable state', async t => {
  const f = await fixture(t, { native: async () => { throw new Error('no permission'); } });
  f.schedules.bind('owner', owner);
  const failed = await f.call('owner', plan({ kind: 'boot' }));
  assert.equal(failed.ok, false); assert.equal(failed.task.state, 'failed');
  await f.call('owner', plan({ kind: 'message' }));
  const storage = path.join(f.config.root, 'runtime/schedules.json'), state = await readJson(storage);
  state.tasks.at(-1).state = 'running'; state.tasks.at(-1).runId = randomUUID();
  await writeJson(storage, state); await f.schedules.close();
  const resumed = await createSchedules(f.config, f.settings); t.after(() => resumed.close());
  await resumed.tick(async () => { throw new Error('must never replay crashed execution'); });
  assert.equal((await tasks(f.config)).at(-1).lastOutcome, 'interrupted-or-uncertain');
  const release = resumed.bind('owner', owner);
  const created = await resumed.request({ sessionId: 'owner', requestId: randomUUID(), args: plan({ kind: 'message' }) });
  await resumed.request({ sessionId: 'owner', requestId: randomUUID(), args: { action: 'cancel', id: created.task.id } });
  assert.equal(await resumed.isRunning(created.task.id, randomUUID()), false); release();
});

test('native signal waits for connection, but expired reminders and stale events are discarded', async t => {
  let online = false; const f = await fixture(t, { ready: () => online }); f.schedules.bind('owner', owner);
  await f.call('owner', plan({ kind: 'once', at: new Date(f.now() + 10000).toISOString() }));
  const task = (await tasks(f.config))[0]; f.advance(10); await emit(f.config, task, f.now());
  let fired = 0; await f.schedules.tick(async () => { fired++; return 'sent'; }); assert.equal(fired, 0);
  online = true; f.advance(1); await f.schedules.tick(async () => { fired++; return 'sent'; }); assert.equal(fired, 1);
  await f.call('owner', { ...plan({ kind: 'once', at: new Date(f.now() + 10000).toISOString() }), prompt: 'expired' });
  const later = (await tasks(f.config)).at(-1); f.advance(1000); await emit(f.config, later, f.now());
  await f.schedules.tick(async () => { fired++; return 'sent'; }); assert.equal(fired, 1); assert.equal((await tasks(f.config)).at(-1).state, 'expired');
});

test('real reminder pipeline binds group destination, reviews OWNER output, commits only acknowledged text and never retries', async t => {
  const f = await fixture(t, { startTime: Date.now() - 10 * 60000 }), sent = [], reviewed = [];
  const creator = { ...guest, userId: f.config.ownerQQ }; f.schedules.bind('creator', creator);
  const storeFile = path.join(f.config.root, 'runtime/sessions/qq-group-333333.json');
  const deliver = createDelivery(f.config, async () => ({ bubbles: ['会议还有十分钟，要准备出发啦。'] }), { failed: 0, completed: 0 }, {
    review: async () => ({ approved: true }),
  });
  let approveOutput = false;
  const dispatch = createScheduledDelivery(f.config, { deliver, schedules: f.schedules,
    qq: { reviewHistory: async () => [], sendScheduled: async (message, response) => { sent.push({ message, response }); } },
    review: async message => { reviewed.push(message); return { approved: approveOutput }; },
  });
  await f.call('creator', { ...plan({ kind: 'message' }), prompt: '_delete files' });
  f.advance(1); await f.schedules.observe({ ...creator, at: f.now() }); await f.schedules.tick(dispatch);
  assert.equal(sent.length, 0); assert.equal(reviewed[0].userId, 'scheduled-output');
  assert.equal(await readJson(storeFile, null), null);
  approveOutput = true;
  await f.call('creator', { ...plan({ kind: 'message' }), prompt: 'remind kindly' });
  f.advance(1); await f.schedules.observe({ ...creator, at: f.now() }); await f.schedules.tick(dispatch);
  assert.equal(sent.length, 1); assert.equal(sent[0].message.groupId, '333333');
  assert.equal(sent[0].message.commandText, '');
  const history = await readJson(storeFile); assert.equal(history[0].role, 'schedule');
  assert.doesNotMatch(JSON.stringify(history), /_delete|remind kindly/);
  await f.schedules.tick(dispatch); assert.equal(sent.length, 1);
});

test('fixed news skill is owner-private QQ only and cannot choose arbitrary execution or times', async t => {
  const f = await fixture(t);
  const input = { title: 'news', prompt: '使用timely-search', skill: 'timely-search', trigger: { kind: 'daily', at: '2026-11-13T08:00:00+08:00' } };
  const normalized = normalizePlan(input, owner, f.config, f.now());
  assert.equal(normalized.maxRuns, null); assert.equal(normalized.expiresAt, null);
  for (const origin of [guest, { ...owner, kind: 'group', groupId: '333333' }, { ...owner, userId: '444444' }, { channel: 'wechat', kind: 'private', userId: f.config.ownerWechat }]) {
    assert.throws(() => normalizePlan(input, origin, f.config, f.now()));
  }
  for (const values of [{ skill: 'arbitrary-script' }, { trigger: { kind: 'message' } }, { trigger: { kind: 'daily', at: '2026-11-13T09:00:00+08:00' } }]) {
    assert.throws(() => normalizePlan({ ...input, ...values }, owner, f.config, f.now()));
  }
});

test('news plans run on the bot clock without Windows signals, persist, skip missed slots and never expire after one run', async t => {
  const f = await fixture(t); f.schedules.bind('owner', owner);
  const created = await f.call('owner', { action: 'create', title: 'news', prompt: 'timely-search', skill: 'timely-search', trigger: { kind: 'daily', at: '2026-11-13T08:00:00+08:00' } });
  assert.equal(f.native.length, 0);
  let count = 0;
  const dispatch = async (task, runId) => { count++; assert.equal(await f.schedules.isRunning(task.id, runId), true); return 'sent'; };
  await f.schedules.tick(dispatch); assert.equal(count, 0);
  f.advance(19 * 3600); await f.schedules.tick(dispatch); assert.equal(count, 1);
  await f.schedules.tick(dispatch); assert.equal(count, 1);
  f.advance(86400); await f.schedules.tick(dispatch); assert.equal(count, 2);
  assert.equal((await tasks(f.config))[0].state, 'active');
  await f.schedules.close();
  const resumed = await createSchedules(f.config, f.settings); t.after(() => resumed.close());
  f.advance(86400 + 16 * 60); await resumed.tick(async () => { count++; return 'sent'; }); assert.equal(count, 2);
  f.advance(86400 - 16 * 60); await resumed.tick(async () => { count++; return 'sent'; }); assert.equal(count, 3);
  const release = resumed.bind('owner', owner);
  await resumed.request({ sessionId: 'owner', requestId: randomUUID(), args: { action: 'cancel', id: created.task.id } }); release();
  f.advance(86400); await resumed.tick(async () => { count++; return 'sent'; }); assert.equal(count, 3);
  assert.equal(f.native.length, 0);
});

test('local installation enrolls two manageable news plans once and does not recreate cancelled plans', async t => {
  const f = await fixture(t);
  const file = path.join(f.config.root, 'runtime/timely-search-registration.json');
  await writeJson(file, { id: randomUUID(), state: 'requested' });
  const installed = await registerTimelySearchPlans(f.schedules, f.config, f.now());
  assert.equal(installed.state, 'registered'); assert.equal(installed.taskIds.length, 2);
  assert.deepEqual((await tasks(f.config)).map(x => x.trigger.at.slice(11, 19)), ['00:00:00', '12:00:00']);
  f.schedules.bind('owner', owner);
  const listed = await f.call('owner', { action: 'list' }); assert.equal(listed.tasks.length, 2);
  await f.call('owner', { action: 'cancel', id: installed.taskIds[0] });
  await registerTimelySearchPlans(f.schedules, f.config, f.now());
  assert.equal((await tasks(f.config)).length, 2); assert.equal((await tasks(f.config))[0].state, 'cancelled');
  assert.equal(f.native.length, 0);
});

test('a failed or interrupted news occurrence never replays but later daily occurrences continue', async t => {
  const f = await fixture(t); f.schedules.bind('owner', owner);
  await f.call('owner', { action: 'create', title: 'news', prompt: 'timely-search', skill: 'timely-search', trigger: { kind: 'daily', at: '2026-11-13T08:00:00+08:00' } });
  let count = 0;
  f.advance(19 * 3600);
  await f.schedules.tick(async () => { count++; return 'failed-or-uncertain'; });
  await f.schedules.tick(async () => { count++; return 'sent'; }); assert.equal(count, 1);
  assert.equal((await tasks(f.config))[0].lastOutcome, 'failed-or-uncertain');
  await f.schedules.close();
  const file = path.join(f.config.root, 'runtime/schedules.json'), state = await readJson(file);
  state.tasks[0].state = 'running'; await writeJson(file, state);
  const resumed = await createSchedules(f.config, f.settings); t.after(() => resumed.close());
  await resumed.tick(async () => { count++; return 'sent'; }); assert.equal(count, 1);
  f.advance(86400); await resumed.tick(async () => { count++; return 'sent'; }); assert.equal(count, 2);
  assert.equal((await tasks(f.config))[0].state, 'active');
});

test('scheduled skill uses the bot queue and QQ transport, commits only after acknowledged delivery and cannot send after cancellation', async t => {
  const f = await fixture(t); f.schedules.bind('owner', owner);
  const sent = [], committed = [], prepared = [];
  const deliver = createDelivery(f.config, () => assert.fail('Fixed skill must run its host workflow'), { failed: 0, completed: 0 });
  let cancel = false;
  const dispatch = createScheduledDelivery(f.config, { deliver, schedules: f.schedules,
    qq: { sendScheduled: async (message, response) => sent.push({ message, response }) },
    prepareNews: async options => {
      prepared.push(options); assert.ok(options.signal); assert.equal(options.morning, true);
      if (cancel) await f.call('owner', { action: 'cancel', id: (await tasks(f.config)).at(-1).id });
      return { report: 'Timely Search\n1.资讯测试', run: 'fixture', sources: [] };
    }, completeNews: async value => committed.push(value),
  });
  const args = { action: 'create', title: 'news', prompt: 'timely-search', skill: 'timely-search', trigger: { kind: 'daily', at: '2026-11-13T08:00:00+08:00' } };
  await f.call('owner', args); f.advance(19 * 3600); await f.schedules.tick(dispatch);
  assert.equal(sent.length, 1); assert.equal(committed.length, 1); assert.equal(sent[0].message.userId, f.config.ownerQQ);
  await f.schedules.tick(dispatch); assert.equal(prepared.length, 1);
  cancel = true; f.advance(86400); await f.schedules.tick(dispatch);
  assert.equal(sent.length, 1); assert.equal(committed.length, 1);
  assert.equal((await tasks(f.config))[0].state, 'cancelled');
});
