import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { CACHE } from '../lib/config.mjs';
import { callGeminiApi, resolveAuxBackend, runAuxText } from '../brain/aux-llm.mjs';
import { reviewGroup } from '../brain/moderation.mjs';
import { classifySticker } from '../lib/stickers.mjs';
import { selectTurnBrain } from '../lib/prompt-helpers.mjs';
import { createRouter } from '../brain/unified-router.mjs';

test('resolveAuxBackend selects Gemini API when configured, otherwise agy', () => {
  assert.equal(resolveAuxBackend({ brain: 'agy', auxBackend: 'auto', geminiApiKey: '' }), 'agy');
  assert.equal(resolveAuxBackend({ brain: 'agy', auxBackend: 'auto', geminiApiKey: 'key-123' }), 'api');
  assert.equal(resolveAuxBackend({ brain: 'agy', auxBackend: 'agy', geminiApiKey: 'key-123' }), 'agy');
  assert.equal(resolveAuxBackend({ brain: 'agy', auxBackend: 'api', geminiApiKey: '' }), 'agy');
});

test('callGeminiApi sends systemInstruction, inlineData and parses response text', async t => {
  await mkdir(CACHE, { recursive: true });
  const dir = await mkdtemp(path.join(CACHE, 'aux-gemini-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const imgFile = path.join(dir, 'sample.png');
  await writeFile(imgFile, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

  let captured;
  const text = await callGeminiApi({
    system: 'SYS',
    prompt: 'HELLO',
    imageFiles: [imgFile],
    imageBuffers: [{ mimeType: 'image/jpeg', data: Buffer.from([0xff, 0xd8, 0xff]) }],
    json: true,
    maxTokens: 256,
  }, {
    geminiApiKey: 'secret-key',
    geminiApiBase: 'https://example.invalid/v1beta',
    auxModel: 'gemini-2.5-flash-lite',
  }, async (url, init) => {
    captured = { url, headers: init.headers, body: JSON.parse(init.body) };
    return new Response(JSON.stringify({
      candidates: [{ content: { parts: [{ text: '{"ok":true}' }] } }],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  });

  assert.equal(text, '{"ok":true}');
  assert.equal(captured.url, 'https://example.invalid/v1beta/models/gemini-2.5-flash-lite:generateContent');
  assert.equal(captured.headers['x-goog-api-key'], 'secret-key');
  assert.equal(captured.body.systemInstruction.parts[0].text, 'SYS');
  assert.equal(captured.body.generationConfig.responseMimeType, 'application/json');
  assert.equal(captured.body.contents[0].parts.length, 3);
});

test('runAuxText cleans temporary image buffers when running via agy', async t => {
  await mkdir(CACHE, { recursive: true });
  const cache = await mkdtemp(path.join(CACHE, 'aux-agy-'));
  t.after(() => rm(cache, { recursive: true, force: true }));

  let seenImages = [];
  const out = await runAuxText({
    system: 'MOD',
    prompt: 'CHECK',
    imageBuffers: [{ mimeType: 'image/jpeg', data: Buffer.from([0xff, 0xd8, 0xff]) }],
    json: true,
  }, { brain: 'agy', auxBackend: 'agy', cache }, {
    runAgy: async input => {
      seenImages = input.images;
      assert.match(input.instructions, /只输出合法 JSON/);
      return 'APPROVE';
    },
  });

  assert.equal(out, 'APPROVE');
  assert.equal(seenImages.length, 1);
  const leftovers = await readdir(cache);
  assert.equal(leftovers.some(name => name.startsWith('aux-img-')), false);
});

test('reviewGroup and classifySticker run via Gemini API without DSH when configured', async t => {
  await mkdir(CACHE, { recursive: true });
  const root = await mkdtemp(path.join(CACHE, 'aux-features-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push(url);
    const body = JSON.parse(init.body);
    const sys = body.systemInstruction?.parts?.[0]?.text || '';
    const reply = sys.includes('审核QQ群消息')
      ? 'APPROVE'
      : '{"collect":true,"caption":"开心猫猫","tags":["开心","猫猫"],"visible_text":"","chat_use_evidence":"适合高兴时发"}';
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: reply }] } }] }), { status: 200 });
  };

  const config = {
    root,
    cache: path.join(root, '.cache'),
    brain: 'agy',
    auxBackend: 'auto',
    geminiApiKey: 'test-gemini-key',
    geminiApiBase: 'https://gemini.test/v1beta',
    auxModel: 'gemini-2.5-flash-lite',
    ownerQQ: '111111',
    groups: ['333333'],
    groupModerationEnabled: true,
  };

  const modResult = await reviewGroup({ channel: 'qq', kind: 'group', groupId: '333333', userId: '444444', text: '今天天气不错' }, config);
  assert.deepEqual(modResult, { approved: true, reason: 'approved' });

  const stickerResult = await classifySticker(config, [Buffer.from([0xff, 0xd8, 0xff])]);
  assert.deepEqual(stickerResult, { caption: '开心猫猫', tags: ['开心', '猫猫'] });
  assert.equal(calls.every(url => url.startsWith('https://gemini.test/')), true);
});

test('GUEST_BRAIN enforces single-user agy OAuth isolation while keeping OWNER on agy', async t => {
  assert.equal(selectTurnBrain({ brain: 'agy', guestBrain: 'off' }, 'OWNER'), 'agy');
  assert.equal(selectTurnBrain({ brain: 'agy', guestBrain: 'off' }, 'GUEST'), 'off');
  assert.equal(selectTurnBrain({ brain: 'agy', guestBrain: 'api' }, 'GUEST'), 'api');
  assert.equal(selectTurnBrain({ brain: 'agy', guestBrain: 'inherit' }, 'GUEST'), 'agy');

  await mkdir(CACHE, { recursive: true });
  const root = await mkdtemp(path.join(CACHE, 'guest-routing-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'config'), { recursive: true });
  await writeFile(path.join(root, 'config/PERSONA.md'), 'LILY');

  let calls = 0;
  const offRouter = createRouter({
    root,
    cache: path.join(root, '.cache'),
    brain: 'agy',
    guestBrain: 'off',
    ownerQQ: '111111',
    botQQ: '222222',
    groups: ['333333'],
    qqUsers: ['444444'],
    wechatUsers: [],
  }, {
    brain: async () => { calls++; return { reply: true, bubbles: ['hi'] }; },
  });

  const guestReply = await offRouter({ channel: 'qq', kind: 'private', userId: '444444', text: '你好', commandText: '你好', at: Date.now() });
  assert.deepEqual(guestReply, { bubbles: [], ignored: true });
  assert.equal(calls, 0);

  const ownerReply = await offRouter({ channel: 'qq', kind: 'private', userId: '111111', text: '你好', commandText: '你好', at: Date.now() });
  assert.deepEqual(ownerReply, { bubbles: ['hi'] });
  assert.equal(calls, 1);
});
