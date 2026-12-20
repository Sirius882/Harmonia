import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { CACHE } from '../lib/config.mjs';
import { readJson, writeJson } from '../lib/store.mjs';
import { createDelivery } from '../lib/delivery.mjs';
import { runWechat } from '../adapters/wechat.mjs';

async function fixture(t) {
  await mkdir(CACHE, { recursive: true });
  const root = await mkdtemp(path.join(CACHE, 'test-wechat-recovery-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = { root, cache: path.join(root, '.cache'), env: {}, ownerWechat: 'owner', wechatUsers: [], bubbleDelay: 0 };
  await writeJson(path.join(root, 'runtime/wechat-auth.json'), { token: 'fixture', baseUrl: 'https://ilinkai.weixin.qq.com' });
  return config;
}

for (const [name, corrupt] of [['zeroed', Buffer.alloc(120)], ['wrong type', Buffer.from('{"buf":null}')], ['null', Buffer.from('null')]]) {
  test(`WeChat recovers a ${name} cursor while preserving receipts and suppressing replay`, async t => {
    const config = await fixture(t);
    const cursorFile = path.join(config.root, 'runtime/wechat-cursor.json');
    await writeFile(cursorFile, corrupt);
    const oldReceipt = { state: 'failed-or-uncertain', at: new Date().toISOString() };
    const oldKey = 'wechat:private:owner:old';
    const receiptsFile = path.join(config.root, 'runtime/receipts.json');
    await writeJson(receiptsFile, { [oldKey]: oldReceipt });
    const abort = new AbortController(), status = { completed: 0, failed: 0 }, sent = [];
    let polls = 0, inferred = 0;
    const client = {
      notifyStart: async () => {}, notifyStop: async () => {},
      getUpdates: async buf => {
        if (polls++) { abort.abort(); return { ret: 0, msgs: [], get_updates_buf: 'unused' }; }
        assert.equal(buf, '');
        return { ret: 0, get_updates_buf: 'recovered', msgs: ['old', 'new'].map(message_id => ({
          message_type: 1, message_id, from_user_id: 'owner', context_token: 'fixture-context',
          create_time_ms: Date.now(), item_list: [{ type: 1, text_item: { text: 'hello' } }],
        })) };
      },
      sendMessage: async message => sent.push(message),
    };
    const deliver = createDelivery(config, async () => { inferred++; return { bubbles: ['reply'] }; }, status);
    await runWechat(config, deliver, status, abort.signal, () => client);
    assert.equal(inferred, 1);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].contextToken, 'fixture-context');
    assert.deepEqual((await readJson(receiptsFile))[oldKey], oldReceipt);
    assert.equal((await readJson(receiptsFile))['wechat:private:owner:new'].state, 'completed');
    assert.equal((await readJson(cursorFile)).buf, 'recovered');
    const copies = await readdir(config.cache);
    assert.equal(copies.length, 1);
    assert.deepEqual(await readFile(path.join(config.cache, copies[0])), corrupt);
  });
}

test('WeChat resumes a valid cursor without resetting or quarantining it', async t => {
  const config = await fixture(t), abort = new AbortController();
  const cursorFile = path.join(config.root, 'runtime/wechat-cursor.json');
  await writeJson(cursorFile, { buf: 'last-confirmed' });
  await runWechat(config, async () => {}, {}, abort.signal, () => ({
    notifyStart: async () => {}, notifyStop: async () => {}, getUpdates: async buf => {
      assert.equal(buf, 'last-confirmed'); abort.abort(); return { ret: 0, msgs: [], get_updates_buf: 'unused' };
    },
  }));
  assert.equal((await readJson(cursorFile)).buf, 'last-confirmed');
  await assert.rejects(readdir(config.cache), { code: 'ENOENT' });
});

test('WeChat distinguishes stale credentials from malformed local auth state', async t => {
  const config = await fixture(t), status = {};
  await assert.rejects(runWechat(config, async () => {}, status, new AbortController().signal, () => ({
    notifyStart: async () => {}, notifyStop: async () => {}, getUpdates: async () => ({ ret: -14, msgs: [] }),
  })), { code: 'WECHAT_AUTH_REQUIRED' });
  assert.equal(status.wechat, 'login-required');
  await writeFile(path.join(config.root, 'runtime/wechat-auth.json'), Buffer.alloc(120));
  await assert.rejects(runWechat(config, async () => {}, {}, new AbortController().signal), SyntaxError);
  await writeJson(path.join(config.root, 'runtime/wechat-auth.json'), {});
  await assert.rejects(runWechat(config, async () => {}, {}, new AbortController().signal), { code: 'WECHAT_AUTH_REQUIRED' });
});


test('WeChat outgoing Lily messages strip trailing Chinese period while leaving work replies verbatim', async t => {
  const config = await fixture(t);
  const { sendScheduledWechat } = await import('../adapters/wechat.mjs');
  const abort = new AbortController(), status = { completed: 0, failed: 0 }, sent = [];
  await writeJson(path.join(config.root, 'runtime/wechat-contacts.json'), { owner: { contextToken: 'ctx' } });
  let polls = 0;
  const client = () => ({
    notifyStart: async () => {}, notifyStop: async () => {},
    getUpdates: async () => {
      if (polls++) { abort.abort(); return { ret: 0, msgs: [], get_updates_buf: 'end' }; }
      return { ret: 0, get_updates_buf: 'b1', msgs: [
        { message_type: 1, message_id: 'chat-1', from_user_id: 'owner', context_token: 'ctx',
          create_time_ms: Date.now(), item_list: [{ type: 1, text_item: { text: '你好' } }] },
        { message_type: 1, message_id: 'work-1', from_user_id: 'owner', context_token: 'ctx',
          create_time_ms: Date.now(), item_list: [{ type: 1, text_item: { text: '_任务' } }] },
      ] };
    },
    sendMessage: async message => sent.push(message.text),
  });
  const deliver = createDelivery(config, message => message.commandText === '_任务'
    ? { bubbles: ['任务完成。'], textOnly: true, verbatim: true }
    : { bubbles: ['晚上好。', '今天挺安静的。'] }, status);
  await runWechat(config, deliver, status, abort.signal, client);
  await sendScheduledWechat(config, { channel: 'wechat', kind: 'private', userId: 'owner' }, { bubbles: ['早安。'] }, undefined, client);
  assert.deepEqual(sent, ['晚上好', '今天挺安静的', '任务完成。', '早安']);
});
