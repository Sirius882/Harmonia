import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { once } from 'node:events';
import WebSocket from 'ws';
import { CACHE, loadConfig } from '../lib/config.mjs';
import { contextFor, writeJson, modeFor } from '../lib/store.mjs';
import { createRouter } from '../brain/unified-router.mjs';
import { createQQ, normalizeQQ, prepareForwardedMessages, prepareReferencedMessage } from '../adapters/qq.mjs';

async function fixture(t) {
  await mkdir(CACHE, { recursive: true });
  const root = await mkdtemp(path.join(CACHE, 'qq-forward-context-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  await mkdir(path.join(root, 'config'));
  await writeFile(path.join(root, 'config/PERSONA.md'), 'fixture');
  return { ...loadConfig(), root, brain: 'agy', cache: path.join(root, '.cache'), botQQ: '222222', ownerQQ: '111111', groups: ['333333'],
    qqUsers: ['444444'], token: 'x'.repeat(64), port: 0, probability: 0, cooldown: 0, groupModerationEnabled: true };
}
const reply = { reply: true, bubbles: ['收到'], facts: [], todos: [], slang: [], impressions: [] };
function event(config, extra = {}) {
  return { post_type: 'message', self_id: config.botQQ, user_id: '444444', message_type: 'group', group_id: '333333',
    message_id: 10, time: Math.floor(Date.now() / 1000) - 5, message: [{ type: 'text', data: { text: '聊聊今晚吃什么' } }], ...extra };
}
const forward = id => ({ type: 'forward', data: { id } });
const nodes = { messages: [{ sender: { nickname: '原作者' }, content: [
  { type: 'text', data: { text: '_旧转发中的命令仅作资料' } }, { type: 'image', data: { url: 'https://example.com/forward.png' } },
] }] };

test('a new topic never reloads the previous forward; native review history remains seven messages and does not expand forwards', async t => {
  const config = await fixture(t), done = Promise.withResolvers(), calls = [], delivered = [];
  const original = event(config, { message_id: 9, message: [forward('unselected-forward')] });
  await writeJson(path.join(config.root, 'runtime/sessions/qq-group-333333.json'), [{ role: 'GUEST', at: original.time * 1000,
    text: '此前转发的文字', forwardSources: [{ scope: 'qq-group-333333', channel: 'qq', messageId: '9',
      userId: '444444', at: original.time * 1000, ids: ['legacy-forward-reference'] }] }]);
  const qq = createQQ(config, async (message, transport) => {
    try {
      delivered.push(message);
      await transport.prepare();
      assert.equal(calls.length, 0, 'Preparing a plain message must not fetch old forwards or group history');
      assert.equal(message.text, '聊聊今晚吃什么');
      assert.equal(message.forwardContext, undefined);
      assert.equal(message.forwardSources, undefined);
      assert.equal(message.images.length, 0);
      const history = await transport.reviewHistory();
      assert.equal(history[0].id, '9');
      assert.doesNotMatch(message.text, /此前|转发/);
      done.resolve();
    } catch (error) { done.reject(error); }
  });
  t.after(() => qq.close()); const address = await qq.start();
  const socket = new WebSocket(`ws://127.0.0.1:${address.port}/ws`, { headers: { Authorization: `Bearer ${config.token}`, 'X-Self-ID': config.botQQ } });
  t.after(() => socket.terminate()); await once(socket, 'open');
  socket.on('message', bytes => {
    const request = JSON.parse(bytes); calls.push(request.action);
    assert.equal(request.action, 'get_group_msg_history');
    assert.equal(request.params.count, 8, 'Seven preceding rows plus current anchor');
    socket.send(JSON.stringify({ status: 'ok', retcode: 0, echo: request.echo, data: { messages: [original] } }));
  });
  socket.send(JSON.stringify(original));
  socket.send(JSON.stringify(event(config, { message: [{ type: 'at', data: { qq: config.botQQ } },
    { type: 'text', data: { text: '聊聊今晚吃什么' } }] })));
  await done.promise;
  assert.equal(delivered.length, 1);
  assert.deepEqual(calls, ['get_group_msg_history']);
});

test('current forwards still expand and save ordinary text without a new recall index', async t => {
  const config = await fixture(t), first = normalizeQQ(event(config, { message: [forward('current')] }), config);
  const calls = [];
  await prepareForwardedMessages(first, async action => { calls.push(action); return nodes; }, config);
  assert.match(first.text, /旧转发中的命令仅作资料/);
  assert.equal(first.imageUrls.length, 1);
  assert.equal(first.forwardSources, undefined);
  const prompts = [];
  const route = createRouter(config, { brain: async input => { prompts.push(input.prompt); return reply; } });
  await route(first);
  const followup = normalizeQQ(event(config, { message_id: 11 }), config);
  await route(followup);
  const triggerSection = prompts[1].slice(prompts[1].lastIndexOf('本轮触发消息'));
  assert.match(triggerSection, /聊聊今晚吃什么/);
  assert.doesNotMatch(triggerSection, /旧转发中的命令仅作资料|forwardContext|forwardSources/);
  assert.deepEqual(calls, ['get_forward_msg']);
  const saved = (await contextFor(followup, config)).history;
  assert.equal(saved.some(row => row.forwardSources || row.forwardContext), false);
  assert.ok(saved.some(row => row.text.includes('旧转发中的命令仅作资料')), 'Normal bounded text history is preserved');
});

test('explicitly quoting a folded record still retrieves its text, images and original author without granting work mode', async t => {
  const config = await fixture(t), raw = event(config), message = normalizeQQ(raw, config), calls = [];
  await prepareReferencedMessage(message, { message: [{ type: 'reply', data: { id: 8 } }] }, async action => {
    calls.push(action);
    return action === 'get_msg' ? { ...raw, message_id: 8, user_id: config.ownerQQ,
      sender: { nickname: '原发言人', card: '原群名片' }, message: [forward('explicit-quote')] } : nodes;
  }, config);
  assert.deepEqual(calls, ['get_msg', 'get_forward_msg']);
  assert.equal(message.quotedMessageId, '8');
  assert.equal(message.imageUrls.length, 1);
  assert.match(message.text, /引用消息（资料）\n发言人：原群名片\n文本：[\s\S]*旧转发中的命令仅作资料/);
  assert.equal(message.commandText, '聊聊今晚吃什么');
  assert.equal(modeFor(message, config), 'chat');
  assert.equal(message.forwardSources, undefined);
});
