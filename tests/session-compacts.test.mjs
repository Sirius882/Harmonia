import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { createRouter } from '../brain/unified-router.mjs';
import { CACHE } from '../lib/config.mjs';
import { HISTORY_MAX_AGE_MS } from '../lib/history.mjs';
import { resetContext } from '../lib/reset.mjs';
import { createSessionCompacts, MAX_COMPACT_CHARS, normalizeCompact } from '../lib/session-compacts.mjs';
import { readJson, writeJson } from '../lib/store.mjs';

test('normalizeCompact collapses whitespace, strips labels, and enforces 150-char ceiling', () => {
  assert.equal(normalizeCompact('  compact： 最近在聊\n晚饭吃什么  '), '最近在聊 晚饭吃什么');
  assert.equal(normalizeCompact('   '), '');
  const longText = '😀'.repeat(160);
  const normalized = normalizeCompact(longText);
  assert.equal(Array.from(normalized).length, MAX_COMPACT_CHARS);
  assert.ok(normalized.endsWith('…'));
});

test('router updates session compact after reply, excludes raw context across sessions, and respects /reset', async t => {
  await mkdir(CACHE, { recursive: true });
  const root = await mkdtemp(path.join(CACHE, 'session-compacts-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'config'), { recursive: true });
  await writeFile(path.join(root, 'config/PERSONA.md'), 'LILY');

  const config = {
    root, cache: path.join(root, '.cache'), brain: 'agy',
    ownerQQ: '111111', botQQ: '222222', ownerWechat: 'owner-wx', groups: ['333333'],
  };

  const summarizeCalls = [];
  const compacts = createSessionCompacts(config, {
    summarize: async ({ instructions, prompt }) => {
      summarizeCalls.push({ instructions, prompt });
      return `群里刚聊了表情包和Mod：${prompt.includes('测试图片') ? '分享了一张图' : '普通对话'}`;
    },
  });

  const prompts = [];
  const route = createRouter(config, {
    sessionCompacts: compacts,
    brain: async input => {
      prompts.push(input);
      if (input.prompt.includes('潜水')) return { reply: false, bubbles: [], facts: [], todos: [], slang: [], impressions: [] };
      return { reply: true, bubbles: ['收到啦'], facts: [], todos: [], slang: [], impressions: [] };
    },
  });

  // 1. Group chat reply updates qq-group-333333 compact.
  await route({ channel: 'qq', kind: 'group', groupId: '333333', userId: '444444', id: '1', text: 'GROUP_RAW_MESSAGE 测试图片', at: Date.now() });
  await compacts.flush();
  assert.equal(summarizeCalls.length, 1);
  assert.match(summarizeCalls[0].instructions, /150 字以内/);
  assert.equal(await compacts.get('qq-group-333333'), '群里刚聊了表情包和Mod：分享了一张图');

  // 2. Group silence (reply: false) does not overwrite or trigger compact update.
  await route({ channel: 'qq', kind: 'group', groupId: '333333', userId: '444444', id: '2', text: '潜水吧', at: Date.now() });
  await compacts.flush();
  assert.equal(summarizeCalls.length, 1);

  // 3. Owner private chat receives group compact ONLY, never raw group message.
  await route({ channel: 'qq', kind: 'private', userId: config.ownerQQ, id: '3', text: '私聊问候', at: Date.now() });
  await compacts.flush();
  assert.match(prompts[2].prompt, /其他会话近期动态/);
  assert.match(prompts[2].prompt, /QQ 群 333333[^\n]*\n  群里刚聊了表情包和Mod：分享了一张图/);
  assert.doesNotMatch(prompts[2].prompt, /GROUP_RAW_MESSAGE/);
  assert.equal(summarizeCalls.length, 2);

  // 4. Resetting group clears its compact from disk and hides it from owner private chat.
  await resetContext({ channel: 'qq', kind: 'group', groupId: '333333', userId: config.ownerQQ, mentioned: true, commandText: '/reset' }, config);
  assert.equal(await compacts.get('qq-group-333333'), '');
  assert.deepEqual(await compacts.listOther('owner-private'), []);
  const saved = await readJson(compacts.file);
  assert.equal(saved['qq-group-333333'], undefined);
  assert.ok(saved['owner-private']);
});

test('expired compacts, reset races, and summarizer failures do not corrupt state or fail chat', async t => {
  await mkdir(CACHE, { recursive: true });
  const root = await mkdtemp(path.join(CACHE, 'compact-edge-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = { root, ownerQQ: '111111', groups: ['333333'] };
  const now = Date.now();
  await writeJson(path.join(root, 'runtime/session-compacts.json'), {
    'qq-group-333333': { compact: '太久以前的话题', at: now - HISTORY_MAX_AGE_MS - 1000, label: 'QQ 群 333333' },
  });

  let releaseSummarize;
  const compacts = createSessionCompacts(config, {
    summarize: () => new Promise(resolve => { releaseSummarize = resolve; }),
  });
  assert.deepEqual(await compacts.listOther('owner-private', { now }), []);

  // Reset happening while summarize is in flight prevents stale compact from being written.
  const pending = compacts.scheduleUpdate({
    scope: 'qq-group-333333',
    label: 'QQ 群 333333',
    message: { channel: 'qq', kind: 'group', groupId: '333333', userId: '444444', text: '旧消息' },
    replyText: '旧回复',
    at: now,
  });
  await writeJson(path.join(root, 'runtime/context-resets.json'), { 'qq-group-333333': now + 500 });
  releaseSummarize('旧话题摘要');
  await pending;
  assert.equal(await compacts.get('qq-group-333333', { now: now + 1000 }), '');

  // Summarizer error preserves previous compact.
  const failing = createSessionCompacts(config, {
    summarize: async () => { throw new Error('upstream down'); },
  });
  await failing.scheduleUpdate({ scope: 'owner-private', label: '主人私聊', explicitCompact: '稳定摘要', at: now + 2000 });
  await failing.scheduleUpdate({ scope: 'owner-private', label: '主人私聊', message: { text: 'x' }, replyText: 'y', at: now + 3000 });
  assert.equal(await failing.get('owner-private', { now: now + 3500 }), '稳定摘要');
});

test('prompt preserves otherSessionCompacts cleanly', async t => {
  await mkdir(CACHE, { recursive: true });
  const root = await mkdtemp(path.join(CACHE, 'compact-prompt-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'config'), { recursive: true });
  await writeFile(path.join(root, 'config/PERSONA.md'), 'LILY');
  const config = { root, brain: 'agy', ownerQQ: '111111', groups: ['333333'] };
  const compacts = createSessionCompacts(config);
  await compacts.scheduleUpdate({
    scope: 'qq-group-333333',
    label: 'QQ 群 333333',
    explicitCompact: '群里在聊周末计划。',
    at: Date.now(),
  });
  const captured = [];
  const route = createRouter(config, {
    sessionCompacts: compacts,
    brain: async input => {
      captured.push(input.prompt);
      return { reply: true, bubbles: ['ok'], facts: [], todos: [], slang: [], impressions: [] };
    },
  });
  await route({ channel: 'qq', kind: 'private', userId: config.ownerQQ, id: '1', text: '在吗', at: Date.now() });
  assert.match(captured[0], /其他会话近期动态/);
  assert.match(captured[0], /群里在聊周末计划。/);
});
