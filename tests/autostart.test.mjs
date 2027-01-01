import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { CACHE } from '../lib/config.mjs';
import { writeJson } from '../lib/store.mjs';
import { loadAutostartState, selectBotProcess, shouldAttach } from '../scripts/autostart.mjs';

test('autostart selects only the bot and refuses ambiguous processes', () => {
  const owner = { pid: 1, account: { uin: '100000001' } };
  const bot = { pid: 2, account: { uin: '100000002' } };
  assert.equal(selectBotProcess([owner, bot], '100000002'), bot);
  assert.equal(selectBotProcess([owner], '100000002'), null);
  assert.equal(selectBotProcess([bot, { ...bot, pid: 3 }], '100000002'), null);
});
test('autostart does not reload connected or connecting bots and bounds failures', () => {
  const bot = { pid: 2, connected: false, injected: false };
  assert.equal(shouldAttach(bot), true);
  assert.equal(shouldAttach({ ...bot, connected: true }), false);
  assert.equal(shouldAttach({ ...bot, injected: true, status: 'connecting' }), false);
  assert.equal(shouldAttach(bot, { pid: 2, attempts: 3 }), false);
  assert.equal(shouldAttach(bot, { pid: 1, attempts: 3 }), true);
});
for (const [name, corrupt] of [['zeroed', Buffer.alloc(777)], ['null', Buffer.from('null')], ['array', Buffer.from('[]')]]) {
  test(`autostart recovers a ${name} state file after preserving it in cache`, async t => {
    await mkdir(CACHE, { recursive: true });
    const root = await mkdtemp(path.join(CACHE, 'test-autostart-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const config = { root, cache: path.join(root, '.cache') };
    const stateFile = path.join(root, 'runtime/autostart-state.json');
    await mkdir(path.dirname(stateFile), { recursive: true });
    await writeFile(stateFile, corrupt);
    assert.deepEqual(await loadAutostartState(config, stateFile), {});
    const copies = await readdir(config.cache);
    assert.equal(copies.length, 1);
    assert.deepEqual(await readFile(path.join(config.cache, copies[0])), corrupt);
  });
}
test('autostart preserves a valid state file without quarantining it', async t => {
  await mkdir(CACHE, { recursive: true });
  const root = await mkdtemp(path.join(CACHE, 'test-autostart-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = { root, cache: path.join(root, '.cache') };
  const stateFile = path.join(root, 'runtime/autostart-state.json');
  await writeJson(stateFile, { attachment: { pid: 42, attempts: 2 } });
  assert.deepEqual(await loadAutostartState(config, stateFile), { attachment: { pid: 42, attempts: 2 } });
  await assert.rejects(readdir(config.cache), { code: 'ENOENT' });
});
