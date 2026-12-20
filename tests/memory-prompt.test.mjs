import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { CACHE, loadConfig } from '../lib/config.mjs';
import { memoryForPrompt, memoryDate } from '../lib/memory-prompt.mjs';
import { advanceMemoryView, memoryDeltaForPrompt, memoryDeltaText } from '../lib/memory-view.mjs';
import { buildPrompt, createRouter, validateReply } from '../brain/unified-router.mjs';
import { buildAgyPrompt } from '../brain/agy-prompt.mjs';
import { writeJson, readJson } from '../lib/store.mjs';

const source = { at: 1793870719000, channel: 'qq', groupId: '', kind: 'private', messageId: 'PRIVATE_MESSAGE_CANARY', userId: 'PRIVATE_ACCOUNT_CANARY' };
const row = (id, text, at = '2026-11-05T09:25:29.851Z') => ({ id, text, at, source });
const answer = memoryEdits => ({ reply: true, bubbles: ['OK'], facts: [], todos: [], slang: [], impressions: [], memoryEdits });

test('model memory contains short numeric IDs, calendar dates and text, with completion state for todos', () => {
  const memory = { version: 2, facts: [row('INTERNAL_UUID_CANARY', '喜欢娃娃菜'), '旧格式正文'],
    todos: [{ ...row('TODO_UUID_CANARY', '吃火锅', '2026-11-05T16:01:00.000Z'), done: true, updatedFrom: source, updatedAt: '2026-11-10T10:00:00Z' }] };
  const original = structuredClone(memory), compact = memoryForPrompt(memory);
  assert.deepEqual(compact, { facts: [{ id: 1, date: '2026-11-05', text: '喜欢娃娃菜' }, { id: 2, text: '旧格式正文' }],
    todos: [{ id: 3, date: '2026-11-06', text: '吃火锅', done: true }] });
  assert.doesNotMatch(JSON.stringify(compact), /CANARY|source|messageId|userId|updatedAt|version|09:25|16:01/);
  assert.deepEqual(memory, original);
  assert.equal(memoryDate('2026-11-05'), '2026-11-05');
  assert.equal(memoryDate('invalid'), '');
  assert.equal(memoryDate(null), '');
  assert.equal(memoryDate(1e30), '');
  assert.deepEqual(memoryForPrompt({ facts: [{ text: '未知日期', at: 'invalid' }], todos: [] }).facts, [{ id: 1, text: '未知日期' }]);
});

test('memory deltas use the same compact shape and retain only the latest status of each internal entry', () => {
  const memory = { facts: [row('BASE_UUID_CANARY', '原有记忆')], todos: [] };
  const first = advanceMemoryView(null, memory), prefix = JSON.stringify(memoryForPrompt(first.snapshot));
  memory.todos.push({ ...row('ADDED_UUID_CANARY', '新增待办'), done: false });
  const second = advanceMemoryView(first, memory);
  memory.todos[0].done = true;
  const third = advanceMemoryView(second, memory);
  assert.equal(JSON.stringify(memoryForPrompt(third.snapshot)), prefix);
  assert.deepEqual(memoryDeltaForPrompt(third), { facts: [], todos: [{ id: 2, date: '2026-11-05', text: '新增待办', done: true }] });
  assert.doesNotMatch(memoryDeltaText(third), /CANARY|source|messageId|userId|09:25/);
  memory.facts[0].text = '修正原有记忆';
  const corrected = advanceMemoryView(third, memory);
  assert.equal(corrected.delta.length, 0);
  assert.doesNotMatch(JSON.stringify(memoryForPrompt(corrected.snapshot)), /"原有记忆"/);
});

