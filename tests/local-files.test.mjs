import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { WebSocket } from 'ws';
import { createQQ } from '../adapters/qq.mjs';
import { createRouter } from '../brain/unified-router.mjs';
import { CACHE, loadConfig } from '../lib/config.mjs';
import { brainFailureNotice, createDelivery } from '../lib/delivery.mjs';
import { normalizeHostPath, runLocalFiles, validateSendableFile, createWorkFiles } from '../lib/local-files.mjs';
import { readJson } from '../lib/store.mjs';
import { createAgyTools } from '../plugins/agy/tools.mjs';

test('normalizeHostPath normalizes absolute paths and rejects UNC, WSL mount, or relative paths on Windows', () => {
  assert.equal(normalizeHostPath('d:/docs/note.txt', {}, { platform: 'win32' }), 'D:\\docs\\note.txt');
  assert.equal(normalizeHostPath('/mnt/e/QQbot/Harmonia/README.md', {}, { platform: 'win32' }), null);
  assert.equal(normalizeHostPath('\\\\server\\share\\file.txt', {}, { platform: 'win32' }), null);
  assert.equal(normalizeHostPath('relative/file.txt', {}, { platform: 'win32' }), null);
  assert.equal(normalizeHostPath('/mnt/e/QQbot/a.txt', {}, { platform: 'linux' }), '/mnt/e/QQbot/a.txt');
  assert.equal(normalizeHostPath('relative/file.txt', {}, { platform: 'linux' }), null);
});

