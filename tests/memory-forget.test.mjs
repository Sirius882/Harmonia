import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { CACHE, ROOT } from '../lib/config.mjs';
import { createLivingMemory, livingMemoryDirectory } from '../lib/livingmemory.mjs';
import { createMemoryForgetManager, DEFAULT_MEMORY_FORGET_SETTINGS, memoryForgetConfig } from '../lib/memory-forget.mjs';
import { writeJson } from '../lib/store.mjs';

test('memoryForgetConfig validates bounds and defaults', () => {
  assert.deepEqual(memoryForgetConfig(), DEFAULT_MEMORY_FORGET_SETTINGS);
  assert.equal(DEFAULT_MEMORY_FORGET_SETTINGS.enabled, true);
  assert.equal(DEFAULT_MEMORY_FORGET_SETTINGS.biliWatchEnabled, true);
  assert.equal(DEFAULT_MEMORY_FORGET_SETTINGS.biliWatchMaxAgeDays, 2);
  assert.throws(() => memoryForgetConfig({ unknownField: 1 }), /Invalid memory forget field/);
  assert.throws(() => memoryForgetConfig({ enabled: 'yes' }), /Invalid memory forget enabled/);
  assert.throws(() => memoryForgetConfig({ biliWatchMaxAgeDays: 0 }), /Invalid memory forget biliWatchMaxAgeDays/);
  assert.throws(() => memoryForgetConfig({ decayRate: 0.9 }), /Invalid memory forget decayRate/);
  assert.throws(() => memoryForgetConfig({ checkIntervalMinutes: 10.5 }), /Invalid memory forget checkIntervalMinutes/);
  const custom = memoryForgetConfig({ biliWatchMaxAgeDays: 3, decayRate: 0.05 });
  assert.equal(custom.biliWatchMaxAgeDays, 3);
  assert.equal(custom.decayRate, 0.05);
});

