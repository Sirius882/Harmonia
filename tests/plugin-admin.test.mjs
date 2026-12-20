import { createGroupModerationSettings } from '../lib/group-moderation-settings.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { CACHE } from '../lib/config.mjs';
import { createPluginAdmin } from '../lib/plugin-admin.mjs';
import { createWake } from '../lib/wake.mjs';
import { createMemoryForgetManager } from '../lib/memory-forget.mjs';

test('local plugin panels require their own token and only accept validated controls', async t => {
  await mkdir(CACHE, { recursive: true });
  const root = await mkdtemp(path.join(CACHE, 'plugin-admin-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  let handler;
  const server = createServer((req, res) => void handler(req, res));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const config = { root, port: server.address().port, groups: [] };
  const wake = await createWake(config);
  t.after(() => wake.close());
  const calls = [];
  const livingMemory = {
    status: async () => ({ records: 1 }),
    list: async () => ({ facts: [{ id: 1, text: 'only-local' }], todos: [] }),
    apply: async changes => { calls.push(changes); return (changes.edits?.[0]?.expected ?? 'only-local') !== 'stale'; },
    configure: async () => ({ decayRate: 0.03 }),
    forgetInspect: async () => ({ items: { '1': { category: 'fact', importance: 0.5, ageDays: 1 } }, summary: { total: 1, biliWatch: 0, facts: 1, todos: 0 } }),
    autoForget: async () => ({ skipped: false, deleted: 1, biliDeleted: 1, generalDeleted: 0, decayed: 0, remaining: 1, biliRemaining: 0, deletedIds: [] }),
  };
  const memoryForget = await createMemoryForgetManager(config, { livingMemory });
  t.after(() => memoryForget.close());
  handler = await createPluginAdmin(config, { wake, livingMemory, memoryForget });
  const token = await readFile(path.join(root, 'runtime/plugin-admin.token'), 'utf8');
  const req = (page, options) => fetch(`http://127.0.0.1:${config.port}/plugins/api/${page}`, options);
  assert.equal((await req('memory')).status, 401);
  const headers = { Authorization: `Bearer ${token}` };
  assert.equal((await req('memory', { headers: { ...headers, Origin: 'http://example.invalid' } })).status, 403);
  assert.equal((await (await req('memory', { headers })).json()).memories.facts[0].text, 'only-local');
  const post = (page, body) => req(page, { method: 'POST', headers, body: JSON.stringify(body) });
  assert.equal((await post('wake', { enabled: false })).status, 200);
  assert.equal((await wake.options()).enabled, false);
  assert.equal((await post('wake', { ownerQQ: '123456' })).status, 400);
  assert.equal((await post('memory', { action: 'forget', id: 1, expected: 'stale' })).status, 409);
  assert.equal((await post('memory', { action: 'edit', id: 1, expected: 'only-local', text: 'corrected' })).status, 200);
  assert.deepEqual(calls[1].edits, [{ id: 1, expected: 'only-local', text: 'corrected' }]);
  const longText = '长段落🙂\n'.repeat(12000) + '末行';
  assert.ok(Buffer.byteLength(longText) > 65536);
  assert.equal((await post('memory', { action: 'add', collection: 'facts', text: longText })).status, 200);
  assert.equal(calls[2].facts[0].text, longText);
  assert.equal((await post('memory', { action: 'edit', id: 1, expected: longText, text: longText + '修订' })).status, 200);
  assert.deepEqual(calls[3].edits, [{ id: 1, expected: longText, text: longText + '修订' }]);
  assert.equal((await post('memory', { action: 'forget', id: 1, expected: longText })).status, 200);
  assert.equal((await post('memory', { action: 'add', collection: 'facts', text: ' \n ' })).status, 400);
  assert.equal((await post('wake', { text: longText })).status, 413);
  const origin = `http://127.0.0.1:${config.port}`;
  const memGet = await (await req('memory', { headers })).json();
  assert.equal(memGet.autoForget.biliWatchMaxAgeDays, 2);
  assert.equal(memGet.forgetMeta.items['1'].category, 'fact');
  assert.equal((await req('memory', { method: 'POST', headers, body: JSON.stringify({ action: 'configure-forget', settings: { biliWatchMaxAgeDays: 4 } }) })).status, 403);
  const cfgRes = await req('memory', { method: 'POST', headers: { ...headers, Origin: origin }, body: JSON.stringify({ action: 'configure-forget', settings: { biliWatchMaxAgeDays: 4 } }) });
  assert.equal(cfgRes.status, 200);
  assert.equal((await cfgRes.json()).autoForget.biliWatchMaxAgeDays, 4);
  const runRes = await req('memory', { method: 'POST', headers: { ...headers, Origin: origin }, body: JSON.stringify({ action: 'run-forget' }) });
  assert.equal(runRes.status, 200);
  assert.equal((await runRes.json()).result.biliDeleted, 1);
  const ovRes = await req('overview/memory-forget', { method: 'POST', headers: { ...headers, Origin: origin }, body: JSON.stringify({ enabled: false }) });
  assert.equal(ovRes.status, 200);
  assert.equal((await ovRes.json()).enabled, false);
});

test('console exposes live status and operational logs through local authenticated routes', async t => {
  await mkdir(CACHE, { recursive: true });
  const root = await mkdtemp(path.join(CACHE, 'console-'));
  let handler;
  const server = createServer((req, res) => void handler(req, res));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  });
  const config = { root, cache: root, port: server.address().port };
  config.groupModerationEnabled = false;
  const moderationSettings = await createGroupModerationSettings(config);
  handler = await createPluginAdmin(config, { moderationSettings, runtimeStatus: () => ({ qqConnected: true, brainReady: true }) });
  const token = await readFile(path.join(root, 'runtime/plugin-admin.token'), 'utf8');
  const auth = { Authorization: `Bearer ${token}` };
  const at = '2026-11-21T02:00:00.000Z';
  await Promise.all([
    writeFile(path.join(root, 'service.err.log'), '[qq] turn PRIVATE_ID failed at send (TIMEOUT); no automatic resend\nprivate message / credentials\n'),
    writeFile(path.join(root, 'runtime/receipts.json'), JSON.stringify({ 'qq:private:PRIVATE_ID': { at, state: 'failed-or-uncertain', failedStage: 'send', errorCode: 'TIMEOUT', message: 'private' } })),
    writeFile(path.join(root, 'runtime/autostart-state.json'), JSON.stringify({ checkedAt: at, error: 'private error detail' })),
    writeFile(path.join(root, 'runtime/schedules.json'), JSON.stringify({ tasks: [{ title: '日报', skill: 'timely-search', prompt: 'private prompt', state: 'active', trigger: { kind: 'daily', details: 'private' } }] })),
  ]);
  const api = (page, headers = auth) => fetch(`http://127.0.0.1:${config.port}/plugins/api/${page}`, { headers });
  assert.equal((await api('logs', {})).status, 401);
  assert.equal((await api('overview', { ...auth, Origin: 'https://example.invalid' })).status, 403);
  assert.equal((await api('logs?source=../../runtime/plugin-admin.token')).status, 400);
  const overview = await (await api('overview')).json();
  assert.equal(overview.status.qqConnected, true);
  assert.equal(overview.links.snowluma, 'http://127.0.0.1:5099');
  assert.deepEqual(overview.groupModeration, { enabled: false, writable: true });
  const origin = `http://127.0.0.1:${config.port}`;
  const switchModeration = (enabled, headers) => fetch(`${origin}/plugins/api/overview/group-moderation`, {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled }),
  });
  assert.equal((await switchModeration(true, { Origin: origin })).status, 401);
  assert.equal((await switchModeration(true, auth)).status, 403);
  assert.equal((await switchModeration('true', { ...auth, Origin: origin })).status, 400);
  assert.deepEqual(await (await switchModeration(true, { ...auth, Origin: origin })).json(), { enabled: true });
  assert.equal(config.groupModerationEnabled, true);
  assert.deepEqual((await (await api('overview')).json()).groupModeration, { enabled: true, writable: true });
  assert.equal((await createGroupModerationSettings({ ...config, groupModerationEnabled: false })).enabled, true);
  assert.deepEqual(overview.startup, { checkedAt: at, hasError: true });
  assert.deepEqual(await (await api('logs')).json(), { entries: [{ channel: 'qq', at, state: 'failed-or-uncertain', stage: 'send', code: 'TIMEOUT' }] });
  assert.deepEqual(await (await api('logs?source=bridge-err')).json(), { entries: [{ text: 'QQ · send · TIMEOUT' }] });
  assert.deepEqual(await (await api('logs?source=bridge-out')).json(), { entries: [], missing: true });
  assert.deepEqual(await (await api('schedules')).json(), { tasks: [{ title: '日报', state: 'active', skill: 'timely-search', trigger: 'daily' }] });
});