test('DSH bridge and Codex fallback never serialize internal metadata in memory or its delta', () => {
  const memory = { facts: [row('HIDDEN_UUID_CANARY', '快照正文')], todos: [] };
  const first = advanceMemoryView(null, memory);
  memory.facts.push(row('DELTA_UUID_CANARY', '增量正文'));
  const view = advanceMemoryView(first, memory);
  for (const brain of ['codex', 'dsh']) {
    const prompt = buildPrompt('persona', { text: '你好' }, { scope: 'owner-private', memory, memoryView: view, history: [] }, 'OWNER', brain);
    const payload = JSON.parse(prompt.slice(prompt.lastIndexOf('\n\n{') + 2));
    assert.deepEqual(payload.memory, { facts: [{ id: 1, date: '2026-11-05', text: '快照正文' }], todos: [] });
    assert.deepEqual(payload.memoryDelta, { facts: [{ id: 2, date: '2026-11-05', text: '增量正文' }], todos: [] });
    assert.doesNotMatch(prompt, /UUID_CANARY|PRIVATE_MESSAGE_CANARY|PRIVATE_ACCOUNT_CANARY|09:25:29/);
    if (brain === 'codex') assert.match(prompt, /id:1/);
    else assert.doesNotMatch(prompt, /memoryEdits|稳定快照|尾部增量/);
  }
});

