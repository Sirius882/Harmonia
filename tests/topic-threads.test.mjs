import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { CACHE } from '../lib/config.mjs';
import { createGroupTopicSettings, DEFAULT_GROUP_TOPIC_SETTINGS, groupTopicConfig } from '../lib/group-topic-settings.mjs';
import { createTopicManager } from '../lib/topic-threads.mjs';
import { createRouter } from '../brain/unified-router.mjs';
import { buildAgyPrompt } from '../brain/agy-prompt.mjs';
import { createQQ, normalizeQQ } from '../adapters/qq.mjs';
import { createQQHistory } from '../adapters/qq-history.mjs';
import { createPluginAdmin } from '../lib/plugin-admin.mjs';
import { createDelivery } from '../lib/delivery.mjs';
import { createScheduledDelivery } from '../lib/scheduled-delivery.mjs';
import { wakeMessage } from '../lib/wake-turn.mjs';
import { resetContext } from '../lib/reset.mjs';
import { readJson, writeJson } from '../lib/store.mjs';
import { createLivingMemory, livingMemoryActive } from '../lib/livingmemory.mjs';

async function fixture(t, extra = {}) {
  await mkdir(CACHE, { recursive: true });
  const root = await mkdtemp(path.join(CACHE, 'topic-threads-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  await mkdir(path.join(root, 'config'), { recursive: true });
  await writeFile(path.join(root, 'config/PERSONA.md'), 'LILY');
  const config = {
    root,
    cache: path.join(root, '.cache'),
    brain: 'agy',
    ownerQQ: '111111',
    botQQ: '222222',
    ownerWechat: 'owner-wx',
    groups: ['333333', '555555'],
    qqUsers: [],
    wechatUsers: [],
    aliases: [],
    token: 'x'.repeat(48),
    port: 0,
    probability: 0,
    cooldown: 0,
    directCooldown: 0,
    bubbleDelay: 0,
    groupModerationEnabled: false,
    ...extra,
  };
  return config;
}

test('group topic threads isolate interleaved foot-bath hotpot chatter and images from focus topic recall', async t => {
  const config = await fixture(t);
  let now = Date.parse('2026-11-27T13:12:00+08:00');
  const settings = await createGroupTopicSettings(config);
  const topicManager = createTopicManager(config, { settings, now: () => now });
  t.after(() => topicManager.close());

  const pictureHotpot = path.join(config.root, 'hotpot.png');
  const pictureSteamed = path.join(config.root, 'steamed.png');
  await writeFile(pictureHotpot, 'hotpot-img');
  await writeFile(pictureSteamed, 'steamed-img');

  // 1. Lily wakes up in group 333333 and talks about 粉蒸肉和凉虾.
  const wakeOrigin = { channel: 'qq', kind: 'group', groupId: '333333', userId: config.ownerQQ };
  const wakeMsg = wakeMessage({ id: 'wake-1', origin: wakeOrigin, title: '自主醒来', prompt: '说点什么' }, 'run-1', now);
  await topicManager.recordReply(wakeMsg, [
    '周五中午啦，大家午饭吃得怎么样？',
    '刚看到一个昆明早市的视频，里面的粉蒸肉和凉虾看着好香',
  ], { replyIds: ['9001', '9002'], compactLabel: 'QQ 群 333333', at: now });

  // 2. Over the next 21 minutes, group members interleave 足浴火锅 messages and images (unselected chatter).
  now += 5 * 60000;
  await topicManager.observe({
    channel: 'qq', kind: 'group', groupId: '333333', userId: '333333',
    sender: { nickname: '群友甲' }, id: '9010', at: now,
    text: '你们看这个足浴火锅太离谱了',
  });
  now += 15 * 60000;
  await topicManager.observe({
    channel: 'qq', kind: 'group', groupId: '333333', userId: '444444',
    sender: { nickname: '群友乙' }, id: '9011', at: now,
    text: '足浴火锅真的能吃吗，好抽象啊', pictureCount: 1,
  });

  // 3. At +22 minutes, owner asks "看看粉蒸肉和凉虾" (with no image on trigger).
  now += 2 * 60000;
  const trigger = {
    channel: 'qq', kind: 'group', groupId: '333333', userId: config.ownerQQ,
    sender: { nickname: '清欢度Sirius' }, id: '9020', at: now,
    text: '看看粉蒸肉和凉虾 ', commandText: '看看粉蒸肉和凉虾 ', mentioned: true, direct: true,
  };

  const nativeItems = [
    { message_type: 'group', group_id: 333333, message_id: 9001, message_seq: 1, user_id: Number(config.botQQ), time: (now - 22 * 60000) / 1000, message: [{ type: 'text', data: { text: '周五中午啦，大家午饭吃得怎么样？' } }] },
    { message_type: 'group', group_id: 333333, message_id: 9002, message_seq: 2, user_id: Number(config.botQQ), time: (now - 22 * 60000 + 1) / 1000, message: [{ type: 'text', data: { text: '刚看到一个昆明早市的视频，里面的粉蒸肉和凉虾看着好香' } }] },
    { message_type: 'group', group_id: 333333, message_id: 9010, message_seq: 3, user_id: 333333, sender: { nickname: '群友甲' }, time: (now - 17 * 60000) / 1000, message: [{ type: 'text', data: { text: '你们看这个足浴火锅太离谱了' } }] },
    { message_type: 'group', group_id: 333333, message_id: 9011, message_seq: 4, user_id: 444444, sender: { nickname: '群友乙' }, time: (now - 2 * 60000) / 1000, message: [{ type: 'text', data: { text: '足浴火锅真的能吃吗，好抽象啊' } }, { type: 'image', data: { url: 'https://example.com/hotpot.png' } }] },
    { message_type: 'group', group_id: 333333, message_id: 9020, message_seq: 5, user_id: Number(config.ownerQQ), time: now / 1000, message: [{ type: 'text', data: { text: '看看粉蒸肉和凉虾 ' } }] },
  ];

  const readHistory = createQQHistory(config, {
    normalize: (raw, cfg) => normalizeQQ({ ...raw, post_type: 'message', self_id: cfg.botQQ }, cfg),
    call: async () => ({ messages: nativeItems }),
    preparePictures: async msg => msg.imageUrls.map(url => url.includes('hotpot') ? pictureHotpot : pictureSteamed),
    describeImage: async files => (files[0] === pictureSteamed ? '一碗热腾腾的昆明粉蒸肉照片' : '足浴火锅照片'),
  });

  const capturedInputs = [];
  const router = createRouter(config, {
    topicManager,
    topicSettings: settings,
    chatHistory: (msg, opts) => readHistory(msg, opts),
    brain: async input => {
      capturedInputs.push(input);
      return { reply: true, bubbles: ['那是视频里看到的啦'] };
    },
  });

  await router(trigger);
  assert.equal(capturedInputs.length, 1);
  // Hotpot image from unrelated thread T2 must NOT be attached when focus thread is T1!
  assert.deepEqual(capturedInputs[0].images, []);
  assert.match(capturedInputs[0].prompt, /当前焦点话题（本轮回应主线[^]*粉蒸肉和凉虾/);
  assert.match(capturedInputs[0].prompt, /紧邻近景（最近 3 分钟内群里其他话题的旁观消息[^]*足浴火锅/);
  assert.match(capturedInputs[0].prompt, /本群其余活跃\/挂起话题槽[^]*足浴火锅/);

  // Explicit reply without repeating keywords still resolves back to focus thread T1.
  now += 30000;
  await router({
    channel: 'qq', kind: 'group', groupId: '333333', userId: config.ownerQQ,
    sender: { nickname: '清欢度Sirius' }, id: '9021', replyToId: '9002', at: now,
    text: '不是你自己说的吗', commandText: '不是你自己说的吗', mentioned: true, direct: true,
  });
  assert.match(capturedInputs[1].prompt, /当前焦点话题（本轮回应主线[^]*刚看到一个昆明早市的视频/);

  // History photos in focus thread T1 are replaced with inline text descriptions (never re-attached as raw images).
  now += 30000;
  await topicManager.observe({
    channel: 'qq', kind: 'group', groupId: '333333', userId: config.ownerQQ,
    sender: { nickname: '清欢度Sirius' }, id: '9022', replyToId: '9002', at: now,
    text: '这就是粉蒸肉照片', pictureCount: 1,
  });
  nativeItems.push({
    message_type: 'group', group_id: 333333, message_id: 9022, message_seq: 6,
    user_id: Number(config.ownerQQ), time: now / 1000,
    message: [{ type: 'reply', data: { id: 9002 } }, { type: 'text', data: { text: '这就是粉蒸肉照片' } }, { type: 'image', data: { url: 'https://example.com/steamed.png' } }],
  });
  now += 20000;
  await router({
    channel: 'qq', kind: 'group', groupId: '333333', userId: config.ownerQQ,
    sender: { nickname: '清欢度Sirius' }, id: '9023', at: now,
    text: '粉蒸肉照片看着还行吗', commandText: '粉蒸肉照片看着还行吗', mentioned: true, direct: true,
  });
  assert.deepEqual(capturedInputs[2].images, []);
  assert.match(capturedInputs[2].prompt, /清欢度Sirius[^\n]*\n文本：\n  这就是粉蒸肉照片\n  \[图片内容：一碗热腾腾的昆明粉蒸肉照片\]/);

  // Private chat does not use multi-topic group splitting.
  await router({
    channel: 'qq', kind: 'private', userId: config.ownerQQ, id: 'p-1', at: now + 5000,
    text: '私聊一句', commandText: '私聊一句',
  });
  assert.doesNotMatch(capturedInputs.at(-1).prompt, /紧邻近景|本群其余活跃\/挂起话题槽/);
  const inspectedBeforeReset = await topicManager.inspect();
  assert.equal(inspectedBeforeReset.groups.length, 1);

  // Reset clears this group's topic threads without touching other sessions.
  await writeJson(path.join(config.root, 'runtime/topic-threads/qq-group-555555.json'), { version: 1, resetAt: 0, messages: [], threads: [], nextThreadNumber: 1 });
  await resetContext({ channel: 'qq', kind: 'group', groupId: '333333', userId: config.ownerQQ, mentioned: true, commandText: '/reset' }, config);
  assert.equal(await readJson(path.join(config.root, 'runtime/topic-threads/qq-group-333333.json'), null), null);
  assert.ok(await readJson(path.join(config.root, 'runtime/topic-threads/qq-group-555555.json'), null));
});

test('topic settings and console /plugins/api/topics routes validate, persist and clear group threads', async t => {
  const config = await fixture(t);
  const topicSettings = await createGroupTopicSettings(config);
  const topicManager = createTopicManager(config, { settings: topicSettings });
  t.after(() => topicManager.close());
  assert.deepEqual(topicSettings.get(), DEFAULT_GROUP_TOPIC_SETTINGS);
  assert.throws(() => groupTopicConfig({ recencyMinutes: -1 }), /recencyMinutes/);
  assert.throws(() => groupTopicConfig({ unknownField: 1 }), /Invalid group topic field/);

  await topicManager.observe({
    channel: 'qq', kind: 'group', groupId: '333333', userId: '333333', id: 'm1', at: Date.now(), text: '聊聊新版本更新内容',
  });
  let handler;
  const server = createServer((req, res) => void handler(req, res));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  config.port = server.address().port;
  handler = await createPluginAdmin(config, { topicSettings, topicManager, runtimeStatus: () => ({ topics: topicSettings.enabled ? 'ready' : 'disabled' }) });
  const token = (await readFile(path.join(config.root, 'runtime/plugin-admin.token'), 'utf8')).trim();
  const origin = `http://127.0.0.1:${config.port}`;
  const auth = { Authorization: `Bearer ${token}` };

  const initial = await (await fetch(`${origin}/plugins/api/topics`, { headers: auth })).json();
  assert.equal(initial.settings.recencyMinutes, 3);
  assert.equal(initial.groups.length, 1);
  assert.equal(initial.groups[0].groupId, '333333');

  assert.equal((await fetch(`${origin}/plugins/api/topics`, {
    method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ recencyMinutes: 5 }),
  })).status, 403);
  assert.equal((await fetch(`${origin}/plugins/api/topics`, {
    method: 'POST', headers: { ...auth, Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ recencyMinutes: 999 }),
  })).status, 400);

  const saved = await (await fetch(`${origin}/plugins/api/topics`, {
    method: 'POST',
    headers: { ...auth, Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: true, recencyMinutes: 5, recencyMessages: 8, focusMessages: 20, maxThreads: 8, attachFocusImages: false }),
  })).json();
  assert.equal(saved.settings.recencyMinutes, 5);
  assert.equal(saved.settings.attachFocusImages, false);
  assert.equal((await createGroupTopicSettings(config)).get().recencyMinutes, 5);

  const cleared = await (await fetch(`${origin}/plugins/api/topics`, {
    method: 'POST',
    headers: { ...auth, Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'clear', groupId: '333333' }),
  })).json();
  assert.deepEqual(cleared.groups, []);

  assert.throws(() => groupTopicConfig({ privateGapMinutes: 2 }), /privateGapMinutes/);
  await topicManager.recordReply({
    channel: 'qq', kind: 'private', userId: config.ownerQQ, id: 'p-admin-1', at: Date.now(), text: '私聊测试',
  }, ['收到啦'], { replyIds: ['p-admin-r1'] });
  const withPrivate = await (await fetch(`${origin}/plugins/api/topics`, { headers: auth })).json();
  assert.equal(withPrivate.privates.length, 1);
  assert.equal(withPrivate.privates[0].scope, 'owner-private');
  const clearedPrivate = await (await fetch(`${origin}/plugins/api/topics`, {
    method: 'POST',
    headers: { ...auth, Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'clear', scope: 'owner-private' }),
  })).json();
  assert.deepEqual(clearedPrivate.privates, []);
});

