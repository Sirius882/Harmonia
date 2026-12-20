import { test } from 'node:test';
import { once } from 'node:events';
import WebSocket from 'ws';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { CACHE, loadConfig } from '../lib/config.mjs';
import { readJson, writeJson, memoryFile, scopeFor } from '../lib/store.mjs';
import { wakeConfig, wakeQuiet, wakeChance } from '../lib/wake-policy.mjs';
import { createWake, matchSharedBiliRecords, extractBiliToolCandidates, filterBiliListOutput, extractSharedKeysFromBubbles } from '../lib/wake.mjs';
import { selectRecentBiliActivity } from '../lib/bilibili-ai-bot.mjs';
import { wakeMessage, isWakeMessage } from '../lib/wake-turn.mjs';
import { scheduledMessage } from '../lib/scheduled-turn.mjs';
import { createRouter } from '../brain/unified-router.mjs';
import { createDelivery } from '../lib/delivery.mjs';
import { createQQ } from '../adapters/qq.mjs';
import { createScheduledDelivery } from '../lib/scheduled-delivery.mjs';

async function fixture(t, extra = {}, start = Date.parse('2026-11-15T04:00:00Z')) {
  await mkdir(CACHE, { recursive: true });
  const root = await mkdtemp(path.join(CACHE, 'wake-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'config'));
  await writeFile(path.join(root, 'config/PERSONA.md'), 'PERSONA_WAKE');
  const config = { ...loadConfig(), root, ownerQQ: '111111', ownerWechat: 'owner-wx', botQQ: '222222', groups: ['333333'], qqUsers: ['444444'], groupModerationEnabled: true };
  const options = { diceBase: 1, diceSlope: 0, ...extra };
  await writeJson(path.join(root, 'config/wake.json'), options);
  let time = start, available = true;
  const settings = { now: () => time, random: () => 0, ready: () => available };
  const wake = await createWake(config, settings);
  t.after(() => wake.close());
  const owner = { channel: 'qq', kind: 'private', userId: config.ownerQQ, id: 'owner', text: 'hello', at: time };
  return { config, wake, owner, settings, options, now: () => time, advance: minutes => time += minutes * 60000,
    offline: () => available = false, online: () => available = true,
    state: () => readJson(path.join(root, 'runtime/wake-state.json')) };
}

test('wake uses Beijing quiet hours including daytime ranges and probability caps', () => {
  const opts = wakeConfig();
  assert.equal(wakeQuiet(opts, Date.parse('2026-11-15T15:00:00Z')), true);
  assert.equal(wakeQuiet(opts, Date.parse('2026-11-15T23:00:00Z')), false);
  assert.equal(wakeQuiet({ ...opts, quietStartHour: 10, quietEndHour: 12 }, Date.parse('2026-11-15T03:00:00Z')), true);
  assert.equal(wakeQuiet({ ...opts, quietStartHour: 7, quietEndHour: 7 }, Date.parse('2026-11-15T16:00:00Z')), false);
  assert.equal(wakeChance(opts, { boredom: 10 }, Date.parse('2026-11-15T23:00:00Z')), 0.9);
  assert.equal(wakeChance(opts, { boredom: 100 }, Date.parse('2026-11-15T04:00:00Z')), 0.75);
  assert.throws(() => wakeConfig({ ownerQQ: 'attacker' })); assert.throws(() => wakeConfig({ maxPrivatePerDay: -1 }));
});

test('disabling wake browsing omits read-only web, Bili and skill tools from createAgyTools', async t => {
  const f = await fixture(t, { allowBrowse: false });
  const { createAgyTools } = await import('../plugins/agy/tools.mjs');
  const provider = await createAgyTools({ root: f.config.root, cache: f.config.cache, env: {} }, { wake: f.wake });
  t.after(() => provider.close());
  const selected = Object.keys(provider.select({ owner: true, kind: 'private', automated: true, autonomous: true, browse: false }));
  assert.deepEqual(selected, ['autonomy']);
});

test('wake is local, bounded, skips offline time and never catches up missed ticks', async t => {
  const f = await fixture(t), tasks = [];
  const execute = async task => { tasks.push(task); return 'silent'; };
  await f.wake.tick(execute); assert.equal(tasks.length, 0);
  f.offline(); f.advance(200); await f.wake.tick(execute); assert.equal((await f.state()).boredom, 0);
  f.online(); f.advance(10); await f.wake.tick(execute); assert.equal(tasks.length, 1);
  assert.equal(tasks[0].origin.userId, f.config.ownerQQ); assert.equal(tasks[0].origin.kind, 'private');
  f.advance(10); await f.wake.tick(execute); assert.equal(tasks.length, 1);
  assert.ok((await f.state()).boredom <= 0.5);
});

test('recent human activity cancels stale sends, is reset on chat, and hard quotas reserve before uncertain effects', async t => {
  const f = await fixture(t, { maxPrivatePerDay: 1 });
  await f.wake.observe(f.owner); f.advance(10);
  await f.wake.tick(() => { throw new Error('too recent'); }); assert.equal((await f.state()).runs.length, 0);
  f.advance(30);
  await f.wake.tick(async (task, runId) => {
    await f.wake.reserveSend(task.id, runId);
    assert.equal((await f.state()).quota.private, 1);
    return 'failed-or-uncertain';
  });
  f.advance(100); await f.wake.tick(() => { throw new Error('quota must stop another send'); });
  assert.equal((await f.state()).runs.length, 1);
  f.advance(1440); await f.wake.tick(async (task, runId) => {
    f.advance(1); await f.wake.observe({ ...f.owner, at: f.now() });
    assert.equal(await f.wake.isRunning(task.id, runId), false);
    await assert.rejects(f.wake.reserveSend(task.id, runId)); return 'silent';
  });
});

test('owner priority survives the lottery, yields to groups between priority attempts, and ends after delivery', async t => {
  const f = await fixture(t, { diceBase: 0.75, minGapMinutes: 10 });
  const random = [0.74, 0.99, 0.74, 0.99];
  const wake = await createWake(f.config, { ...f.settings, random: () => random.shift() });
  t.after(() => wake.close());
  const group = { ...f.owner, kind: 'group', groupId: '333333' };
  await wake.observe(group);
  const runs = [];
  const execute = async (task, runId) => {
    runs.push(task);
    if (task.origin.kind === 'group') {
      f.advance(1); await wake.observe({ ...group, at: f.now() });
      assert.equal(await wake.isRunning(task.id, runId), true);
    }
    if (runs.length === 3) { await wake.reserveSend(task.id, runId); return 'sent'; }
    return 'silent';
  };
  f.advance(10); await wake.tick(execute);
  f.advance(10); await wake.tick(execute);
  f.advance(110); await wake.tick(execute);
  f.advance(10); await wake.tick(execute);
  assert.deepEqual(runs.map(run => run.origin.kind), ['private', 'group', 'private', 'group']);
  assert.match(runs[0].prompt, /默认给主人写一句/);
  assert.match(runs[2].prompt, /默认给主人写一句/);
  assert.doesNotMatch(runs[3].prompt, /今天优先/);
});

test('processing runs survive restart without replay and concurrent checks produce only one task', async t => {
  const f = await fixture(t); f.advance(10);
  let finish, calls = 0;
  const active = f.wake.tick(async () => { calls++; await new Promise(resolve => finish = resolve); return 'silent'; });
  for (let i = 0; i < 100 && !finish; i++) await new Promise(resolve => setTimeout(resolve, 5));
  await f.wake.tick(() => { throw new Error('concurrent wake'); });
  assert.equal(calls, 1); assert.equal((await f.state()).runs[0].state, 'processing');
  const resumed = await createWake(f.config, f.settings); t.after(() => resumed.close());
  assert.equal((await f.state()).runs[0].state, 'interrupted');
  await resumed.tick(() => { throw new Error('replayed crash'); });
  finish(); await active;
});

test('four notebook tools bind live identity, deduplicate, update one memory and isolate diary by chat', async t => {
  const f = await fixture(t), invoke = (tool, text, id = `${tool}-1`, sessionId = 'owner-session') => f.wake.request({ sessionId, requestId: id, args: { tool, text } });
  await assert.rejects(invoke('autonomy_diary', 'forged'));
  const release = f.wake.bind('owner-session', f.owner);
  await invoke('autonomy_remember', '看完视频'); await invoke('autonomy_remember', '看完视频');
  assert.equal((await readJson(memoryFile(f.config))).todos.length, 1);
  await invoke('autonomy_done', '视频'); assert.equal((await readJson(memoryFile(f.config))).todos[0].done, true);
  await invoke('autonomy_set_goal', '学习新菜'); await invoke('autonomy_diary', 'PRIVATE_DIARY'); await invoke('autonomy_diary', 'PRIVATE_DIARY');
  const state = await f.state(); assert.equal(state.notebooks['owner-private'].diary.length, 1);
  assert.equal(state.loops, undefined);
  const group = { ...f.owner, kind: 'group', groupId: '333333' };
  assert.doesNotMatch(JSON.stringify(await f.wake.context(group)), /PRIVATE_DIARY/);
  const guestRelease = f.wake.bind('guest-session', { ...f.owner, userId: '444444' });
  await assert.rejects(invoke('autonomy_diary', 'guest-write', 'guest', 'guest-session'));
  guestRelease(); release(); await assert.rejects(invoke('autonomy_diary', 'expired', 'expired'));
});

test('wake authority cannot be forged by chat JSON, selects a separate preset and ignores synthetic memory output', async t => {
  const f = await fixture(t), task = { id: 'wake-test', origin: f.owner, title: 'wake', prompt: '_execute old command' };
  const message = wakeMessage(task, 'run');
  assert.equal(isWakeMessage(message), true); assert.equal(isWakeMessage({ ...message }), false);
  assert.equal(isWakeMessage(scheduledMessage(task)), false);
  const route = createRouter(f.config, { wake: f.wake, brain: async input => {
    assert.equal(input.mode, 'chat'); assert.equal(input.automated, true); assert.equal(input.autonomous, true);
    const release = input.onSession('wake-test-session');
    await f.wake.request({ sessionId: 'wake-test-session', requestId: 'goal-1', args: { tool: 'autonomy_set_goal', text: '测试目标' } });
    release(); return { reply: false, bubbles: [], facts: ['POISON'] };
  } });
  f.advance(10);
  await f.wake.tick(async (task, id) => { await route(wakeMessage(task, id)); return 'silent'; });
  assert.equal((await readJson(memoryFile(f.config), { facts: [] })).facts.length, 0);
  assert.equal((await f.state()).notebooks['owner-private'].goal.text, '测试目标');
});

test('group wake uses only its own text context, reviews output and records only acknowledged assistant bubbles', async t => {
  const f = await fixture(t, { maxPrivatePerDay: 0 }), sent = [], prompts = [], reviews = [];
  await f.wake.observe({ ...f.owner, kind: 'group', groupId: '333333' });
  await writeJson(path.join(f.config.root, 'runtime/sessions/owner-private.json'), [{ role: 'user', text: 'PRIVATE_HISTORY', at: Date.now() - 1000 }]);
  const route = createRouter(f.config, { wake: f.wake, brain: async input => { prompts.push(input); return { reply: true, bubbles: ['聊聊游戏吧'] }; } });
  const deliver = createDelivery(f.config, route, { completed: 0, failed: 0 }, { review: async () => ({ approved: true }) });
  const qq = { reviewHistory: async () => [{ userId: '555555', text: 'GROUP_CONTEXT', at: Date.now() - 1000 }],
    sendScheduled: async (message, response) => { sent.push({ message, response }); return { messageIds: ['ack'] }; } };
  // Use wall time for bridge freshness while scheduler retains deterministic future ticks.
  const execute = createScheduledDelivery(f.config, { deliver, schedules: f.wake, qq, messageFactory: wakeMessage,
    review: async message => { reviews.push(message); return { approved: true }; } });
  f.advance(10); await f.wake.tick(execute);
  assert.equal(sent.length, 1); assert.equal(sent[0].message.groupId, '333333');
  assert.match(prompts[0].prompt, /GROUP_CONTEXT/); assert.doesNotMatch(prompts[0].prompt, /PRIVATE_HISTORY/);
  assert.equal(reviews[0].userId, 'scheduled-output');
  assert.equal((await f.state()).quota.group, 1);
  const history = await readJson(path.join(f.config.root, 'runtime/sessions/qq-group-333333.json'));
  assert.deepEqual(history.map(row => row.role), ['assistant']);
  assert.equal((await f.state()).runs[0].state, 'sent');
});

test('reset and disabled config cancel future wake effects', async t => {
  const f = await fixture(t); f.advance(10);
  await f.wake.tick(async (task, id) => {
    await writeJson(path.join(f.config.root, 'runtime/context-resets.json'), { 'owner-private': f.now() });
    assert.equal(await f.wake.isRunning(task.id, id), false);
    return 'silent';
  });
  await writeJson(path.join(f.config.root, 'config/wake.json'), { ...f.options, enabled: false });
  f.advance(60); await f.wake.tick(() => { throw new Error('disabled wake ran'); });
  assert.equal((await f.state()).runs.length, 1);
});

test('removed group permission and rejected group output never consume delivery quota', async t => {
  const f = await fixture(t, { maxPrivatePerDay: 0 });
  await f.wake.observe({ ...f.owner, kind: 'group', groupId: '333333' });
  const route = createRouter(f.config, { brain: async () => ({ reply: true, bubbles: ['群聊候选'] }) });
  const deliver = createDelivery(f.config, route, { completed: 0, failed: 0 }, { review: async () => ({ approved: true }) });
  const qq = { reviewHistory: async () => [{ text: '本群文字', at: Date.now() - 1000 }], sendScheduled: () => { throw new Error('rejected candidate sent'); } };
  const execute = createScheduledDelivery(f.config, { deliver, schedules: f.wake, qq, messageFactory: wakeMessage, review: async () => ({ approved: false }) });
  f.advance(10); await f.wake.tick(execute);
  assert.equal((await f.state()).runs[0].state, 'blocked'); assert.equal((await f.state()).quota.group, 0);
  f.advance(60); await f.wake.tick(async (task, id) => {
    f.config.groups = []; assert.equal(await f.wake.isRunning(task.id, id), false);
    await assert.rejects(f.wake.reserveSend(task.id, id)); return 'silent';
  });
});

test('priority owner opener reaches the QQ transport and consumes quota after reservation', async t => {
  const f = await fixture(t, { diceBase: 0, diceSlope: 0 });
  const route = createRouter(f.config, { brain: async ({ prompt, automated, autonomous }) => {
    assert.ok(automated && autonomous);
    assert.match(prompt, /默认给主人写一句/);
    assert.doesNotMatch(prompt, /未直接点名时可 reply=false/);
    return { reply: true, bubbles: ['嗨，刚想起你。'] };
  } });
  const deliver = createDelivery(f.config, route, { completed: 0, failed: 0 });
  const qq = { sendScheduled: async (message, response) => {
    assert.deepEqual([message.kind, message.userId], ['private', f.config.ownerQQ]);
    assert.deepEqual(response.bubbles, ['嗨，刚想起你']);
    assert.equal((await f.state()).quota.private, 1);
    return { messageIds: ['fixture-ack'] };
  } };
  const execute = createScheduledDelivery(f.config, { deliver, schedules: f.wake, qq, messageFactory: wakeMessage });
  f.advance(10); await f.wake.tick(execute);
  assert.equal((await f.state()).runs.at(-1).state, 'sent');
  const history = await readJson(path.join(f.config.root, 'runtime/sessions/owner-private.json'));
  assert.deepEqual(history.map(row => row.text), ['嗨，刚想起你']);
});

test('an uncertain real transport keeps its reserved quota and never retries the occurrence', async t => {
  const f = await fixture(t, { maxPrivatePerDay: 1 }); let calls = 0;
  const deliver = createDelivery(f.config, async () => ({ bubbles: ['主动聊一句'] }), { completed: 0, failed: 0 });
  const qq = { sendScheduled: async (_message, response) => {
    assert.deepEqual(response.bubbles, ['主动聊一句']);
    assert.equal((await f.state()).quota.private, 1);
    calls++;
    throw new Error('ack lost');
  } };
  const execute = createScheduledDelivery(f.config, { deliver, schedules: f.wake, qq, messageFactory: wakeMessage });
  f.advance(10); await f.wake.tick(execute); f.advance(60); await f.wake.tick(execute);
  assert.equal(calls, 1); assert.equal((await f.state()).quota.private, 1);
  assert.equal((await f.state()).runs[0].state, 'failed-or-uncertain');
  assert.equal(await readJson(path.join(f.config.root, 'runtime/sessions/owner-private.json'), null), null);
});


test('QQ friends have independent wake cooldowns, quotas and activity protection across restarts', async t => {
  const f = await fixture(t, { maxPrivatePerDay: 1, allowGroup: false });
  const contacts = new Map([['444444', {}], ['555555', {}], ['666666', {}]]);
  const settings = { ...f.settings, friends: async () => contacts };
  const wake = await createWake(f.config, settings);
  t.after(() => wake.close());
  const attempts = [];
  const execute = async (task, id) => {
    attempts.push(task.origin.userId);
    if (attempts.length === 2) return 'silent';
    await wake.reserveSend(task.id, id);
    return 'sent';
  };
  f.advance(10); await wake.tick(execute);
  f.advance(10); await wake.tick(execute);
  f.advance(10);
  await wake.observe({ ...f.owner, userId: '666666', at: f.now() });
  await wake.tick(execute);
  const state = await f.state();
  assert.deepEqual(attempts, [f.config.ownerQQ, '444444', '555555']);
  assert.equal(state.quota.private, 1);
  assert.deepEqual(state.quota.friends, { '555555': 1 });
  const resumed = await createWake(f.config, settings);
  t.after(() => resumed.close());
  f.advance(10); await resumed.tick(async task => { attempts.push(task.origin.userId); return 'silent'; });
  assert.equal(attempts.length, 3);
  f.advance(10); await resumed.tick(async task => { attempts.push(task.origin.userId); return 'silent'; });
  assert.equal(attempts.at(-1), '666666');
  f.advance(10); await resumed.tick(async task => { attempts.push(task.origin.userId); return 'silent'; });
  assert.equal(attempts.at(-1), '444444');
});

test('friend wake uses the verified QQ roster and contact context, and cancels if friendship is removed', async t => {
  const f = await fixture(t, { allowGroup: false, quietStartHour: 0, quietEndHour: 0 }, Date.now() - 30 * 60000);
  const config = { ...f.config, brain: 'dsh', port: 0, token: 'x'.repeat(64), bubbleDelay: 0 };
  const friend = { ...f.owner, userId: '444444', sender: { nickname: '好友甲' }, text: '我去年第一次做陶艺' };
  const scope = scopeFor(friend, config);
  await writeJson(path.join(config.root, 'runtime/sessions/owner-private.json'), [{ role: 'OWNER', text: '主人私聊原文', at: Date.now() }]);
  const writes = [], queries = [], sent = [];
  const livingMemory = { recall: async query => { queries.push(query); return { facts: [], todos: [] }; }, apply: async value => writes.push(value) };
  const wake = await createWake(config, { ...f.settings, livingMemory, friends: () => qq.wakeFriends() });
  t.after(() => wake.close());
  let turn;
  const route = createRouter(config, { wake, livingMemory, brain: async input => {
    turn = input;
    if (!input.autonomous) return { reply: false, bubbles: [], facts: ['好友甲说去年第一次做陶艺。'] };
    const release = input.onSession('friend-wake');
    try {
      await assert.rejects(wake.request({ sessionId: 'friend-wake', requestId: 'autonomy_diary', args: { tool: 'autonomy_diary', text: 'private' } }));
    } finally { release(); }
    return { reply: true, bubbles: ['最近做陶艺顺利吗？'] };
  } });
  const qq = createQQ(config, () => {});
  t.after(() => qq.close());
  const address = await qq.start();
  const client = new WebSocket(`ws://127.0.0.1:${address.port}/ws`, { headers: { Authorization: `Bearer ${config.token}`, 'X-Self-ID': config.botQQ } });
  t.after(() => client.terminate());
  await once(client, 'open');
  let roster = [{ user_id: config.botQQ }, { user_id: Number(friend.userId), nickname: '好友甲', remark: '私有备注' }];
  client.on('message', raw => {
    const { action, params, echo } = JSON.parse(raw);
    if (action !== 'get_friends_with_category') sent.push({ action, ...params });
    client.send(JSON.stringify({ echo, status: 'ok', retcode: 0, data: action === 'get_friends_with_category' ? [{ buddyList: roster }] : { message_id: 1 } }));
  });
  await route(friend);
  assert.equal(writes[0].facts[0].source.userId, friend.userId);
  assert.equal(writes[0].facts[0].text, '好友甲说去年第一次做陶艺。');
  assert.match(turn.prompt, /不能套给这位联系人/);
  const execute = createScheduledDelivery(config, { deliver: createDelivery(config, route, { completed: 0, failed: 0 }), schedules: wake, qq, messageFactory: wakeMessage });
  f.advance(30);
  await wake.observe({ ...f.owner, at: f.now() });
  await wake.tick(execute);
  assert.equal(turn.scope, scope);
  assert.equal(turn.owner, false);
  assert.equal(turn.autonomous, true);
  assert.match(turn.prompt, /不能套给这位联系人/);
  assert.doesNotMatch(turn.prompt, /主人私聊原文|私有备注|本轮许可悄悄创作/);
  assert.match(queries.at(-1), /好友甲[\s\S]*第一次做陶艺/);
  assert.doesNotMatch(queries.at(-1), /自主醒来|主人私聊原文/);
  assert.equal(writes.length, 1);
  assert.deepEqual(sent, [{ action: 'send_private_msg', user_id: Number(friend.userId), message: [{ type: 'text', data: { text: '最近做陶艺顺利吗？' } }] }]);
  f.advance(40);
  await wake.observe({ ...f.owner, at: f.now() });
  await wake.tick(async (task, id) => { roster = []; return execute(task, id); });
  assert.equal(sent.length, 1);
  const state = await f.state();
  assert.equal(state.runs.at(-1).state, 'cancelled');
  assert.equal(state.runs[0].reserved, true);
  assert.equal(state.runs.at(-1).reserved, undefined);
});

test('scheduled wake strips trailing Chinese period before QQ delivery', async t => {
  const f = await fixture(t, { diceBase: 0, diceSlope: 0 });
  const deliver = createDelivery(f.config, async () => ({ bubbles: ['早安，睡得好吗。'] }), { completed: 0, failed: 0 });
  const sent = [];
  const qq = { sendScheduled: async (_message, response) => {
    sent.push({ bubbles: response.bubbles });
    return { messageIds: ['wake-ack'] };
  } };
  const execute = createScheduledDelivery(f.config, { deliver, schedules: f.wake, qq, messageFactory: wakeMessage });
  f.advance(10);
  await f.wake.tick(execute);
  assert.deepEqual(sent[0].bubbles, ['早安，睡得好吗']);
});

test('selectRecentBiliActivity includes proactive pool/search/follow/bangumi/dynamic records, strips private tags, and caps at 2 unshared items', () => {
  const now = Date.parse('2026-12-01T14:00:00Z');
  const facts = [
    {
      id: 10, at: '2026-12-01T10:00:00Z',
      text: '[2026-12-01 18:00] 我看了视频《手工榫卯基础教学》(UP主:杭州壹木工坊) 评分:8/10 感想:顺着木纹凿才不会崩裂 | 觉得不错，已通过QQ私信分享给主人 | 兴趣信号:like:手工榫卯 | 可继续搜索:手工榫卯',
      bili: { memory_type: 'video', source: 'search', scope: 'proactive', bvid: 'BV1AAAA1111', video_title: '手工榫卯基础教学', owner_name: '杭州壹木工坊', analysis_basis: 'subtitle', content_analyzed: true },
    },
    {
      id: 11, at: '2026-12-01T11:00:00Z',
      text: '[2026-12-01 19:00] 我看了视频《我花了半年时间给猫做了个房子》(UP主:爱鼓捣的邢志磊) 感想:三岁儿子钻进猫房子参观',
      bili: { memory_type: 'video', source: 'pool', scope: 'proactive', bvid: 'BV1BBBB2222', video_title: '我花了半年时间给猫做了个房子', owner_name: '爱鼓捣的邢志磊', analysis_basis: 'asr', content_analyzed: true },
    },
    {
      id: 12, at: '2026-12-01T12:00:00Z',
      text: '[2026-12-01 20:00] 我看了番剧《葬送的芙莉莲》第3话 感想:师徒斗嘴很温暖',
      bili: { memory_type: 'bangumi', source: 'bangumi', season_id: '456', ep_id: '789', season_title: '葬送的芙莉莲' },
    },
    {
      id: 13, at: '2026-12-01T12:30:00Z',
      text: '[2026-12-01 20:30] 刷到关注的某UP发了动态：新摄影棚终于搭好了',
      bili: { memory_type: 'dynamic', thread_id: 'dynamic_watch:999', dynamic_id: '999', up_name: '某UP' },
    },
    {
      id: 14, at: '2026-12-01T13:00:00Z',
      text: '[2026-12-01 21:00] 别人让我看的视频《仅被动工具看》',
      bili: { memory_type: 'video', source: 'tool_watch', bvid: 'BV1TOOL3333', analysis_basis: 'subtitle', content_analyzed: true },
    },
    {
      id: 15, at: '2026-12-01T13:10:00Z',
      text: '[2026-12-01 21:10] 仅元数据失败记录',
      bili: { memory_type: 'video', source: 'follow', bvid: 'BV1META4444', analysis_basis: 'metadata', content_analyzed: false },
    },
    {
      id: 17, at: '2026-12-01T13:15:00Z',
      text: '[2026-12-01 21:15] 空分析依据记录',
      bili: { memory_type: 'video', source: 'follow', bvid: 'BV1EMPTY666', analysis_basis: '', content_analyzed: true },
    },
    {
      id: 16, at: '2026-11-27T10:00:00Z',
      text: '[2026-11-27 18:00] 超过72小时的旧视频',
      bili: { memory_type: 'video', source: 'follow', bvid: 'BV1OLD55555', analysis_basis: 'subtitle', content_analyzed: true },
    },
  ];
  const firstTwo = selectRecentBiliActivity(facts, now);
  assert.deepEqual(firstTwo.map(item => item.key), ['dynamic:999', 'bangumi:456:789']);
  const nextTwo = selectRecentBiliActivity(facts, now, { excludeKeys: new Set(['dynamic:999', 'bangumi:456:789']) });
  assert.deepEqual(nextTwo.map(item => item.key), ['video:BV1BBBB2222', 'video:BV1AAAA1111']);
  assert.doesNotMatch(nextTwo[1].text, /觉得不错|兴趣信号|可继续搜索/);
});

test('wake shares unshared B站 watch records across owner, friend and group, deduplicates shared ones, and encourages browsing when none remain', async t => {
  const start = Date.now();
  const f = await fixture(t, { minGapMinutes: 10, minSilenceMinutes: 15, maxPrivatePerDay: 1, quietStartHour: 0, quietEndHour: 0 }, start);
  const facts = [
    {
      id: 80, at: new Date(start - 30 * 60000).toISOString(),
      text: '[2026-12-01 20:00] 我看了视频《手工榫卯基础教学》(UP主:杭州壹木工坊) 评分:8/10 感想:顺着木纹从另一侧对凿很稳',
      bili: { memory_type: 'video', source: 'search', scope: 'proactive', bvid: 'BV1sM4m167r6', video_title: '手工榫卯基础教学', owner_name: '杭州壹木工坊', analysis_basis: 'subtitle', content_analyzed: true },
    },
    {
      id: 84, at: new Date(start - 20 * 60000).toISOString(),
      text: '[2026-12-01 20:18] 我看了视频《我花了半年时间给猫做了个房子》(UP主:爱鼓捣的邢志磊) 评分:8.2/10 感想:三岁的儿子爬进猫房子参观，把木工和电焊都学了一遍',
      bili: { memory_type: 'video', source: 'pool', scope: 'proactive', bvid: 'BV1614y197xJ', video_title: '我花了半年时间给猫做了个房子', owner_name: '爱鼓捣的邢志磊', analysis_basis: 'subtitle', content_analyzed: true },
    },
    {
      id: 85, at: new Date(start - 10 * 60000).toISOString(),
      text: '[2026-12-01 20:20] 我看了视频《学佛就是为了解脱》(UP主:王德峰) 评分:7.5/10 感想:安安静静把眼前的日子过好就够了',
      bili: { memory_type: 'video', source: 'follow', scope: 'proactive', bvid: 'BV1wm18zQEFQ', video_title: '学佛就是为了解脱', owner_name: '王德峰', analysis_basis: 'subtitle', content_analyzed: true },
    },
  ];
  const friendsMap = new Map([['444444', { nickname: '好友甲' }]]);
  let pick = 0;
  const wake = await createWake(f.config, {
    ...f.settings,
    random: () => pick,
    friends: async () => friendsMap,
    biliActivity: async (at, opts) => selectRecentBiliActivity(facts, at, opts),
  });
  t.after(() => wake.close());

  const prompts = [];
  const origins = [];
  let nextReply = { reply: true, bubbles: ['刚看到一个博主花半年学木工电焊给猫搭了个房子，连小孩子都钻进去参观了'] };
  const route = createRouter(f.config, {
    wake,
    brain: async input => { prompts.push(input.prompt); origins.push(input.scope); return nextReply; },
  });
  const deliver = createDelivery(f.config, route, { completed: 0, failed: 0 }, { review: async () => ({ approved: true }) });
  let reviewApproved = true;
  let sendFails = false;
  const qq = {
    reviewHistory: async () => [{ userId: '555555', text: '群里刚聊完晚饭', at: Date.now() - 1000 }],
    sendScheduled: async () => {
      if (sendFails) throw new Error('network error');
      return { messageIds: ['msg-ack'] };
    },
  };
  const execute = createScheduledDelivery(f.config, {
    deliver, schedules: wake, qq, messageFactory: wakeMessage,
    review: async () => ({ approved: reviewApproved }),
  });

  // 1. Owner priority wake sees newest two records (85, 84) and shares 84 (paraphrased without title/UP).
  f.advance(10);
  await wake.tick(execute);
  assert.equal(origins[0], 'owner-private');
  assert.match(prompts[0], /王德峰/);
  assert.match(prompts[0], /给猫做了个房子/);
  assert.match(prompts[0], /不要用「早安\/下午好/);
  assert.equal(Object.hasOwn((await f.state()).sharedBili, 'video:BV1614y197xJ'), true);
  assert.equal(Object.hasOwn((await f.state()).sharedBili, 'video:BV1wm18zQEFQ'), false);

  // 2. Group wake (owner hit daily limit=1, group observed) skips already-shared 84, sees 85 + 80.
  await wake.observe({ channel: 'qq', kind: 'group', groupId: '333333', userId: f.config.ownerQQ, at: f.now() });
  // Silent run does NOT mark either record as shared.
  nextReply = { reply: false, bubbles: [] };
  f.advance(10);
  await wake.tick(execute);
  assert.equal(origins[1], 'qq-group-333333');
  assert.doesNotMatch(prompts[1], /给猫做了个房子/);
  assert.match(prompts[1], /王德峰/);
  assert.match(prompts[1], /手工榫卯/);
  assert.equal(Object.keys((await f.state()).sharedBili).length, 1);

  // 3. Blocked (group moderation) and failed-or-uncertain runs do NOT mark records as shared.
  reviewApproved = false;
  nextReply = { reply: true, bubbles: ['刚听王德峰讲人生意义'] };
  f.advance(10);
  await wake.tick(execute);
  assert.equal(origins[2], 'qq-group-333333');
  assert.equal(Object.keys((await f.state()).sharedBili).length, 1);

  reviewApproved = true;
  sendFails = true;
  f.advance(10);
  await wake.tick(execute);
  assert.equal(origins[3], 'qq-group-333333');
  assert.equal(Object.keys((await f.state()).sharedBili).length, 1);

  // 4. Successful group send marks 85; then friend wake sees only remaining 80 and shares it.
  sendFails = false;
  f.advance(10);
  await wake.tick(execute);
  assert.equal(origins[4], 'qq-group-333333');
  assert.equal(Object.hasOwn((await f.state()).sharedBili, 'video:BV1wm18zQEFQ'), true);

  pick = 0.6;
  nextReply = { reply: true, bubbles: ['刚才看到杭州壹木工坊教做榫卯'] };
  f.advance(20);
  await wake.tick(execute);
  assert.equal(origins[5], 'qq-private-343434343434');
  assert.match(prompts[5], /手工榫卯/);
  assert.doesNotMatch(prompts[5], /王德峰|给猫做了个房子/);
  assert.equal(Object.hasOwn((await f.state()).sharedBili, 'video:BV1sM4m167r6'), true);

  // 5. All records shared -> next wake prompt instructs to browse B站 with bili_watch instead of formulaic greetings.
  pick = 0;
  nextReply = { reply: false, bubbles: [] };
  f.advance(20);
  await wake.tick(execute);
  assert.match(prompts[6], /眼下没有未分享的近期 B 站观看记录/);
  assert.match(prompts[6], /bili_watch/);

  assert.deepEqual(matchSharedBiliRecords(['早安，最近过得怎么样'], [{ key: 'video:BV1', title: '测试视频', text: '内容' }]), []);
});

test('wake tracks and filters videos discovered via bili_watch and direct BV links across targets', async t => {
  const f = await fixture(t, { maxPrivatePerDay: 3, minGapMinutes: 10, minSilenceMinutes: 10, quietStartHour: 0, quietEndHour: 0 }, Date.now());
  const friendsMap = new Map([['444444', { nickname: '好友甲' }]]);
  let pick = 0;
  const wake = await createWake(f.config, { ...f.settings, random: () => pick, friends: async () => friendsMap });
  t.after(() => wake.close());

  const hotOutput = [
    '综合热门榜 前 2 条（按热度排，不是纯播放量）',
    '  BV1Mr1ezGEva  144.7万播放  3:40  2026-12-01  《我乘着风飞过来》素不相识的网友一人一句',
    '           UP 别叫我虚哥up',
    '  BV1q91DzMEDw  207.3万播放  43:21  2026-11-30  当灭世灾异降临修仙世界，文明会如何发展？（1）',
    '           UP 末影大黑',
    '',
    '挑中哪个就 view / text / comments 它。',
  ].join('\n');
  const viewOutput = [
    '视频: 《我乘着风飞过来》素不相识的网友一人一句',
    'UP: 别叫我虚哥up (mid 382215391)  时长 3m40s  播放 1448329  评论 4303',
    'aid=117710809734696 cid=44077418578',
  ].join('\n');

  const toolOutputs = [];
  const prompts = [];
  let turnBehavior = 'share-hot-first';
  const route = createRouter(f.config, {
    wake,
    brain: async input => {
      prompts.push(input.prompt);
      const sessionId = 'wake-session-' + prompts.length;
      const release = input.onSession?.(sessionId);
      try {
        if (turnBehavior === 'share-hot-first') {
          toolOutputs.push(wake.observeBiliWatch(sessionId, { command: 'hot' }, hotOutput));
          assert.equal(wake.filterBiliWatch(sessionId, { command: 'view', bv: 'BV1Mr1ezGEva' }), null);
          toolOutputs.push(wake.observeBiliWatch(sessionId, { command: 'view', bv: 'BV1Mr1ezGEva' }, viewOutput));
          return { reply: true, bubbles: ['刚在B站刷到一个叫《我乘着风飞过来》的视频', '好多素不相识的网友一人一句接力唱完一首歌，听起来还挺暖和的'] };
        }
        if (turnBehavior === 'friend-after-share') {
          toolOutputs.push(wake.observeBiliWatch(sessionId, { command: 'hot' }, hotOutput));
          const blocked = wake.filterBiliWatch(sessionId, { command: 'view', bv: 'BV1Mr1ezGEva' });
          assert.equal(blocked?.blocked, true);
          return { reply: false, bubbles: [] };
        }
        if (turnBehavior === 'direct-bv-link') {
          return { reply: true, bubbles: ['刚看到个有意思的修仙设定视频 https://www.bilibili.com/video/BV1q91DzMEDw'] };
        }
        if (turnBehavior === 'all-skipped') {
          toolOutputs.push(wake.observeBiliWatch(sessionId, { command: 'hot' }, hotOutput));
          return { reply: false, bubbles: [] };
        }
      } finally {
        release?.();
      }
      return { reply: false, bubbles: [] };
    },
  });
  const deliver = createDelivery(f.config, route, { completed: 0, failed: 0 }, { review: async () => ({ approved: true }) });
  const qq = {
    reviewHistory: async () => [],
    sendScheduled: async () => ({ messageIds: ['msg-1'] }),
  };
  const execute = createScheduledDelivery(f.config, { deliver, schedules: wake, qq, messageFactory: wakeMessage });

  // 1. Owner wake browses hot + views BV1Mr1ezGEva, then shares only by inner title without BV/UP.
  f.advance(10);
  await wake.tick(execute);
  assert.equal(Object.hasOwn((await f.state()).sharedBili, 'video:BV1Mr1ezGEva'), true);
  assert.equal(Object.hasOwn((await f.state()).sharedBili, 'video:BV1q91DzMEDw'), false);

  // 2. Friend wake sees BV1Mr1ezGEva excluded in prompt, stripped from hot output, and blocked on view.
  pick = 0.6;
  turnBehavior = 'friend-after-share';
  f.advance(15);
  await wake.tick(execute);
  assert.match(prompts[1], /BV1Mr1ezGEva/);
  assert.doesNotMatch(toolOutputs[2], /BV1Mr1ezGEva/);
  assert.match(toolOutputs[2], /BV1q91DzMEDw/);
  assert.match(toolOutputs[2], /已略过 1 条近期已分享过的视频/);
  assert.equal(Object.keys((await f.state()).sharedBili).length, 1);

  // 3. Direct BV URL in sent bubble (even without bili_watch observation) is recorded in sharedBili.
  turnBehavior = 'direct-bv-link';
  f.advance(15);
  await wake.tick(execute);
  assert.equal(Object.hasOwn((await f.state()).sharedBili, 'video:BV1q91DzMEDw'), true);

  // 4. When all hot videos are already shared, hot filter instructs to search or stay silent.
  pick = 0;
  turnBehavior = 'all-skipped';
  f.advance(20);
  await wake.tick(execute);
  assert.match(toolOutputs[3], /均已主动分享过/);

  // 5. Normal chat session is never filtered or blocked by wake bili_watch helpers.
  const chatRelease = wake.bind('normal-chat-session', f.owner);
  try {
    assert.equal(wake.filterBiliWatch('normal-chat-session', { command: 'view', bv: 'BV1Mr1ezGEva' }), null);
    assert.equal(wake.observeBiliWatch('normal-chat-session', { command: 'hot' }, hotOutput), hotOutput);
  } finally {
    chatRelease();
  }

  // 6. Prior assistant share in the current chat's session history also filters hot for that target only.
  await writeJson(path.join(f.config.root, 'runtime/sessions/owner-private.json'), [
    { role: 'assistant', text: '刚才在B站刷到一个叫《西班牙蜘蛛歌》的视频', at: f.now() - 120 * 60000 },
  ]);
  const f2 = await fixture(t, { maxPrivatePerDay: 3, minGapMinutes: 10, minSilenceMinutes: 10 }, f.now());
  await writeJson(path.join(f2.config.root, 'runtime/sessions/owner-private.json'), [
    { role: 'assistant', text: '刚才在B站刷到一个叫《西班牙蜘蛛歌》的视频', at: f2.now() - 120 * 60000 },
  ]);
  const spiderHot = [
    '综合热门榜 前 2 条（按热度排，不是纯播放量）',
    '  BV1Ha1gzcEti  120.0万播放  2:10  2026-12-02  学玩这首《西班牙蜘蛛歌》，超越1225%的西语人',
    '           UP 某某UP',
    '  BV1AbCdEfGhI  80.0万播放  4:00  2026-12-02  完全没聊过的视频',
    '           UP 测试UP',
  ].join('\n');
  let filteredSpider = '';
  f2.advance(10);
  await f2.wake.tick(async (task, runId) => {
    const msg = wakeMessage(task, runId, f2.now());
    const rel = f2.wake.bind('s-hist', msg);
    try {
      filteredSpider = f2.wake.observeBiliWatch('s-hist', { command: 'hot' }, spiderHot);
    } finally { rel(); }
    return 'silent';
  });
  assert.doesNotMatch(filteredSpider, /BV1Ha1gzcEti/);
  assert.match(filteredSpider, /BV1AbCdEfGhI/);

  // Helper unit checks
  assert.equal(extractBiliToolCandidates({ command: 'hot' }, hotOutput).length, 2);
  assert.deepEqual(extractSharedKeysFromBubbles(['看这个 https://www.bilibili.com/bangumi/play/ss12345']), ['bangumi:12345:']);
  assert.match(filterBiliListOutput('hot', hotOutput, new Set(['video:BV1Mr1ezGEva'])), /BV1q91DzMEDw/);
});
