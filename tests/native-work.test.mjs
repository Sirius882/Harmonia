import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import WebSocket from 'ws';
import sharp from 'sharp';
import { CACHE } from '../lib/config.mjs';
import { readJson, writeJson } from '../lib/store.mjs';
import { createRouter, workReply } from '../brain/unified-router.mjs';
import { runAgyWork } from '../brain/agy.mjs';
import { brainFailureNotice, createDelivery } from '../lib/delivery.mjs';
import { createWorkFiles } from '../lib/local-files.mjs';
import { createQQ } from '../adapters/qq.mjs';
import { resetContext } from '../lib/reset.mjs';

async function fixture(t) {
  await mkdir(CACHE, { recursive: true });
  const root = await mkdtemp(path.join(CACHE, 'native-work-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, cache: CACHE, brain: 'dsh', ownerQQ: '111111', botQQ: '222222', ownerWechat: 'owner-wx', groups: ['333333'], token: 'z'.repeat(48), port: 0, qqEnabled: true, groupModerationEnabled: false, bubbleDelay: 0, aliases: [], timeout: 5000 };
}
const message = { channel: 'qq', kind: 'private', userId: '111111', text: '_检查项目', commandText: '_检查项目' };

test('native work never reads persona/memory/history/news/notebook or writes roleplay output back, while preparing quotes and media', async t => {
  const config = await fixture(t), inputs = [];
  // Invalid JSON proves this path does not even read roleplay state.
  const memory = path.join(config.root, 'memory/memories.json');
  const history = path.join(config.root, 'runtime/sessions/owner-private.json');
  await mkdir(path.dirname(memory), { recursive: true });
  await mkdir(path.dirname(history), { recursive: true });
  await writeFile(memory, 'PRIVATE_MEMORY_INVALID_JSON');
  await writeFile(history, 'ROLEPLAY_HISTORY_INVALID_JSON');
  // PERSONA and WORK deliberately do not exist.
  const denied = () => { throw new Error('Roleplay service must not run in native work'); };
  const route = createRouter(config, {
    news: { bind: denied }, wake: { context: denied, bind: denied },
    brain: denied, privateContacts: { resolve: denied }, livingMemory: { recall: denied, apply: denied },
    work: async input => { inputs.push(input); return '**工作结果**\n'; },
  });
  const group = { ...message, kind: 'group', groupId: '333333' };
  for (const [entry, scope] of [[message, 'owner-private'],
    [{ ...message, channel: 'wechat', userId: config.ownerWechat }, 'owner-private'], [group, 'qq-group-333333']]) {
    assert.deepEqual(await route({ ...entry, text: '_检查项目\n[引用消息]' }), {
      bubbles: ['**工作结果**\n'], textOnly: true, verbatim: true,
    });
    assert.equal(inputs.at(-1).scope, scope);
    assert.deepEqual(inputs.at(-1).images, []);
    assert.match(inputs.at(-1).prompt, /^检查项目/);
    assert.match(inputs.at(-1).prompt, /\[引用消息\]/);
  }
  const status = { completed: 0, failed: 0 };
  let prepared = false;
  await createDelivery(config, route, status, { review: denied })({ ...group, id: '12345' }, {
    async prepare() { prepared = true; },
    reviewHistory: denied,
    async send(result, { speak }) { assert.equal(result.bubbles[0], '**工作结果**\n'); assert.equal(speak, false); },
  });
  assert.equal(prepared, true);
  assert.deepEqual(status, { completed: 1, failed: 0 });
  assert.equal(await readFile(memory, 'utf8'), 'PRIVATE_MEMORY_INVALID_JSON');
  assert.equal(await readFile(history, 'utf8'), 'ROLEPLAY_HISTORY_INVALID_JSON');
  assert.equal(await readJson(path.join(config.root, 'runtime/memory-prompt.json'), null), null);
});

test('work mode exposes /harmonia/work-qq context/forward/download during an active work turn', async t => {
  const config = await fixture(t);
  const workFiles = createWorkFiles(config);
  const sampleImage = await sharp({ create: { width: 32, height: 32, channels: 3, background: '#336699' } }).png().toBuffer();
  let baseUrl;
  let capturedPrompt = '';
  const router = createRouter(config, {
    workFiles,
    work: async ({ prompt }) => {
      capturedPrompt = prompt;
      const historyRes = await fetch(`${baseUrl}/harmonia/work-qq`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.token}` },
        body: JSON.stringify({ action: 'history', count: 5 }),
      });
      const historyData = await historyRes.json();
      assert.equal(historyData.ok, true);
      assert.equal(historyData.messages[0].forwardIds[0], 'fwd-1');

      const dlRes = await fetch(`${baseUrl}/harmonia/work-qq`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.token}` },
        body: JSON.stringify({ action: 'download', forwardId: 'fwd-1' }),
      });
      const dlData = await dlRes.json();
      assert.equal(dlData.ok, true);
      assert.equal(dlData.files.length, 1);
      assert.deepEqual(await readFile(dlData.files[0]), sampleImage);
      return '已拿到记录图片';
    },
  });
  const status = { completed: 0, failed: 0 };
  const qq = createQQ(config, createDelivery(config, router, status), () => status, {
    workContext: () => workFiles.active(),
    imageDownload: async () => ({ buffer: sampleImage }),
  });
  const { port } = await qq.start();
  baseUrl = `http://127.0.0.1:${port}`;
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Authorization: `Bearer ${config.token}`, 'X-Self-ID': config.botQQ } });
  t.after(() => { ws.terminate(); qq.close(); });
  await once(ws, 'open');

  // Idle request outside work turn must be rejected.
  const idleRes = await fetch(`${baseUrl}/harmonia/work-qq`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.token}` },
    body: JSON.stringify({ action: 'history' }),
  });
  assert.equal(idleRes.status, 400);

  const imgUrl = 'https://gchat.qpic.cn/pic.png';

  const sent = [];
  ws.on('message', raw => {
    const req = JSON.parse(raw);
    if (req.action === 'get_friend_msg_history') {
      ws.send(JSON.stringify({
        status: 'ok', retcode: 0, echo: req.echo,
        data: { messages: [{ post_type: 'message', message_type: 'private', message_id: 901, user_id: Number(config.ownerQQ), time: Math.floor(Date.now() / 1000), message: [{ type: 'forward', data: { id: 'fwd-1' } }] }] },
      }));
      return;
    }
    if (req.action === 'get_forward_msg') {
      ws.send(JSON.stringify({
        status: 'ok', retcode: 0, echo: req.echo,
        data: { messages: [{ type: 'node', data: { nickname: '测试', content: [{ type: 'image', data: { url: imgUrl } }] } }] },
      }));
      return;
    }
    sent.push(req);
    ws.send(JSON.stringify({ status: 'ok', retcode: 0, echo: req.echo, data: { message_id: sent.length } }));
  });

  ws.send(JSON.stringify({
    post_type: 'message', message_type: 'private', self_id: Number(config.botQQ),
    user_id: Number(config.ownerQQ), message_id: 902, time: Math.floor(Date.now() / 1000),
    message: [{ type: 'text', data: { text: '_取最近转发图片' } }],
  }));
  for (let i = 0; i < 120 && status.completed < 1; i++) await new Promise(r => setTimeout(r, 25));
  assert.equal(status.completed, 1);
  assert.equal(capturedPrompt, '取最近转发图片');
  assert.equal(sent[0].params.message[0].data.text, '已拿到记录图片');
});

test('workReply splits at the limit without breaking surrogate pairs or losing text', () => {
  const text = `${'a'.repeat(3799)}😀\n**保留原文** `;
  const { bubbles } = workReply(text);
  assert.equal(bubbles[0].length, 3799);
  assert.equal(bubbles.join(''), text);
  assert.deepEqual(workReply('').bubbles, []);
});

test('agy work sessions persist per scope, forward images, reset cleanly, and reject empty prompts', async t => {
  const config = await fixture(t), calls = [];
  config.brain = 'agy';
  await assert.rejects(() => runAgyWork({ prompt: '  ', scope: 'owner-private' }, config, async () => { throw new Error('should not execute'); }), { code: 'AGY_EMPTY_PROMPT' });
  assert.match(brainFailureNotice('AGY_EMPTY_PROMPT'), /工作任务/);
  assert.match(brainFailureNotice('AGY_WORK_TIMEOUT'), /工作超时/);
  const execute = async ({ session, prompt, images }) => {
    calls.push({ session, images });
    const sessionId = session ?? `agy-session-${calls.length}`;
    return { sessionId, text: prompt };
  };
  const run = (scope, images = []) => runAgyWork({ prompt: '检查本机', images, scope }, config, execute);
  assert.equal(await run('owner-private', ['/tmp/a.png']), '检查本机');
  await run('qq-group-333333');
  await run('owner-private');
  await resetContext({ ...message, text: '/reset', commandText: '/reset' }, config);
  await run('owner-private');
  await run('qq-group-333333');
  assert.deepEqual(calls.map(c => c.session), [undefined, undefined, 'agy-session-1', undefined, 'agy-session-2']);
  assert.deepEqual(calls[0].images, ['/tmp/a.png']);
});

test('work mode has no turn timeout for agy executor', async t => {
  const config = await fixture(t);
  config.maxTurnMs = 10;
  config.brain = 'agy';
  const agyResult = await runAgyWork({ prompt: '慢任务', scope: 'owner-private' }, config, async ({ signal }) => {
    assert.equal(signal, undefined);
    await new Promise(resolve => setTimeout(resolve, 40));
    return { sessionId: 'agy-long', text: '完成' };
  });
  assert.equal(agyResult, '完成');
});

