import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { WebSocket } from 'ws';
import { CACHE, loadConfig } from '../lib/config.mjs';
import { createGroupReplySettings, DEFAULT_GROUP_REPLY_SETTINGS, groupReplyConfig } from '../lib/group-reply-settings.mjs';
import { createPluginAdmin } from '../lib/plugin-admin.mjs';
import { createQQ, shouldRespond } from '../adapters/qq.mjs';
import { readJson } from '../lib/store.mjs';

async function fixture(t, envContent = '') {
  await mkdir(CACHE, { recursive: true });
  const root = await mkdtemp(path.join(CACHE, 'group-reply-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const envFile = path.join(root, 'test.env');
  await writeFile(envFile, [
    'OWNER_QQ_ID=111111',
    'BOT_QQ_ID=222222',
    'QQ_GROUP_ALLOWLIST=333333,444444',
    `ONEBOT_ACCESS_TOKEN=${'a'.repeat(32)}`,
    envContent,
  ].filter(Boolean).join('\n') + '\n');
  return { ...loadConfig(envFile), root, cache: root };
}

test('groupReplyConfig validates schema, bounds, and initializes from env without writing prematurely', async t => {
  const config = await fixture(t, [
    'GROUP_REPLY_PROBABILITY=0.08',
    'GROUP_OWNER_REPLY_PROBABILITY=0.25',
    'GROUP_GUEST_REPLY_PROBABILITIES=333333:0.12',
    'GROUP_OWNER_REPLY_PROBABILITIES=444444:0.5',
    'GROUP_COOLDOWN_MS=45000',
    'GROUP_DIRECT_COOLDOWN_MS=5000',
  ].join('\n'));

  assert.throws(() => groupReplyConfig({ defaultGuestProbability: -0.01 }), /defaultGuestProbability/);
  assert.throws(() => groupReplyConfig({ defaultOwnerProbability: 1.01 }), /defaultOwnerProbability/);
  assert.throws(() => groupReplyConfig({ cooldownMs: 1.5 }), /cooldownMs/);
  assert.throws(() => groupReplyConfig({ directCooldownMs: 600001 }), /directCooldownMs/);
  assert.throws(() => groupReplyConfig({ unknownField: 1 }), /Invalid group reply field/);
  assert.throws(() => groupReplyConfig({ groups: { bad: { guestProbability: 0.1 } } }), /groupId/);
  assert.throws(() => groupReplyConfig({ groups: { '333333': { extra: 1 } } }), /Invalid group reply field/);

  const settings = await createGroupReplySettings(config);
  assert.deepEqual(settings.get(), {
    defaultGuestProbability: 0.08,
    defaultOwnerProbability: 0.25,
    cooldownMs: 45000,
    directCooldownMs: 5000,
    groups: {
      '333333': { guestProbability: 0.12 },
      '444444': { ownerProbability: 0.5 },
    },
  });
  assert.equal(await readJson(path.join(config.root, 'runtime/group-reply-settings.json'), null), null);

  const guest333 = { channel: 'qq', kind: 'group', groupId: '333333', userId: '555555', direct: false };
  const owner333 = { ...guest333, userId: '111111' };
  const guest444 = { ...guest333, groupId: '444444' };
  const owner444 = { ...guest444, userId: '111111' };

  assert.equal(shouldRespond(guest333, config, 0, () => 0.119, 100000), true);
  assert.equal(shouldRespond(guest333, config, 0, () => 0.12, 100000), false);
  assert.equal(shouldRespond(owner333, config, 0, () => 0.249, 100000), true);
  assert.equal(shouldRespond(owner333, config, 0, () => 0.25, 100000), false);
  assert.equal(shouldRespond(guest444, config, 0, () => 0.079, 100000), true);
  assert.equal(shouldRespond(guest444, config, 0, () => 0.08, 100000), false);
  assert.equal(shouldRespond(owner444, config, 0, () => 0.499, 100000), true);
  assert.equal(shouldRespond(owner444, config, 0, () => 0.5, 100000), false);
  assert.equal(shouldRespond({ ...guest333, direct: true }, config, 100000 - 5000, () => 1, 100000), true);
  assert.equal(shouldRespond({ ...guest333, direct: true }, config, 100000 - 4999, () => 0, 100000), false);
});

test('groupReplySettings live updates persist, sync config, and support clearing back to global defaults', async t => {
  const config = await fixture(t);
  const settings = await createGroupReplySettings(config);
  assert.deepEqual(settings.get(), DEFAULT_GROUP_REPLY_SETTINGS);

  await settings.configureGroup('333333', { guestProbability: 0, ownerProbability: 0.6 });
  await settings.configureDefaults({ defaultGuestProbability: 0.15, cooldownMs: 10000 });

  const guest333 = { channel: 'qq', kind: 'group', groupId: '333333', userId: '555555', direct: false };
  const guest444 = { ...guest333, groupId: '444444' };
  const owner333 = { ...guest333, userId: '111111' };
  // Group 333333 guest is pinned to 0%, never responds to idle chatter; 444444 inherits updated 15%.
  assert.equal(shouldRespond(guest333, config, 0, () => 0, 50000), false);
  assert.equal(shouldRespond({ ...guest333, mentioned: true }, config, 50000, () => 1, 50000), true);
  assert.equal(shouldRespond(owner333, config, 0, () => 0.59, 50000), true);
  assert.equal(shouldRespond(guest444, config, 0, () => 0.149, 50000), true);
  assert.equal(shouldRespond(guest444, config, 40000, () => 0, 50000), true);
  assert.equal(shouldRespond(guest444, config, 40001, () => 0, 50000), false);

  // Clearing group 333333 guest override reverts it to the current default (15%) while keeping owner 60%.
  await settings.configureGroup('333333', { guestProbability: null });
  assert.equal(shouldRespond(guest333, config, 0, () => 0.149, 50000), true);
  assert.equal(shouldRespond(owner333, config, 0, () => 0.59, 50000), true);

  // Clearing both fields removes the group entry cleanly and survives reload.
  await settings.configureGroup('333333', { ownerProbability: null });
  assert.deepEqual(settings.get().groups, {});

  const reloadedConfig = await fixture(t);
  reloadedConfig.root = config.root;
  const reloaded = await createGroupReplySettings(reloadedConfig);
  assert.equal(reloadedConfig.probability, 0.15);
  assert.equal(reloadedConfig.cooldown, 10000);
  assert.deepEqual(reloaded.get(), settings.get());
});

test('console /plugins/api/group-reply enforces auth/origin, enriches live QQ group names, and updates runtime config', async t => {
  const config = await fixture(t);
  let handler, qqOnline = true;
  const server = createServer((req, res) => void handler(req, res));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  config.port = server.address().port;

  const groupReplySettings = await createGroupReplySettings(config);
  const roster = new Map([
    ['333333', { name: '测试主群', remark: '', memberCount: 42 }],
    ['444444', { name: '开发交流群', remark: '开发群备注', memberCount: 18 }],
  ]);
  handler = await createPluginAdmin(config, {
    groupReplySettings,
    qqGroups: async () => {
      if (!qqOnline) throw new Error('QQ offline');
      return roster;
    },
    runtimeStatus: () => ({ qqConnected: qqOnline }),
  });

  const token = (await readFile(path.join(config.root, 'runtime/plugin-admin.token'), 'utf8')).trim();
  const origin = `http://127.0.0.1:${config.port}`;
  const auth = { Authorization: `Bearer ${token}` };
  const api = (urlPath, opts) => fetch(`${origin}/plugins/api/${urlPath}`, opts);

  assert.equal((await api('group-reply')).status, 401);
  assert.equal((await api('group-reply', { headers: { ...auth, Origin: 'http://example.invalid' } })).status, 403);

  const overview = await (await api('overview', { headers: auth })).json();
  assert.deepEqual(overview.groupReply, {
    groupCount: 2,
    customCount: 0,
    defaultGuestProbability: 0.05,
    defaultOwnerProbability: 0.2,
    cooldownMs: 90000,
    directCooldownMs: 8000,
    writable: true,
  });

  const initial = await (await api('group-reply', { headers: auth })).json();
  assert.equal(initial.qqOnline, true);
  assert.equal(initial.groups.length, 2);
  assert.equal(initial.groups[0].name, '测试主群');
  assert.equal(initial.groups[0].memberCount, 42);
  assert.equal(initial.groups[0].customized, false);

  const post = (body, headers = { ...auth, Origin: origin }) => api('group-reply', {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  assert.equal((await post({ action: 'group', groupId: '333333', guestProbability: 0.1 }, auth)).status, 403);
  assert.equal((await post({ action: 'group', groupId: '999999', guestProbability: 0.1 })).status, 400);
  assert.equal((await post({ action: 'group', groupId: '333333', guestProbability: 1.5 })).status, 400);
  assert.equal((await post({ action: 'defaults' })).status, 400);
  assert.equal((await post({ action: 'unknown' })).status, 400);

  const savedBatch = await (await post({
    action: 'groups',
    groups: {
      '333333': { guestProbability: 0.22, ownerProbability: 0.75 },
      '444444': { guestProbability: 0 },
    },
  })).json();
  assert.equal(savedBatch.groups[0].effectiveGuestProbability, 0.22);
  assert.equal(savedBatch.groups[0].effectiveOwnerProbability, 0.75);
  assert.equal(savedBatch.groups[0].customized, true);
  assert.equal(savedBatch.groups[1].effectiveGuestProbability, 0);
  assert.equal(savedBatch.groups[1].effectiveOwnerProbability, 0.2);

  const savedDefaults = await (await post({
    action: 'defaults',
    defaultGuestProbability: 0.1,
    defaultOwnerProbability: 0.4,
    cooldownMs: 30000,
    directCooldownMs: 3000,
  })).json();
  assert.equal(savedDefaults.settings.defaultGuestProbability, 0.1);
  assert.equal(savedDefaults.groups[1].effectiveOwnerProbability, 0.4);
  assert.equal(config.cooldown, 30000);
  assert.equal(config.directCooldown, 3000);

  qqOnline = false;
  const offline = await (await api('group-reply', { headers: auth })).json();
  assert.equal(offline.qqOnline, false);
  // Cached group name stays available even after a temporary disconnect.
  assert.equal(offline.groups[0].name, '测试主群');
});

test('createQQ groupList fetches OneBot group names and live settings change incoming message handling', async t => {
  const config = await fixture(t);
  config.port = 0;
  const settings = await createGroupReplySettings(config);
  await settings.configureGroup('333333', { guestProbability: 0 });
  const received = [];
  const qq = createQQ(config, async msg => { received.push(msg.id); });
  t.after(() => qq.close());
  const addr = await qq.start();

  const client = new WebSocket(`ws://127.0.0.1:${addr.port}/ws`, {
    headers: { Authorization: `Bearer ${config.token}`, 'X-Self-ID': config.botQQ },
  });
  t.after(() => client.terminate());
  await once(client, 'open');

  client.on('message', bytes => {
    const req = JSON.parse(bytes);
    if (req.action === 'get_group_list') {
      client.send(JSON.stringify({
        status: 'ok',
        retcode: 0,
        echo: req.echo,
        data: [{ group_id: 333333, group_name: '实时测试群', group_remark: '', member_count: 15 }],
      }));
    }
  });

  const groups = await qq.groupList();
  assert.deepEqual(groups.get('333333'), { name: '实时测试群', remark: '', memberCount: 15 });

  // Send a group message while guestProbability=0 (should be ignored).
  client.send(JSON.stringify({
    post_type: 'message',
    message_type: 'group',
    self_id: config.botQQ,
    user_id: '555555',
    group_id: '333333',
    message_id: 1001,
    time: Math.floor(Date.now() / 1000),
    message: [{ type: 'text', data: { text: 'hello' } }],
  }));
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.deepEqual(received, []);

  // Update guestProbability to 1.0 live without restarting QQ, then send another message.
  await settings.configureGroup('333333', { guestProbability: 1 });
  client.send(JSON.stringify({
    post_type: 'message',
    message_type: 'group',
    self_id: config.botQQ,
    user_id: '555555',
    group_id: '333333',
    message_id: 1002,
    time: Math.floor(Date.now() / 1000),
    message: [{ type: 'text', data: { text: 'hello again' } }],
  }));
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.deepEqual(received, ['1002']);
});

test('console frontend includes the group-reply graphical settings tab and controls', async () => {
  const adminDir = path.resolve(import.meta.dirname, '../admin');
  const [html, js, css] = await Promise.all([
    readFile(path.join(adminDir, 'index.html'), 'utf8'),
    readFile(path.join(adminDir, 'index.js'), 'utf8'),
    readFile(path.join(adminDir, 'style.css'), 'utf8'),
  ]);
  assert.match(html, /id="nav-group-reply"/);
  assert.match(html, /id="group-reply"/);
  assert.match(html, /id="group-reply-defaults"/);
  assert.match(html, /id="group-reply-list"/);
  assert.match(js, /'group-reply'/);
  assert.match(js, /renderGroupReply/);
  assert.match(js, /group-reply-save-all/);
  assert.match(css, /\.prob-range/);
  assert.match(css, /\.group-reply-grid/);
});
