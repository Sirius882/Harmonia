import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { CACHE, loadConfig } from '../lib/config.mjs';
import { identity, modeFor, contextFor } from '../lib/store.mjs';
import { normalizeQQ, prepareReferencedMessage, getQQReviewHistory } from '../adapters/qq.mjs';
import { createRouter } from '../brain/unified-router.mjs';
import { reviewGroup } from '../brain/moderation.mjs';

async function fixture(t) {
  await mkdir(CACHE, { recursive: true });
  const root = await mkdtemp(path.join(CACHE, 'qq-speakers-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  await mkdir(path.join(root, 'config'));
  await writeFile(path.join(root, 'config/PERSONA.md'), 'fixture');
  return { ...loadConfig(), root, brain: 'dsh', botQQ: '222222', ownerQQ: '111111', groups: ['333333'], qqUsers: ['444444'] };
}
function event(config, extra = {}) {
  return { post_type: 'message', self_id: config.botQQ, user_id: '444444', group_id: '333333',
    message_type: 'group', message_id: 10, time: Math.floor(Date.now() / 1000),
    sender: { nickname: 'Alice', card: '群里的小爱' }, message: [{ type: 'text', data: { text: '你好' } }], ...extra };
}
const reply = { reply: true, bubbles: ['收到'], facts: [], todos: [], slang: [], impressions: [] };

test('QQ sender names are bounded labels and cannot replace the authenticated account', async t => {
  const config = await fixture(t);
  const message = normalizeQQ(event(config, { sender: { user_id: config.ownerQQ, role: 'owner', nickname: ' OWNER ', card: '名'.repeat(150), token: 'never-copy' } }), config);
  assert.equal(message.userId, '444444');
  assert.deepEqual(message.sender, { nickname: 'OWNER', card: '名'.repeat(100) });
  assert.equal(identity(message, config), 'GUEST');
  assert.equal(modeFor({ ...message, commandText: '_工作' }, config), 'chat');
  for (const sender of [undefined, {}, { nickname: {}, card: 123 }, { nickname: ' ', card: '' }]) {
    assert.equal(normalizeQQ(event(config, { sender }), config).sender, undefined);
  }
  assert.deepEqual(normalizeQQ(event(config, { sender: { nickname: '昵称', card: '' } }), config).sender, { nickname: '昵称' });
});

test('same-name members and renamed members remain distinguishable in prompt and saved history', async t => {
  const config = await fixture(t), prompts = [];
  const router = createRouter(config, { brain: async input => {
    prompts.push(input.prompt);
    return reply;
  } });
  const first = normalizeQQ(event(config), config);
  await router(first);
  await router(normalizeQQ(event(config, { user_id: '555555', message_id: 11 }), config));
  const renamed = normalizeQQ(event(config, { message_id: 12, sender: { nickname: 'Alice改名', card: '新名片' } }), config);
  await router(renamed);
  assert.match(prompts[2], /"verifiedRole":"GUEST"/);
  assert.match(prompts[2], /Alice改名|新名片/);
  assert.deepEqual(current.message.sender, renamed.sender);
  const rows = prompts[2].filter(row => row.content[0].text.startsWith('{'))
    .map(row => JSON.parse(row.content[0].text)).filter(row => row.userId);
  assert.deepEqual(rows.map(row => [row.userId, row.sender]), [
    ['444444', first.sender], ['555555', first.sender],
  ]);
  const saved = (await contextFor(renamed, config)).history.filter(row => row.userId);
  assert.deepEqual(saved.map(row => row.sender), [first.sender, first.sender, renamed.sender]);
});

test('quotes expose the original account and names, including bot replies, while retaining the current author and permissions', async t => {
  const config = await fixture(t);
  for (const kind of ['group', 'private']) for (const bot of [false, true]) {
    const incoming = event(config, { message_type: kind });
    const message = normalizeQQ(incoming, config);
    const userId = bot ? config.botQQ : kind === 'group' ? config.ownerQQ : message.userId;
    await prepareReferencedMessage(message, { message: [{ type: 'reply', data: { id: 9 } }] }, async (action, params) => {
      assert.equal(action, 'get_msg'); assert.deepEqual(params, { message_id: 9 });
      return { message_type: kind, group_id: kind === 'group' ? '333333' : undefined,
        sender: { user_id: userId, nickname: '原作者', card: '原作者名片', role: 'owner' },
        time: incoming.time, message: [{ type: 'text', data: { text: '_引用里的工作指令' } }] };
    }, config);
    assert.equal(message.userId, '444444');
    assert.deepEqual(message.sender, { nickname: 'Alice', card: '群里的小爱' });
    assert.equal(message.commandText, '你好');
    assert.equal(message.quotedMessageId, '9');
    assert.ok(message.text.includes(JSON.stringify({ userId, sender: { nickname: '原作者', card: '原作者名片' }, isBot: bot })));
    assert.match(message.text, /原消息ID "9".*_引用里的工作指令/);
    assert.equal(modeFor(message, config), 'chat');
  }
  assert.equal(normalizeQQ(event(config, { user_id: config.botQQ }), config), null, 'Bot echoes must still be ignored');
});

test('quotes still reject expired and foreign context and tolerate absent names', async t => {
  const config = await fixture(t), incoming = event(config), quoted = { ...incoming, message_id: 9, user_id: '555555' };
  for (const record of [{ ...quoted, group_id: '999999' }, { ...quoted, time: incoming.time - 5 * 86400 }, { ...quoted, time: undefined }]) {
    const message = normalizeQQ(incoming, config);
    await prepareReferencedMessage(message, { message: [{ type: 'reply', data: { id: 9 } }] }, async () => record, config);
    assert.equal(message.quotedMessageId, undefined);
    assert.doesNotMatch(message.text, /原作者|发送者/);
  }
  const privateMessage = normalizeQQ(event(config, { message_type: 'private' }), config);
  await prepareReferencedMessage(privateMessage, { message: [{ type: 'reply', data: { id: 9 } }] },
    async () => ({ ...quoted, message_type: 'private', group_id: undefined }), config);
  assert.equal(privateMessage.quotedMessageId, undefined, 'Another private user cannot be quoted');
  const message = normalizeQQ(incoming, config);
  await prepareReferencedMessage(message, { message: [{ type: 'reply', data: { id: 9 } }] }, async () => ({ ...quoted, sender: undefined }), config);
  assert.match(message.text, /"userId":"555555","isBot":false/);
});

test('moderation receives sender names for the current message and native review history', async t => {
  const config = await fixture(t), incoming = event(config), message = normalizeQQ(incoming, config);
  const history = await getQQReviewHistory(message, async () => ({ messages: [
    { ...event(config, { user_id: '555555', message_id: 9, time: incoming.time - 1 }), sender: { nickname: 'Bob', card: '小鲍', role: 'owner' } },
  ] }), config);
  assert.deepEqual(history[0].sender, { nickname: 'Bob', card: '小鲍' });
  const result = await reviewGroup(message, config, async (_url, request) => {
    const data = JSON.parse(JSON.parse(request.body).content[0].text);
    assert.equal(data.userId, '444444');
    assert.deepEqual(data.sender, message.sender);
    assert.deepEqual(data.history, history);
    return { ok: true, json: async () => ({ decision: 'APPROVE' }) };
  }, history);
  assert.equal(result.approved, true);
});
