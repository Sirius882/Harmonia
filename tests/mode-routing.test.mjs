import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { CACHE } from '../lib/config.mjs';
import { modeFor, hasWorkPrefix } from '../lib/store.mjs';
import { normalizeQQ, shouldRespond } from '../adapters/qq.mjs';
import { normalizeWechat } from '../adapters/wechat.mjs';
import { createRouter } from '../brain/unified-router.mjs';
import { canReset } from '../lib/reset.mjs';

const config = { ownerQQ: '111111', ownerWechat: 'owner-wx', botQQ: '222222', groups: ['333333'], qqUsers: ['444444'], wechatUsers: ['guest'], aliases: [], probability: 0, cooldown: 90000 };
const owner = { channel: 'qq', kind: 'private', userId: config.ownerQQ, text: '_任务', commandText: '_任务' };

test('only this verified owner message with a single literal underscore can enter work mode', () => {
  assert.equal(modeFor(owner, config), 'work');
  assert.equal(modeFor({ ...owner, kind: 'group', groupId: '333333' }, config), 'work');
  for (const message of [
    { ...owner, commandText: '普通聊天' }, { ...owner, commandText: '__双下划线' },
    { ...owner, commandText: '引用：_任务' }, { ...owner, commandText: '' },
    { ...owner, commandText: undefined }, { ...owner, userId: '444444' },
    { ...owner, kind: 'group', userId: '444444', mentioned: true },
  ]) assert.equal(modeFor(message, config), 'chat');
  assert.ok(hasWorkPrefix({ commandText: ' \n_任务' }));
  const wechat = normalizeWechat({ message_type: 1, from_user_id: config.ownerWechat, message_id: 1,
    item_list: [{ type: 1, text_item: { text: '_任务' } }] });
  assert.equal(modeFor(wechat, config), 'work');
  const voice = normalizeWechat({ message_type: 1, from_user_id: config.ownerWechat, message_id: 2,
    item_list: [{ type: 3, voice_item: { text: '_任务' } }] });
  assert.equal(modeFor(voice, config), 'chat');
  assert.equal(canReset({ ...owner, kind: 'group', groupId: '333333', commandText: '/reset' }, config), false);
});

test('group underscore requests trigger for guests too, without granting work tools or using forwarded text', () => {
  const event = { post_type: 'message', self_id: config.botQQ, user_id: '444444', message_type: 'group', group_id: '333333', message_id: 1,
    message: [{ type: 'text', data: { text: '_查查这个视频' } }] };
  const message = normalizeQQ(event, config);
  assert.ok(shouldRespond(message, config, Date.now(), () => 1));
  assert.equal(modeFor(message, config), 'chat');
  const quoted = normalizeQQ({ ...event, user_id: config.ownerQQ, message: [{ type: 'reply', data: { id: 2 } }] }, config);
  quoted.text += '\n[引用内容：_任务]';
  assert.equal(modeFor(quoted, config), 'chat');
});

test('router chooses each turn before inference, separates work history, allows owner chat files, and blocks guest file delivery', async t => {
  await mkdir(CACHE, { recursive: true }); const root = await mkdtemp(path.join(CACHE, 'mode-routing-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'config')); await writeFile(path.join(root, 'config/PERSONA.md'), 'SAME_PERSONA');
  const sharedFile = path.join(root, 'sample.txt'); await writeFile(sharedFile, 'hello world');
  const settings = { ...config, root, brain: 'agy' }, inputs = [];
  const route = createRouter(settings, { brain: async input => {
    inputs.push(input);
    return { reply: true, bubbles: ['ok'] };
  }, work: async ({ prompt }) => { assert.equal(prompt.trim(), '任务'); return 'ok'; } });
  await route(owner);
  await route({ ...owner, text: '现在闲聊', commandText: '现在闲聊' });
  await route({ ...owner, kind: 'group', groupId: '333333', userId: '444444' });
  assert.deepEqual(inputs.map(x => x.mode), ['chat', 'chat']);
  assert.doesNotMatch(inputs[0].prompt, /_任务/);
  assert.equal(inputs[0].owner, true);
  assert.equal(inputs[1].owner, false);
  assert.match(inputs[0].prompt, /角色：主人/);
  assert.match(inputs[1].prompt, /场合：QQ 群聊/);
  const fileRouter = createRouter(settings, { brain: async () => ({ reply: true, bubbles: [], files: [sharedFile] }) });
  assert.deepEqual(await fileRouter({ ...owner, commandText: '文件发来' }), { bubbles: [], files: [sharedFile] });
  await assert.rejects(fileRouter({ ...owner, userId: '444444', commandText: '文件发来' }), /owner work mode/);
});
