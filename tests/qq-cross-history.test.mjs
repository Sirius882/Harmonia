import assert from 'node:assert/strict';
import { test } from 'node:test';
import path from 'node:path';
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { CACHE } from '../lib/config.mjs';
import { readJson, writeJson } from '../lib/store.mjs';
import { resetContext } from '../lib/reset.mjs';
import { createQQHistory, mergeQQHistory } from '../adapters/qq-history.mjs';
import { createSessionCompacts } from '../lib/session-compacts.mjs';
import { buildAgyPrompt } from '../brain/agy-prompt.mjs';

const GROUP = '333333', OTHER = '444444', PEER = '555555', OWNER = '111111', BOT = '222222';
const now = Math.floor(Date.now() / 1000) * 1000;
const trigger = { channel: 'qq', kind: 'group', groupId: GROUP, userId: OWNER, id: '40', at: now, text: '继续这个话题' };

async function fixture(t) {
  await mkdir(CACHE, { recursive: true });
  const root = await mkdtemp(path.join(CACHE, 'qq-history-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, brain: 'agy', groups: [GROUP], ownerQQ: OWNER, botQQ: BOT };
}

const event = (id, at, text, { kind = 'group', group = GROUP, user = OWNER, peer = PEER, image = '' } = {}) => ({
  message_id: id, message_seq: id, time: at / 1000, message_type: kind, group_id: group,
  user_id: user, target_id: peer, text, image,
});
const normalize = raw => ({ ...raw, channel: 'qq', kind: raw.message_type, userId: raw.user_id, groupId: raw.group_id,
  commandText: raw.text, imageUrls: raw.image ? [raw.image] : [], imageFiles: ['opaque-id'], forwards: [], otherMedia: [] });
const emptyMemory = { facts: [], todos: [] };

test('native chat keeps only current-turn raw images and replaces history images and Lily stickers with inline sender-attributed descriptions', async t => {
  const config = await fixture(t), calls = [];
  const picture = path.join(config.root, 'test.png');
  await writeFile(picture, 'image input fixture');
  await writeJson(path.join(config.root, 'runtime/context-resets.json'), { [`qq-group-${GROUP}`]: now - 60000, [`qq-group-${OTHER}`]: now - 30000 });
  await writeJson(path.join(config.root, 'runtime/receipts.json'), { [`qq:group:${GROUP}:23`]: {
    at: new Date(now - 25000).toISOString(), state: 'completed', excludeFromHistory: ['24'],
  } });
  await writeJson(path.join(config.root, 'runtime/sessions/qq-group-333333.json'), [
    { channel: 'qq', role: 'assistant', replyTo: '20', replyPart: 0, text: '莉莉自己先前说的语音文字', at: now - 45000 },
  ]);
  const priorReceipts = await readJson(path.join(config.root, 'runtime/receipts.json'));
  priorReceipts['qq:group:333333:20'] = {
    at: new Date(now - 40000).toISOString(),
    voiceReplies: [{ id: '21', index: 0 }],
    stickerReplies: [{ id: '22', stickerId: 99, caption: '小人左右摇摆扭腰跳舞', tags: ['开心', '扭腰'] }],
  };
  await writeJson(path.join(config.root, 'runtime/receipts.json'), priorReceipts);
  const compacts = createSessionCompacts(config);
  await compacts.scheduleUpdate({
    scope: `qq-group-${OTHER}`,
    label: 'QQ 群 444444 · 另一个群',
    at: now - 20000,
    explicitCompact: '另一个群最近在聊新模组进度。',
  });
  await compacts.scheduleUpdate({
    scope: `qq-private-${Buffer.from(PEER).toString('hex')}`,
    label: 'QQ 私聊 · 访客甲',
    at: now - 12000,
    explicitCompact: '访客甲问候了莉莉的近况。',
  });
  const items = {
    [GROUP]: [event(10, now - 80000, 'PRE_TARGET_RESET'), event(14, now - 50000, '同群早先说的话'),
      event(21, now - 40000, '', { user: BOT }),
      event(22, now - 38000, '', { user: BOT, image: 'lily-sticker-image' }),
      event(23, now - 25000, '_WORK_CANARY'), event(24, now - 24000, 'WORK_OUTPUT_CANARY', { user: BOT }),
      event(25, now - 18000, '', { image: 'native-image' }), event(39, now, '同秒、锚点前'),
      event(40, now, 'TRIGGER_COPY'), event(41, now, 'SAME_SECOND_FUTURE'), event(42, now + 1000, 'FUTURE')],
    [OTHER]: [event(16, now - 20000, '另一群原始消息_不应出现', { group: OTHER, image: 'other-sticker-image' })],
    [PEER]: [event(29, now - 13000, '访客私聊原始消息_不应出现', { kind: 'private', user: PEER, image: 'peer-sticker-image' })],
  };
  const read = createQQHistory(config, { normalize, async call(action, params) {
    calls.push({ action, params });
    assert.equal(action, 'get_group_msg_history');
    assert.equal(params.group_id, Number(GROUP));
    return { messages: items[params.group_id] || [] };
  }, async preparePictures(message) {
    assert.deepEqual(message.imageUrls, ['native-image']);
    return [picture];
  }, async describeImage(files) {
    assert.deepEqual(files, [picture]);
    return '一只橘猫趴在键盘上打盹';
  } });
  const native = await read(trigger, { currentImages: [picture] });
  const history = native.merge([{ text: '本地重复缓存', at: now - 20000, channel: 'qq' }]);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].params, { group_id: Number(GROUP), count: 50, message_id: 40, reverse_order: true });
  assert.equal(history.length, 5);
  assert.ok(history.every((row, index) => !index || history[index - 1].at <= row.at));
  assert.deepEqual(await native.attach(history), [picture]);
  const otherCompacts = await compacts.listOther(`qq-group-${GROUP}`, { now });
  const prompt = buildAgyPrompt(trigger, { memory: emptyMemory, history, compacts: otherCompacts }, 'OWNER', 1);
  assert.match(prompt, /近期聊天背景/);
  assert.match(prompt, /莉莉自己先前说的语音文字/);
  assert.match(prompt, /角色：莉莉[^\n]*\n文本：\n  \[莉莉发送了表情包：小人左右摇摆扭腰跳舞（标签：开心、扭腰）\]/);
  assert.match(prompt, /其他会话近期动态/);
  assert.match(prompt, /QQ 群 444444 · 另一个群[^\n]*\n  另一个群最近在聊新模组进度。/);
  assert.match(prompt, /QQ 私聊 · 访客甲[^\n]*\n  访客甲问候了莉莉的近况。/);
  assert.match(prompt, /角色：主人[^\n]*\n文本：\n  \[图片内容：一只橘猫趴在键盘上打盹\]/);
  assert.doesNotMatch(prompt, /附图编号：2|部分或全部原图未随附/);
  assert.match(prompt, /本轮触发消息[^\n]*\n角色：主人[^]*附图：1 张[^]*继续这个话题$/);
  assert.doesNotMatch(prompt, /PRE_(?:TARGET|SOURCE)_RESET|WORK_(?:CANARY|OUTPUT)|WRONG_|FUTURE|TRIGGER_COPY|DUPLICATE|本地重复缓存|另一群原始消息_不应出现|访客私聊原始消息_不应出现/);
  await resetContext({ ...trigger, mentioned: true, commandText: '/reset' }, config);
  const resets = await readJson(path.join(config.root, 'runtime/context-resets.json'));
  const newAt = Math.ceil(resets[`qq-group-${GROUP}`] / 1000) * 1000 + 1000;
  items[GROUP] = items[GROUP].filter(row => row.time * 1000 <= now);
  const after = await read({ ...trigger, id: '45', at: newAt + 1000 });
  assert.deepEqual(after.merge([]), []);
  assert.deepEqual(await compacts.listOther(`qq-group-${GROUP}`, { now: newAt }), []);
  await compacts.scheduleUpdate({
    scope: `qq-group-${OTHER}`,
    label: 'QQ 群 444444 · 另一个群',
    at: newAt,
    explicitCompact: '重置后更新的另一个群摘要。',
  });
  assert.deepEqual((await compacts.listOther(`qq-group-${GROUP}`, { now: newAt + 1000 })).map(c => c.compact), ['重置后更新的另一个群摘要。']);
});

test('a single four-day and fifty-message window applies after merging sources', () => {
  const rows = Array.from({ length: 80 }, (_, i) => ({ at: now - (80 - i) * 1000, text: String(i) }));
  rows.push({ at: now - 5 * 86400000, text: 'expired' });
  const history = mergeQQHistory([], { rows, from: 0, cutoff: now, sameSourceAvailable: true });
  assert.equal(history.length, 20);
  assert.equal(history[0].text, '60');
  assert.equal(history.at(-1).text, '79');
});