test('private chat segments topics by time so yesterday afternoon chatter and photos do not leak into today', async t => {
  const config = await fixture(t);
  let now = Date.now() - 3 * 3600000;
  const yesterdayAfternoon = now - 19 * 3600000;
  const yesterdayNight = now - 11 * 3600000;
  const settings = await createGroupTopicSettings(config);
  const topicManager = createTopicManager(config, { settings, now: () => now });
  t.after(() => topicManager.close());

  const catPicture = path.join(config.root, 'cat.png');
  const deskPicture = path.join(config.root, 'desk.png');
  await writeFile(catPicture, 'cat-img');
  await writeFile(deskPicture, 'desk-img');

  const nativeItems = [
    {
      message_type: 'private', target_id: Number(config.ownerQQ), message_id: 7001, message_seq: 1,
      user_id: Number(config.ownerQQ), time: (yesterdayAfternoon - 5 * 60000) / 1000,
      message: [{ type: 'text', data: { text: '下午在楼下看见一只橘猫，还给它喂了猫粮' } }, { type: 'image', data: { url: 'https://example.com/cat.png' } }],
    },
    {
      message_type: 'private', target_id: Number(config.ownerQQ), message_id: 7002, message_seq: 2,
      user_id: Number(config.botQQ), time: (yesterdayAfternoon - 4 * 60000) / 1000,
      message: [{ type: 'text', data: { text: '哇，橘猫好可爱，它乖乖吃猫粮了吗' } }],
    },
    {
      message_type: 'private', target_id: Number(config.ownerQQ), message_id: 7003, message_seq: 3,
      user_id: Number(config.ownerQQ), time: yesterdayAfternoon / 1000,
      message: [{ type: 'text', data: { text: '吃了好多呢，明天再看看这只小橘猫' } }],
    },
  ];
  // Also seed an ID-less WeChat private message from yesterday night (>60m after afternoon, >60m before today morning).
  await writeJson(path.join(config.root, 'runtime/sessions/owner-private.json'), [
    { role: 'OWNER', channel: 'wechat', userId: config.ownerWechat, text: '微信上说一声晚安', at: yesterdayNight },
  ]);

  const readHistory = createQQHistory(config, {
    normalize: (raw, cfg) => normalizeQQ({ ...raw, post_type: 'message', self_id: cfg.botQQ }, cfg),
    call: async () => ({ messages: nativeItems }),
    preparePictures: async msg => msg.imageUrls.map(url => url.includes('cat') ? catPicture : deskPicture),
    describeImage: async files => (files[0] === catPicture ? '一只在楼下晒太阳的橘猫' : '桌面照片'),
  });

  const recallQueries = [];
  const livingMemory = {
    recall: async query => {
      recallQueries.push(query);
      return { facts: [], todos: [] };
    },
    apply: async () => {},
  };

  const capturedInputs = [];
  const router = createRouter(config, {
    topicManager,
    topicSettings: settings,
    livingMemory,
    chatHistory: (msg, opts) => readHistory(msg, opts),
    brain: async input => {
      capturedInputs.push(input);
      return { reply: true, bubbles: ['早安，今天打算先忙什么呀'] };
    },
  });

  // 1. Today morning (10:30): new topic after overnight gap must NOT pull yesterday's cat or cat photo!
  await router({
    channel: 'qq', kind: 'private', userId: config.ownerQQ,
    sender: { nickname: '清欢度' }, id: '7010', at: now,
    text: '早安，准备写一会儿代码', commandText: '早安，准备写一会儿代码', direct: true,
  });
  assert.equal(capturedInputs.length, 1);
  assert.deepEqual(capturedInputs[0].images, []);
  assert.doesNotMatch(capturedInputs[0].prompt, /橘猫|猫粮|晚安|紧邻近景|本群其余活跃/);
  assert.match(capturedInputs[0].prompt, /当前时段话题\n\n距上一段私聊已有较长间隔/);
  assert.doesNotMatch(recallQueries[0], /橘猫|猫粮|晚安/);
  assert.match(recallQueries[0], /早安，准备写一会儿代码/);

  nativeItems.push(
    { message_type: 'private', target_id: Number(config.ownerQQ), message_id: 7010, message_seq: 4, user_id: Number(config.ownerQQ), time: now / 1000, message: [{ type: 'text', data: { text: '早安，准备写一会儿代码' } }] },
    { message_type: 'private', target_id: Number(config.ownerQQ), message_id: 7011, message_seq: 5, user_id: Number(config.botQQ), time: (now + 1000) / 1000, message: [{ type: 'text', data: { text: '早安，今天打算先忙什么呀' } }] },
  );

  // 2. 20 minutes later (within privateGapMinutes=60): continues THIS morning's thread, still isolated from yesterday's cat.
  now += 20 * 60000;
  await router({
    channel: 'qq', kind: 'private', userId: config.ownerQQ,
    sender: { nickname: '清欢度' }, id: '7012', at: now,
    text: '刚泡了咖啡，桌面收拾好了', commandText: '刚泡了咖啡，桌面收拾好了', direct: true,
  });
  assert.deepEqual(capturedInputs[1].images, []);
  assert.match(capturedInputs[1].prompt, /当前时段话题（本轮私聊连续对话[^]*准备写一会儿代码/);
  assert.doesNotMatch(capturedInputs[1].prompt, /橘猫|猫粮/);

  nativeItems.push(
    { message_type: 'private', target_id: Number(config.ownerQQ), message_id: 7012, message_seq: 6, user_id: Number(config.ownerQQ), time: now / 1000, message: [{ type: 'text', data: { text: '刚泡了咖啡，桌面收拾好了' } }] },
    { message_type: 'private', target_id: Number(config.ownerQQ), message_id: 7013, message_seq: 7, user_id: Number(config.botQQ), time: (now + 1000) / 1000, message: [{ type: 'text', data: { text: '早安，今天打算先忙什么呀' } }] },
  );

  // 3. Explicit quote of yesterday's cat message recalls T1 for that turn & replaces the history photo with text description,
  //    while storing today's new reply in today's time segment so the subsequent message stays in today's segment!
  now += 5 * 60000;
  await router({
    channel: 'qq', kind: 'private', userId: config.ownerQQ,
    sender: { nickname: '清欢度' }, id: '7014', replyToId: '7001', at: now,
    text: '看看昨天那张照片', commandText: '看看昨天那张照片', direct: true,
  });
  assert.deepEqual(capturedInputs[2].images, []);
  assert.match(capturedInputs[2].prompt, /\[图片内容：一只在楼下晒太阳的橘猫\]/);

  nativeItems.push(
    { message_type: 'private', target_id: Number(config.ownerQQ), message_id: 7014, message_seq: 8, user_id: Number(config.ownerQQ), time: now / 1000, message: [{ type: 'reply', data: { id: 7001 } }, { type: 'text', data: { text: '看看昨天那张照片' } }] },
    { message_type: 'private', target_id: Number(config.ownerQQ), message_id: 7015, message_seq: 9, user_id: Number(config.botQQ), time: (now + 1000) / 1000, message: [{ type: 'text', data: { text: '早安，今天打算先忙什么呀' } }] },
  );

  // Next unrelated message 2 minutes later should stay in today's segment, NOT re-attach yesterday's cat photo!
  now += 2 * 60000;
  await router({
    channel: 'qq', kind: 'private', userId: config.ownerQQ,
    sender: { nickname: '清欢度' }, id: '7016', at: now,
    text: '对了午饭想吃面', commandText: '对了午饭想吃面', direct: true,
  });
  assert.deepEqual(capturedInputs[3].images, []);
  assert.doesNotMatch(capturedInputs[3].prompt, /给它喂了猫粮/);

  // 4. Wake turn after a >60 min gap must NOT pull previous segment messages.
  now += 90 * 60000;
  const wakePrivMsg = wakeMessage({ id: 'wake-priv', origin: { channel: 'qq', kind: 'private', userId: config.ownerQQ }, title: '自主醒来', prompt: '自然打个招呼' }, 'run-priv', now);
  await router(wakePrivMsg);
  assert.doesNotMatch(capturedInputs[4].prompt, /橘猫|准备写一会儿代码|午饭想吃面/);
  assert.match(capturedInputs[4].prompt, /距上一段私聊已有较长间隔/);

  // Reset clears owner-private topic threads file cleanly.
  await resetContext({ channel: 'qq', kind: 'private', userId: config.ownerQQ, commandText: '/reset' }, config);
  assert.equal(await readJson(path.join(config.root, 'runtime/topic-threads/owner-private.json'), null), null);
});

test('livingmemory python topic_features produces real Chinese jieba tokens and normalized embeddings when available', async t => {
  const appRoot = fileURLToPath(new URL('..', import.meta.url));
  if (!livingMemoryActive(appRoot)) return;
  const cache = await mkdtemp(path.join(CACHE, 'lm-topic-probe-'));
  const lm = createLivingMemory(appRoot, cache);
  t.after(async () => {
    await lm.close();
    await rm(cache, { recursive: true, force: true, maxRetries: 3 });
  });
  const res = await lm.topicFeatures(['刚看到昆明早市的粉蒸肉和凉虾', '足浴火锅太抽象了']);
  assert.equal(res.items.length, 2);
  assert.ok(res.items[0].embedding.length > 64);
  assert.ok(res.items[0].tokens.includes('粉蒸肉'));
  assert.ok(res.items[0].tokens.includes('凉虾'));
  assert.ok(res.items[1].tokens.includes('火锅'));
});