test('validateSendableFile accepts non-empty files and rejects missing, directory, or empty files', async t => {
  await mkdir(CACHE, { recursive: true });
  const root = await mkdtemp(path.join(CACHE, 'local-files-validate-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const valid = path.join(root, 'report.txt');
  const empty = path.join(root, 'empty.txt');
  const subdir = path.join(root, 'folder');
  await writeFile(valid, 'hello');
  await writeFile(empty, '');
  await mkdir(subdir);

  assert.equal(await validateSendableFile(valid), valid);
  await assert.rejects(validateSendableFile(path.join(root, 'missing.txt')), { code: 'LOCAL_FILE_UNAVAILABLE' });
  await assert.rejects(validateSendableFile(empty), { code: 'LOCAL_FILE_UNAVAILABLE' });
  await assert.rejects(validateSendableFile(subdir), { code: 'LOCAL_FILE_UNAVAILABLE' });
  assert.match(brainFailureNotice('LOCAL_FILE_UNAVAILABLE'), /不存在|文件夹|为空/);
});

test('runLocalFiles supports roots, list, search, stat, and safe text read', async t => {
  await mkdir(CACHE, { recursive: true });
  const root = await mkdtemp(path.join(CACHE, 'local-files-ops-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const desktop = path.join(root, 'Desktop');
  const nested = path.join(desktop, 'projects');
  const ignored = path.join(desktop, 'node_modules');
  await mkdir(nested, { recursive: true });
  await mkdir(ignored, { recursive: true });

  const oldFile = path.join(desktop, 'older.txt');
  const newFile = path.join(nested, 'meeting-notes.md');
  const emptyFile = path.join(desktop, 'empty.log');
  const binFile = path.join(desktop, 'image.bin');
  await writeFile(oldFile, 'old');
  await writeFile(newFile, '第一行内容\n第二行内容');
  await writeFile(emptyFile, '');
  await writeFile(binFile, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
  await writeFile(path.join(ignored, 'meeting-notes-ignored.md'), 'skip');
  await utimes(oldFile, new Date(1000), new Date(1000));
  await utimes(newFile, new Date(50000), new Date(50000));

  const opts = { roots: { workspace: root, desktop }, drives: ['/'] };
  const rootsRes = await runLocalFiles({ action: 'roots' }, { root }, opts);
  assert.equal(rootsRes.ok, true);
  assert.deepEqual(rootsRes.folders.map(f => f.alias), ['workspace', 'desktop']);

  const listRes = await runLocalFiles({ action: 'list', path: 'desktop', sort: 'mtime' }, { root }, opts);
  assert.equal(listRes.ok, true);
  assert.equal(listRes.entries.at(-1).name, 'older.txt');

  const searchRes = await runLocalFiles({ action: 'search', path: 'desktop', query: 'meeting*' }, { root }, opts);
  assert.equal(searchRes.ok, true);
  assert.deepEqual(searchRes.matches.map(m => m.name), ['meeting-notes.md']);

  const statOk = await runLocalFiles({ action: 'stat', path: 'desktop/projects/meeting-notes.md' }, { root }, opts);
  assert.equal(statOk.sendable, true);
  const statEmpty = await runLocalFiles({ action: 'stat', path: emptyFile }, { root }, opts);
  assert.equal(statEmpty.sendable, false);
  const statDir = await runLocalFiles({ action: 'stat', path: nested }, { root }, opts);
  assert.equal(statDir.sendable, false);

  const readOk = await runLocalFiles({ action: 'read', path: newFile, limit: 5 }, { root }, opts);
  assert.equal(readOk.ok, true);
  assert.equal(readOk.text, '第一行内容');
  assert.equal(readOk.truncated, true);

  const readBin = await runLocalFiles({ action: 'read', path: binFile }, { root }, opts);
  assert.equal(readBin.ok, false);
});

test('createAgyTools exposes local_files only to live owner chats', async t => {
  const config = loadConfig();
  const tools = await createAgyTools(config);
  t.after(() => tools.close());
  assert.ok(tools.select({ owner: true, kind: 'private', automated: false }).local_files);
  assert.ok(tools.select({ owner: true, kind: 'group', automated: false }).local_files);
  assert.equal(tools.select({ owner: false, kind: 'private', automated: false }).local_files, undefined);
  assert.equal(tools.select({ owner: true, kind: 'private', automated: true }).local_files, undefined);
  assert.equal(tools.select({ owner: true, kind: 'private', automated: true, autonomous: true }).local_files, undefined);
});

test('owner chat sends local files through QQ in private and unmentioned group chats, while guest arbitrary files stay blocked', async t => {
  await mkdir(CACHE, { recursive: true });
  const root = await mkdtemp(path.join(CACHE, 'qq-chat-files-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'config'), { recursive: true });
  await mkdir(path.join(root, 'memory'), { recursive: true });
  await writeFile(path.join(root, 'config/PERSONA.md'), 'LILY');
  const docFile = path.join(root, '测试资料.txt');
  await writeFile(docFile, '莉莉的资料');

  const config = {
    root, cache: path.join(root, '.cache'), brain: 'dsh', dshUrl: 'http://127.0.0.1:1',
    ownerQQ: '111111', botQQ: '222222', ownerWechat: 'owner-wx', groups: ['333333'],
    wechatUsers: [], aliases: ['莉莉'], probability: 0, cooldown: 0, directCooldown: 0,
    token: 'x'.repeat(48), port: 0, qqEnabled: true, groupModerationEnabled: false, bubbleDelay: 0,
  };

  const router = createRouter(config, {
    brain: async () => ({ reply: true, bubbles: ['发给你啦。'], files: [docFile], facts: [], todos: [], slang: [], impressions: [] }),
  });

  const status = { completed: 0, failed: 0 };
  const deliver = createDelivery(config, router, status);
  const qq = createQQ(config, deliver, () => status);
  const { port } = await qq.start();
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Authorization: `Bearer ${config.token}`, 'X-Self-ID': config.botQQ } });
  t.after(() => { ws.terminate(); qq.close(); });
  await once(ws, 'open');

  const actions = [];
  ws.on('message', raw => {
    const req = JSON.parse(raw);
    actions.push(req);
    const data = req.action.startsWith('upload_') ? { file_id: `f-${actions.length}` } : { message_id: actions.length };
    ws.send(JSON.stringify({ status: 'ok', retcode: 0, echo: req.echo, data }));
  });

  // 1. Owner private chat file send.
  ws.send(JSON.stringify({
    post_type: 'message', message_type: 'private', self_id: Number(config.botQQ),
    user_id: Number(config.ownerQQ), message_id: 1, time: Math.floor(Date.now() / 1000),
    message: [{ type: 'text', data: { text: '莉莉把测试资料发我' } }],
  }));
  // 2. Owner group chat WITHOUT @mention (called by alias "莉莉").
  ws.send(JSON.stringify({
    post_type: 'message', message_type: 'group', group_id: Number(config.groups[0]),
    self_id: Number(config.botQQ), user_id: Number(config.ownerQQ), message_id: 2, time: Math.floor(Date.now() / 1000),
    message: [{ type: 'text', data: { text: '莉莉把测试资料发群里' } }],
  }));

  for (let i = 0; i < 120 && status.completed < 2; i++) await delay(25);
  assert.equal(status.completed, 2);
  assert.equal(status.failed, 0);
  assert.deepEqual(actions.map(a => a.action), [
    'send_private_msg', 'upload_private_file',
    'send_group_msg', 'upload_group_file',
  ]);
  assert.equal(actions[1].params.name, '测试资料.txt');
  assert.equal(actions[3].params.name, '测试资料.txt');

  // Verify guest still cannot send arbitrary files from disk.
  const badRouter = createRouter(config, {
    brain: async () => ({ reply: true, bubbles: ['nope'], files: [docFile], facts: [], todos: [], slang: [], impressions: [] }),
  });
  await assert.rejects(badRouter({ channel: 'qq', kind: 'private', userId: '555555', id: '4', text: '偷文件', at: Date.now() }), /owner work mode/);

  const session = await readJson(path.join(root, 'runtime/sessions/owner-private.json'), []);
  assert.ok(session.some(row => row.role === 'assistant' && row.text === '发给你啦。'));
});

test('work mode delivers staged files via /harmonia/work-file without altering verbatim output', async t => {
  await mkdir(CACHE, { recursive: true });
  const root = await mkdtemp(path.join(CACHE, 'work-files-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const htmlFile = path.join(root, 'solace-light.html');
  await writeFile(htmlFile, '<!doctype html><title>Solace</title>');

  const config = {
    root, cache: path.join(root, '.cache'), brain: 'agy', dshUrl: 'http://127.0.0.1:1',
    ownerQQ: '111111', botQQ: '222222', ownerWechat: 'owner-wx', groups: ['333333'],
    wechatUsers: [], aliases: [], probability: 0, cooldown: 0, directCooldown: 0,
    token: 'y'.repeat(48), port: 0, qqEnabled: true, groupModerationEnabled: false, bubbleDelay: 0,
  };
  const workFiles = createWorkFiles(config);
  let baseUrl;
  const router = createRouter(config, {
    workFiles,
    work: async ({ prompt }) => {
      if (prompt.includes('出错')) throw new Error('work failed');
      const res = await fetch(`${baseUrl}/harmonia/work-file`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.token}` },
        body: JSON.stringify({ files: [htmlFile] }),
      });
      const json = await res.json();
      assert.equal(json.ok, true);
      return '**完成**\n```harmonia\n{"files":["C:/should-stay-verbatim.txt"]}\n```';
    },
  });

  const status = { completed: 0, failed: 0 };
  const deliver = createDelivery(config, router, status);
  const qq = createQQ(config, deliver, () => status, { workFile: body => workFiles.request(body) });
  const { port } = await qq.start();
  baseUrl = `http://127.0.0.1:${port}`;
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Authorization: `Bearer ${config.token}`, 'X-Self-ID': config.botQQ } });
  t.after(() => { ws.terminate(); qq.close(); });
  await once(ws, 'open');

  // Outside an active work turn, /harmonia/work-file rejects staging; Origin or wrong token is 403.
  const idleRes = await fetch(`${baseUrl}/harmonia/work-file`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.token}` },
    body: JSON.stringify({ files: [htmlFile] }),
  });
  assert.equal((await idleRes.json()).ok, false);
  const originRes = await fetch(`${baseUrl}/harmonia/work-file`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'http://evil.example', Authorization: `Bearer ${config.token}` },
    body: JSON.stringify({ files: [htmlFile] }),
  });
  assert.equal(originRes.status, 403);

  const actions = [];
  ws.on('message', raw => {
    const req = JSON.parse(raw);
    actions.push(req);
    const data = req.action.startsWith('upload_') ? { file_id: `wf-${actions.length}` } : { message_id: actions.length };
    ws.send(JSON.stringify({ status: 'ok', retcode: 0, echo: req.echo, data }));
  });

  ws.send(JSON.stringify({
    post_type: 'message', message_type: 'private', self_id: Number(config.botQQ),
    user_id: Number(config.ownerQQ), message_id: 11, time: Math.floor(Date.now() / 1000),
    message: [{ type: 'text', data: { text: '_把文件发我' } }],
  }));
  ws.send(JSON.stringify({
    post_type: 'message', message_type: 'group', group_id: Number(config.groups[0]),
    self_id: Number(config.botQQ), user_id: Number(config.ownerQQ), message_id: 12, time: Math.floor(Date.now() / 1000),
    message: [{ type: 'text', data: { text: '_把文件发群里' } }],
  }));
  for (let i = 0; i < 120 && status.completed < 2; i++) await delay(25);
  assert.equal(status.completed, 2);
  assert.deepEqual(actions.map(a => a.action), [
    'send_private_msg', 'upload_private_file',
    'send_group_msg', 'upload_group_file',
  ]);
  assert.match(actions[0].params.message[0].data.text, /should-stay-verbatim/);
  assert.equal(actions[1].params.name, 'solace-light.html');
  assert.equal(actions[3].params.name, 'solace-light.html');

  // Failed work turn clears active state cleanly.
  await assert.rejects(router({ channel: 'qq', kind: 'private', userId: config.ownerQQ, id: '13', text: '_出错', commandText: '_出错', at: Date.now() }));
  assert.equal((await workFiles.add(htmlFile)).ok, false);
});