test('createMemoryForgetManager persists settings, tracks state, and skips when disabled unless forced', async t => {
  await mkdir(CACHE, { recursive: true });
  const root = await mkdtemp(path.join(CACHE, 'memory-forget-unit-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const calls = [];
  const configured = [];
  const livingMemory = {
    configure: async settings => { configured.push(settings); return { decayRate: settings.enabled ? settings.decayRate : 0 }; },
    forgetInspect: async () => ({ items: { '1': { category: 'bili_watch', importance: 0.15, ageDays: 3 } }, summary: { total: 1, biliWatch: 1 } }),
    autoForget: async options => {
      calls.push(options);
      return { skipped: false, deleted: 1, biliDeleted: 1, generalDeleted: 0, decayed: 0, remaining: 0, biliRemaining: 0, deletedIds: [1] };
    },
  };

  let clock = Date.parse('2026-12-09T12:00:00.000Z');
  const manager = await createMemoryForgetManager({ root }, { livingMemory, now: () => clock });
  t.after(() => manager.close());

  assert.equal(manager.enabled, true);
  const firstRun = await manager.run({ trigger: 'auto' });
  assert.equal(firstRun.biliDeleted, 1);
  assert.equal(calls[0].decayDays, 1);
  assert.equal(calls[0].biliWatchMaxAgeDays, 2);

  clock += 12 * 3600000;
  await manager.configure({ enabled: false, biliWatchMaxAgeDays: 5 });
  assert.equal(manager.enabled, false);
  assert.equal(configured.at(-1).enabled, false);

  const skipped = await manager.run({ trigger: 'auto' });
  assert.deepEqual(skipped, { skipped: true, reason: 'disabled' });

  const forced = await manager.run({ force: true, trigger: 'manual' });
  assert.equal(forced.deleted, 1);
  assert.equal(calls[1].decayDays, 0.5);
  assert.equal(calls[1].biliWatchMaxAgeDays, 5);

  const reloaded = await createMemoryForgetManager({ root }, { livingMemory });
  t.after(() => reloaded.close());
  assert.equal(reloaded.enabled, false);
  assert.equal(reloaded.settings.biliWatchMaxAgeDays, 5);
  assert.equal(reloaded.summary().totalForgotten, 2);
  assert.equal(reloaded.summary().totalBiliForgotten, 2);
});

const pythonExe = path.join(ROOT, 'vendor/livingmemory-python/Scripts/python.exe');
test('LivingMemory auto-forget prioritizes watched bilibili videos and forgets >2 day bili_watch entries cleanly', { skip: !existsSync(pythonExe) }, async t => {
  await mkdir(CACHE, { recursive: true });
  const root = await mkdtemp(path.join(CACHE, 'livingmemory-forget-e2e-'));
  let manager;
  const dir = livingMemoryDirectory(root);
  await writeJson(path.join(dir, 'active.json'), { version: 1 });
  const livingMemory = createLivingMemory(ROOT, dir);
  t.after(async () => {
    manager?.close();
    await livingMemory.close();
    await rm(root, { recursive: true, force: true });
  });

  const nowMs = Date.parse('2026-12-09T13:00:00.000Z');
  const isoAgo = days => new Date(nowMs - days * 86400000).toISOString();

  await livingMemory.apply({
    source: { channel: 'bilibili', messageId: 'proactive_watch_old' },
    at: isoAgo(3),
    facts: [{
      text: '[2026-12-06 21:00] 看过B站视频《旧视频》',
      at: isoAgo(3),
      source: { channel: 'bilibili', messageId: 'proactive_watch_old' },
      bili: { rpid: 'proactive_watch_old', memory_type: 'video', bvid: 'BV1old0000001', thread_id: 'proactive_watch', source: 'pool' },
    }],
  });
  await livingMemory.apply({
    source: { channel: 'bilibili', messageId: 'proactive_watch_new' },
    at: isoAgo(1),
    facts: [{
      text: '[2026-12-08 21:00] 看过B站视频《新视频》',
      at: isoAgo(1),
      source: { channel: 'bilibili', messageId: 'proactive_watch_new' },
      bili: { rpid: 'proactive_watch_new', memory_type: 'video', bvid: 'BV1new0000002', thread_id: 'proactive_watch', source: 'follow' },
    }],
  });
  await livingMemory.apply({
    source: { channel: 'qq', kind: 'private', userId: '10001' },
    at: isoAgo(3),
    facts: [{ text: '用户喜欢轻松向的日常动画和猫咪视频。', at: isoAgo(3), source: { channel: 'qq', kind: 'private', userId: '10001' } }],
    todos: [{ text: '周末一起看新番第一集', at: isoAgo(120), source: { channel: 'qq', kind: 'private', userId: '10001' }, done: false }],
  });
  await livingMemory.apply({
    source: { channel: 'qq', kind: 'private', userId: '10001' },
    at: isoAgo(120),
    facts: [{ text: '很久以前随口提过一次的小事。', at: isoAgo(120), source: { channel: 'qq', kind: 'private', userId: '10001' } }],
  });

  const beforeList = await livingMemory.list();
  const beforeInspect = await livingMemory.forgetInspect(nowMs / 1000);
  const oldBili = beforeList.facts.find(row => row.bili?.bvid === 'BV1old0000001');
  const newBili = beforeList.facts.find(row => row.bili?.bvid === 'BV1new0000002');
  const normalFact = beforeList.facts.find(row => row.text.includes('日常动画'));
  const oldFact = beforeList.facts.find(row => row.text.includes('很久以前'));
  const todoRow = beforeList.todos[0];

  assert.equal(beforeInspect.items[String(oldBili.id)].category, 'bili_watch');
  assert.equal(beforeInspect.items[String(oldBili.id)].importance, 0.15);
  assert.equal(beforeInspect.items[String(newBili.id)].importance, 0.15);
  assert.equal(beforeInspect.items[String(normalFact.id)].importance, 0.5);
  assert.equal(beforeInspect.items[String(todoRow.id)].importance, 0.7);
  assert.ok(beforeInspect.items[String(newBili.id)].importance < beforeInspect.items[String(normalFact.id)].importance);

  manager = await createMemoryForgetManager({ root }, { livingMemory, now: () => nowMs });

  // Run 20 days of decay in steps so the 120-day-old general fact decays below 0.25 while 3-day bili_watch is forgotten immediately on >2 days rule
  const run1 = await manager.run({ trigger: 'auto', now: nowMs });
  assert.equal(run1.biliDeleted, 1);
  assert.deepEqual(run1.deletedIds, [oldBili.id]);

  // Simulate 25 more days passing without aging the 1-day-old bili_watch beyond threshold if we only check decay speed via direct autoForget
  const afterRun1Inspect = await livingMemory.forgetInspect(nowMs / 1000);
  const newBiliImpAfter1DayDecay = afterRun1Inspect.items[String(newBili.id)].importance;
  const normalFactImpAfter1DayDecay = afterRun1Inspect.items[String(normalFact.id)].importance;
  assert.ok(newBiliImpAfter1DayDecay < 0.15);
  assert.ok((0.15 - newBiliImpAfter1DayDecay) / 0.15 > (0.5 - normalFactImpAfter1DayDecay) / 0.5);

  const run2 = await livingMemory.autoForget({
    ...DEFAULT_MEMORY_FORGET_SETTINGS,
    decayDays: 25,
    now: nowMs / 1000,
  });
  // After 26 days of decay, oldFact (age 120d > 90d, imp < 0.25) should be forgotten, while todo (protected) & normalFact (age 3d <= 90d) survive!
  assert.equal(run2.generalDeleted, 1);
  assert.deepEqual(run2.deletedIds, [oldFact.id]);

  const finalList = await livingMemory.list();
  assert.equal(finalList.facts.some(row => row.id === oldBili.id), false);
  assert.equal(finalList.facts.some(row => row.id === oldFact.id), false);
  assert.equal(finalList.facts.some(row => row.id === newBili.id), true);
  assert.equal(finalList.facts.some(row => row.id === normalFact.id), true);
  assert.equal(finalList.todos.length, 1);

  const status = await livingMemory.status();
  assert.equal(status.records, 3);
  assert.equal(status.vectors, status.records);
  assert.equal(status.graphVectors, status.records);
});

test('LivingMemory tiers ephemeral daily facts as most forgettable, protects core facts, and recalls scope-bound recent ephemeral facts', { skip: !existsSync(pythonExe) }, async t => {
  await mkdir(CACHE, { recursive: true });
  const root = await mkdtemp(path.join(CACHE, 'livingmemory-tier-e2e-'));
  const dir = livingMemoryDirectory(root);
  await writeJson(path.join(dir, 'active.json'), { version: 1 });
  const livingMemory = createLivingMemory(ROOT, dir);
  t.after(async () => {
    await livingMemory.close();
    await rm(root, { recursive: true, force: true });
  });

  const nowMs = Date.parse('2026-12-10T09:15:00.000Z');
  const isoAgo = hours => new Date(nowMs - hours * 3600000).toISOString();

  await livingMemory.apply({
    source: { channel: 'qq', kind: 'private', userId: '111111' },
    at: isoAgo(1.5),
    facts: [
      { text: '清欢度早上已经吃过早饭了', tier: 'ephemeral', at: isoAgo(1.5), source: { channel: 'qq', kind: 'private', userId: '111111' } },
      { text: '清欢度对海鲜轻微过敏，长期忌口', tier: 'core', at: isoAgo(240), source: { channel: 'qq', kind: 'private', userId: '111111' } },
      { text: '清欢度这周在看推理小说', at: isoAgo(24), source: { channel: 'qq', kind: 'private', userId: '111111' } },
    ],
  });
  await livingMemory.apply({
    source: { channel: 'qq', kind: 'private', userId: '111111' },
    at: isoAgo(30),
    facts: [
      { text: '昨天临时下楼取了个快递', tier: 'ephemeral', at: isoAgo(30), source: { channel: 'qq', kind: 'private', userId: '111111' } },
      ...Array.from({ length: 14 }, (_, idx) => ({
        text: `安心陪伴聊天测试记录第${idx + 1}条：今天心情平稳安稳`,
        at: isoAgo(48 + idx),
        source: { channel: 'qq', kind: 'private', userId: '111111' },
      })),
    ],
  });

  const inspectBefore = await livingMemory.forgetInspect(nowMs / 1000);
  const allBefore = await livingMemory.list();
  const todayEphemeral = allBefore.facts.find(row => row.text.includes('吃过早饭'));
  const oldEphemeral = allBefore.facts.find(row => row.text.includes('取了个快递'));
  const coreFact = allBefore.facts.find(row => row.text.includes('长期忌口'));
  const normalFact = allBefore.facts.find(row => row.text.includes('推理小说'));

  assert.equal(inspectBefore.items[String(todayEphemeral.id)].category, 'ephemeral');
  assert.equal(inspectBefore.items[String(todayEphemeral.id)].importance, 0.15);
  assert.equal(inspectBefore.items[String(coreFact.id)].category, 'core');
  assert.equal(inspectBefore.items[String(coreFact.id)].importance, 0.75);
  assert.equal(inspectBefore.items[String(normalFact.id)].importance, 0.5);

  // Semantic query unrelated to breakfast ("安心，我陪你") still recalls today's owner-private ephemeral fact,
  // while never leaking it to a group or guest scope.
  const ownerRecall = await livingMemory.recall('安心，我陪你', {
    recentEphemeralHours: 24,
    now: nowMs / 1000,
    ephemeralScope: { channel: 'qq', kind: 'private', userId: '111111', owner: true, ownerQQ: '111111', ownerWechat: '' },
  });
  assert.equal(ownerRecall.facts.some(row => row.id === todayEphemeral.id), true);
  assert.equal(ownerRecall.facts.some(row => row.id === oldEphemeral.id), false);

  const groupRecall = await livingMemory.recall('安心，我陪你', {
    recentEphemeralHours: 24,
    now: nowMs / 1000,
    ephemeralScope: { channel: 'qq', kind: 'group', groupId: '555555', userId: '111111', owner: true, ownerQQ: '111111', ownerWechat: '' },
  });
  assert.equal(groupRecall.facts.some(row => row.id === todayEphemeral.id), false);

  // Editing tier updates importance.
  await livingMemory.apply({
    source: { channel: 'qq', kind: 'private', userId: '111111' },
    at: new Date(nowMs).toISOString(),
    edits: [{ id: normalFact.id, text: normalFact.text, tier: 'core' }],
  });
  const afterEdit = await livingMemory.forgetInspect(nowMs / 1000);
  assert.equal(afterEdit.items[String(normalFact.id)].category, 'core');
  assert.equal(afterEdit.items[String(normalFact.id)].importance, 0.75);

  // Auto-forget removes oldEphemeral (> 1 day), keeps todayEphemeral (1.5h <= 1 day) and core facts (protected >= 0.60).
  const forgetRes = await livingMemory.autoForget({
    ...DEFAULT_MEMORY_FORGET_SETTINGS,
    decayDays: 1,
    now: nowMs / 1000,
  });
  assert.equal(forgetRes.ephemeralDeleted, 1);
  assert.deepEqual(forgetRes.deletedIds, [oldEphemeral.id]);
  const inspectAfter = await livingMemory.forgetInspect(nowMs / 1000);
  assert.equal(inspectAfter.items[String(coreFact.id)].importance, 0.75);
  assert.ok(inspectAfter.items[String(todayEphemeral.id)].importance < 0.15);
});