async function fixture(t, facts, todos = []) {
  await mkdir(CACHE, { recursive: true });
  const root = await mkdtemp(path.join(CACHE, 'compact-memory-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'config')); await writeFile(path.join(root, 'config/PERSONA.md'), 'fixture');
  const config = { ...loadConfig(), root, brain: 'dsh', ownerQQ: '111111' };
  const file = path.join(root, 'memory/memories.json');
  await writeJson(file, { version: 2, facts, todos });
  return { config, file, message: { channel: 'qq', kind: 'private', userId: config.ownerQQ, id: 'fixture', text: '普通聊天' } };
}

test('numeric memory correction and forgetting work without exposing or modifying original provenance', async t => {
  const f = await fixture(t, [row('revise', '原始正文'), row('forget', '待遗忘正文')]);
  const route = createRouter(f.config, { brain: async ({ prompt }) => {
    const payload = JSON.parse(prompt.slice(prompt.lastIndexOf('\n\n{') + 2));
    return answer([{ id: payload.memory.facts.find(entry => entry.text === '原始正文').id, text: '修正后的正文' },
      { id: payload.memory.facts.find(entry => entry.text === '待遗忘正文').id, text: '' }]);
  } });
  await route(f.message);
  const memory = await readJson(f.file);
  assert.equal(memory.facts.length, 1);
  assert.equal(memory.facts[0].id, 'revise'); assert.equal(memory.facts[0].text, '修正后的正文');
  assert.deepEqual(memory.facts[0].source, source);
  assert.equal(memory.facts[0].at, '2026-11-05T09:25:29.851Z');
});

test('numeric IDs distinguish identical text and unknown IDs do not change any memory', async t => {
  const f = await fixture(t, [row('a', '相同正文'), row('b', '相同正文', '2026-11-06T08:00:00Z')], [row('c', '相同正文')]);
  await createRouter(f.config, { brain: async () => answer([{ id: 9999, text: '错误覆盖' }]) })(f.message);
  assert.equal((await readJson(f.file)).facts[0].text, '相同正文');
  await createRouter(f.config, { brain: async () => answer([{ id: 2, text: '定向修正' }]) })(f.message);
  const memory = await readJson(f.file);
  assert.deepEqual(memory.facts.map(entry => entry.text), ['相同正文', '定向修正']);
  assert.equal(memory.todos[0].text, '相同正文');
});

test('an ID for a memory forgotten by a file tool cannot affect a newly added memory', async t => {
  const f = await fixture(t, [row('stable', '旧正文')]);
  await createRouter(f.config, { brain: async () => {
    await writeJson(f.file, { version: 2, facts: [row('new', '文件工具新增')], todos: [] });
    return answer([{ id: 1, text: '过时覆盖' }]);
  } })(f.message);
  assert.equal((await readJson(f.file)).facts[0].text, '文件工具新增');
  for (const edit of [{ id: 0, text: 'bad' }, { id: -1, text: 'bad' }, { id: 1.5, text: 'bad' }, { text: 'bad' }]) {
    assert.throws(() => validateReply(answer([edit])), /Invalid memory edits/);
  }
});

test('short IDs survive new entries, deletion, snapshot merges, corrected text and reloading the derived registry', () => {
  const memory = { facts: [row('z', '最初一条')], todos: [] };
  let view = advanceMemoryView(null, memory);
  assert.equal(memoryForPrompt(view.snapshot, view).facts[0].id, 1);
  memory.facts.unshift(row('a', '新条目'));
  view = advanceMemoryView(view, memory);
  assert.equal(memoryDeltaForPrompt(view).facts[0].id, 2);
  assert.equal(memoryForPrompt(view.snapshot, view).facts[0].id, 1);
  memory.facts = memory.facts.filter(entry => entry.id !== 'z');
  view = advanceMemoryView(view, memory);
  assert.equal(memoryForPrompt(view.snapshot, view).facts[0].id, 2);
  memory.facts.push(row('c', '第三条'));
  view = advanceMemoryView(JSON.parse(JSON.stringify(view)), memory);
  assert.equal(memoryDeltaForPrompt(view).facts[0].id, 3);
  memory.facts[0].text = '修正新条目';
  view = advanceMemoryView(view, memory);
  assert.deepEqual(memoryForPrompt(view.snapshot, view).facts.map(entry => entry.id), [2, 3]);
  for (let i = 0; i < 20; i++) {
    memory.facts.push(row(`merge-${i}`, `内容${i}`));
    view = advanceMemoryView(view, memory);
  }
  assert.equal(view.delta.length, 0);
  assert.equal(memoryForPrompt(view.snapshot, view).facts.find(entry => entry.text === '修正新条目').id, 2);
  assert.equal(view.nextId, 24);
});

test('validateReply and router preserve fact tiers and buildAgyPrompt labels ephemeral and core facts', async t => {
  const valid = validateReply({
    reply: true,
    bubbles: ['好呀'],
    facts: [
      { text: '今天已经吃过早饭了', tier: 'ephemeral' },
      '普通近期事实',
      { text: '长期不吃香菜', tier: 'core' },
      { text: '常规写成normal', tier: 'normal' },
    ],
  });
  assert.deepEqual(valid.facts, [
    { text: '今天已经吃过早饭了', tier: 'ephemeral' },
    '普通近期事实',
    { text: '长期不吃香菜', tier: 'core' },
    '常规写成normal',
  ]);
  assert.throws(() => validateReply({ reply: true, bubbles: ['ok'], facts: [{ text: 'x', tier: 'unknown' }] }), /Invalid brain response/);
  assert.throws(() => validateReply({ reply: true, bubbles: ['ok'], facts: [{ text: 'x', extra: 1 }] }), /Invalid brain response/);

  const f = await fixture(t, []);
  await createRouter(f.config, { brain: async () => valid })(f.message);
  const stored = await readJson(f.file);
  assert.equal(stored.facts[0].tier, 'ephemeral');
  assert.equal(stored.facts[1].tier, undefined);
  assert.equal(stored.facts[2].tier, 'core');
  assert.equal(stored.facts[3].tier, undefined);

  const prompt = buildAgyPrompt(f.message, {
    history: [],
    livingMemory: true,
    memory: {
      facts: [
        { id: 1, text: '今天已经吃过早饭了', tier: 'ephemeral', at: '2026-12-10T01:00:00Z' },
        { id: 2, text: '长期不吃香菜', tier: 'core', at: '2026-11-10T01:00:00Z' },
      ],
      todos: [],
    },
  }, 'OWNER');
  assert.match(prompt, /记忆\(今日小事\) 1/);
  assert.match(prompt, /记忆\(核心\) 2/);
});
