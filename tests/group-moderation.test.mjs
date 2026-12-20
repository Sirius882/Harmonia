import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { CACHE, loadConfig } from '../lib/config.mjs';
import { getQQReviewHistory } from '../adapters/qq.mjs';
import { reviewGroup } from '../brain/moderation.mjs';
import { createDelivery } from '../lib/delivery.mjs';
import { createScheduledDelivery } from '../lib/scheduled-delivery.mjs';
import { scheduledMessage } from '../lib/scheduled-turn.mjs';
import { wakeMessage } from '../lib/wake-turn.mjs';
import { createGroupModerationSettings } from '../lib/group-moderation-settings.mjs';
import { readJson } from '../lib/store.mjs';

const guest = { channel: 'qq', kind: 'group', groupId: '333333', userId: '444444' };
const owner = { ...guest, userId: '111111' };

async function fixture(t, setting, { rejectOutput = false, failHistoryAt, modelUnavailable = false } = {}) {
  await mkdir(CACHE, { recursive: true });
  const root = await mkdtemp(path.join(CACHE, 'group-moderation-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'fixture.env');
  await writeFile(file, 'OWNER_QQ_ID=111111\nBOT_QQ_ID=222222\nQQ_GROUP_ALLOWLIST=333333\n'
    + (setting === undefined ? '' : 'ENABLE_GROUP_MODERATION=' + setting + '\n'));
  const config = { ...loadConfig(file), root };
  const events = [], status = { completed: 0, failed: 0 };
  const historyRows = Array.from({ length: 8 }, (_, i) => ({
    message_type: 'group', group_id: guest.groupId, message_id: i + 1, user_id: guest.userId,
    time: Math.floor(Date.now() / 1000) - 10 + i, message: 'history-' + (i + 1),
  }));
  let historyCalls = 0;
  const reviewHistory = message => getQQReviewHistory(message, async action => {
    assert.equal(action, 'get_group_msg_history');
    events.push('history');
    if (++historyCalls === failHistoryAt) throw new Error('Fixture group history unavailable');
    return { messages: historyRows };
  }, config);
  const review = (message, _config, _request, history) => {
    assert.equal(config.groupModerationEnabled, true, 'Disabled delivery invoked review');
    return reviewGroup(message, config, async (_url, { body }) => {
      const { userId, history, text } = JSON.parse(JSON.parse(body).content[0].text);
      const expected = text === 'history-8' ? historyRows.slice(-7, -1) : historyRows.slice(-7);
      assert.deepEqual(history.map(row => row.text), expected.map(row => row.message));
      const output = userId === 'scheduled-output';
      events.push(output ? 'review-output' : 'review-input');
      if (modelUnavailable) throw new Error('Fixture reviewer unavailable');
      return { ok: true, json: async () => ({ decision: output && rejectOutput ? 'APPROVE with explanation' : 'APPROVE' }) };
    }, history);
  };
  const prompts = [];
  const deliver = createDelivery(config, async message => {
    events.push('brain');
    prompts.push(message.text);
    return { bubbles: ['fixture response'] };
  }, status, { review: (message, history) => review(message, config, undefined, history) });
  const send = async () => { events.push('send'); };
  const runGroupTask = messageFactory => createScheduledDelivery(config, {
    deliver, messageFactory, review,
    schedules: { isRunning: async () => true, reserveSend: async () => { events.push('reserve'); } },
    qq: {
      reviewHistory: message => {
        assert.equal(config.groupModerationEnabled, true, 'Disabled task requested review history');
        return reviewHistory(message);
      },
      sendScheduled: send,
    },
  })({ id: 'fixture-task', origin: owner, title: 'fixture reminder', prompt: 'fixture prompt' }, 'fixture-run');
  const receipts = () => readJson(path.join(root, 'runtime/receipts.json'));
  return { config, events, deliver, reviewHistory, send, runGroupTask, receipts, prompts };
}

const groupMessage = { ...guest, id: '100', text: 'fixture input', mentioned: true };
const groupReceipt = 'qq:group:333333:100';

test('missing group moderation setting keeps the existing enabled default', async t => {
  const f = await fixture(t);
  assert.equal(f.config.groupModerationEnabled, true);
});

test('disabled group input skips history and review, while direct history calls still enforce the allowlist', async t => {
  const f = await fixture(t, '0');
  assert.equal(f.config.groupModerationEnabled, false);
  await f.deliver(groupMessage, { prepare: async () => { f.events.push('prepare'); },
    reviewHistory: () => { f.events.push('unexpected-history'); return []; }, send: f.send });
  assert.deepEqual(f.events, ['prepare', 'brain', 'send']);
  assert.equal((await f.receipts())[groupReceipt].review, 'skipped-disabled');
  assert.deepEqual(await f.reviewHistory(groupMessage), []);
  await assert.rejects(f.reviewHistory({ ...groupMessage, groupId: '999999' }), /outside allowlist/);
  const decision = await reviewGroup({ ...groupMessage, images: [path.join(f.config.root, 'missing.png')] }, f.config,
    () => { assert.fail('Disabled review called the model'); });
  assert.deepEqual(decision, { approved: true, skipped: true, reason: 'skipped-disabled' });
  assert.deepEqual(f.events, ['prepare', 'brain', 'send']);
});

test('enabled group input uses native history and fails closed when history or the reviewer fails', async t => {
  for (const [name, options, expected] of [
    ['approved', {}, ['history', 'review-input', 'brain', 'send']],
    ['history unavailable', { failHistoryAt: 1 }, ['history']],
    ['reviewer unavailable', { modelUnavailable: true }, ['history', 'review-input']],
  ]) await t.test(name, async sub => {
    const f = await fixture(sub, '1', options);
    await f.deliver(groupMessage, { prepare: async () => {}, reviewHistory: () => f.reviewHistory(groupMessage), send: f.send });
    assert.deepEqual(f.events, expected);
    const receipt = (await f.receipts())[groupReceipt];
    if (options.failHistoryAt) assert.equal(receipt.failedStage, 'moderation');
    else if (options.modelUnavailable) assert.equal(receipt.state, 'blocked');
    else assert.equal(receipt.state, 'completed');
  });
});

test('enabled moderation still skips owner mentions and private chats', async t => {
  const f = await fixture(t, '1', { failHistoryAt: 1, modelUnavailable: true });
  const ownerMention = { ...groupMessage, userId: owner.userId };
  await f.deliver(ownerMention, { prepare: async () => {}, reviewHistory: () => f.reviewHistory(ownerMention), send: f.send });
  await f.deliver({ ...groupMessage, id: '101', kind: 'private', groupId: '' }, { prepare: async () => {},
    reviewHistory: () => { assert.fail('Private chat requested review history'); }, send: f.send });
  assert.deepEqual(f.events, ['brain', 'send', 'brain', 'send']);
});

for (const [label, factory, isWake] of [['scheduled', scheduledMessage, false], ['wake', wakeMessage, true]]) {
  test(label + ' group delivery skips native review history and both reviews when disabled', async t => {
    const f = await fixture(t, '0', { failHistoryAt: 1, modelUnavailable: true });
    assert.equal(await f.runGroupTask(factory), 'sent');
    assert.deepEqual(f.events, isWake ? ['brain', 'reserve', 'send'] : ['brain', 'send']);
    assert.doesNotMatch(f.prompts[0], /history-8/);
  });

  test(label + ' group delivery restores required input and output reviews when enabled', async t => {
    const f = await fixture(t, '1');
    assert.equal(await f.runGroupTask(factory), 'sent');
    const expected = ['history', 'review-input', 'brain', 'history', 'review-output'];
    if (isWake) expected.push('reserve');
    assert.deepEqual(f.events, [...expected, 'send']);
    assert.equal(f.prompts[0].includes('history-8'), isWake);
  });

  test(label + ' group delivery blocks malformed output approval without sending', async t => {
    const f = await fixture(t, '1', { rejectOutput: true });
    assert.deepEqual(await f.runGroupTask(factory), isWake ? { state: 'blocked', reason: 'rejected-or-invalid' } : 'blocked');
    assert.equal(f.events.at(-1), 'review-output');
  });

  test(label + ' group delivery fails closed when output history is unavailable', async t => {
    const f = await fixture(t, '1', { failHistoryAt: 2 });
    assert.deepEqual(await f.runGroupTask(factory), isWake ? { state: 'failed-or-uncertain', reason: 'send/Error' } : 'failed-or-uncertain');
    assert.equal(f.events.at(-1), 'history');
    assert.ok(f.events.includes('brain'));
    assert.ok(!f.events.includes('review-output'));
  });
}


test('the live switch changes ordinary input review without rebuilding delivery', async t => {
  const f = await fixture(t, '0');
  const settings = await createGroupModerationSettings(f.config);
  const transport = { prepare: async () => {}, reviewHistory: () => f.reviewHistory(groupMessage), send: f.send };
  await f.deliver(groupMessage, transport);
  assert.deepEqual(f.events.splice(0), ['brain', 'send']);
  await settings.configure(true);
  await f.deliver({ ...groupMessage, id: '101' }, transport);
  assert.deepEqual(f.events, ['history', 'review-input', 'brain', 'send']);
});

test('scheduled output uses the live setting if changed during inference', async t => {
  const f = await fixture(t, '0');
  const settings = await createGroupModerationSettings(f.config);
  const events = [];
  const status = { completed: 0, failed: 0 };
  const deliver = createDelivery(f.config, async () => {
    events.push('brain');
    await settings.configure(true);
    return { bubbles: ['fixture response'] };
  }, status, { review: () => assert.fail('The input was processed with review off') });
  const run = createScheduledDelivery(f.config, {
    deliver,
    schedules: { isRunning: async () => true },
    qq: { reviewHistory: async () => { events.push('history'); return []; }, sendScheduled: async () => events.push('send') },
    review: async () => { events.push('review-output'); return { approved: true }; },
  });
  assert.equal(await run({ id: 'fixture-task', origin: owner, title: 'fixture reminder', prompt: 'fixture prompt' }, 'switch-run'), 'sent');
  assert.deepEqual(events, ['brain', 'history', 'review-output', 'send']);
});
