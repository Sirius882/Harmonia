import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import sharp from 'sharp';
import { CACHE, loadConfig } from '../lib/config.mjs';
import { createQQ, qqStickerSources } from '../adapters/qq.mjs';
import { createDelivery } from '../lib/delivery.mjs';
import { createRouter } from '../brain/unified-router.mjs';
import { createPluginAdmin } from '../lib/plugin-admin.mjs';
import { createStickerManager, STICKER_TTL_MS, stickerFrames } from '../lib/stickers.mjs';
import { parseReplyJson } from '../lib/reply-json.mjs';
import { parseUnderstanding } from '../plugins/sticker-manager/analysis.mjs';

const waitFor = async condition => {
  for (let attempt = 0; attempt < 150; attempt++) {
    if (condition()) return;
    await sleep(20);
  }
  assert.ok(condition(), 'timed out waiting for fixture');
};
const group = '333333';
const emoji = { type: 'image', data: { sub_type: 1, url: 'https://gchat.qpic.cn/item' } };
const ordinaryImage = { ...emoji, data: { ...emoji.data, sub_type: 0 } };
const tagged = segments => ({ post_type: 'message', message_type: 'group', message: segments });

test('only marked directly received group stickers use QQ image fetching', async () => {
  const downloads = [];
  const download = async (url, limit, guard) => { assert.ok(guard(url)); assert.equal(guard('https://qq.com.example.com/a'), false); downloads.push(url); return { buffer: Buffer.from('test') }; };
  let native = 0;
  const call = async (action, params) => {
    native++;
    assert.equal(action, 'get_image');
    assert.deepEqual(params, { file: 'qqkey.image' });
    return { url: 'https://multimedia.nt.qq.com.cn/key' };
  };
  const sources = qqStickerSources(tagged([ordinaryImage, { type: 'forward', data: { id: '1' } }, emoji,
    { type: 'mface', data: { file: 'qqkey.image' } }]), call, download);
  assert.equal(sources.length, 2);
  await Promise.all(sources.map(load => load()));
  assert.deepEqual(downloads, ['https://gchat.qpic.cn/item', 'https://multimedia.nt.qq.com.cn/key']);
  assert.equal(native, 1);
  const emojiId = 'de'.repeat(16);
  const [market] = qqStickerSources(tagged([{ type: 'image', data: { sub_type: 0, emoji_id: emojiId } }]), call, download);
  await market();
  assert.equal(downloads.at(-1), `https://gxh.vip.qq.com/club/item/parcel/item/de/${emojiId}/raw300.gif`);
  assert.deepEqual(qqStickerSources({ ...tagged([emoji]), message_type: 'private' }), []);
  const [untrusted] = qqStickerSources(tagged([{ type: 'image', data: { sub_type: 1, file: 'C:/file.gif' } }]), call, download);
  await assert.rejects(untrusted(), /unavailable/);
  assert.equal(native, 1);
});

test('animated input keeps GIF bytes and provides multiple visual samples', async () => {
  const rgba = Buffer.concat([Buffer.alloc(4 * 4 * 4, 255), Buffer.from(Array.from({ length: 16 }, () => [0, 10, 230, 255]).flat())]);
  const animated = await sharp(rgba, { raw: { width: 4, height: 8, pageHeight: 4, channels: 4 } }).gif({ loop: 0, delay: [100, 200] }).toBuffer();
  const samples = await stickerFrames(animated);
  assert.equal(samples.ext, 'gif');
  assert.equal(samples.frames.length, 2);
  assert.notDeepEqual(samples.frames[0], samples.frames[1]);
  assert.equal(parseUnderstanding('{"collect":false}'), null);
  assert.throws(() => parseUnderstanding('{"collect":true,"caption":"smile","tags":["happy"]}'), /evidence/);
});

test('collects into unified pool across groups and private chats, sends native image and supports authenticated administration', async t => {
  await mkdir(CACHE, { recursive: true });
  const root = await mkdtemp(path.join(CACHE, 'stickers-'));
  const config = { ...loadConfig(), root, groups: [group, '444444'], token: 'x'.repeat(64), port: 0,
    qqEnabled: true, groupModerationEnabled: false, probability: 0, ownerProbabilities: { [group]: 0, '444444': 0 },
    ownerQQ: '111111', botQQ: '222222', bubbleDelay: 0, aliases: [], brain: 'agy' };
  await mkdir(path.join(root, 'config'), { recursive: true });
  await writeFile(path.join(root, 'config/PERSONA.md'), 'test persona');
  const picture = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#cfb344' } }).png().toBuffer();
  const manualPicture = await sharp({ create: { width: 48, height: 48, channels: 3, background: '#44aa88' } }).png().toBuffer();
  let classified = 0;
  const manager = await createStickerManager(config, { recognitionInterval: 0, classify: async frames => {
    classified++;
    assert.equal((await sharp(frames[0]).metadata()).format, 'jpeg');
    return { caption: '开心庆祝', tags: ['开心', '庆祝'] };
  } });
  const suggested = [];
  let chosen;
  const router = createRouter(config, { stickers: manager, brain: async input => {
    const marker = '表情包候选。合适时可在末尾内部块选一个 stickerId。\n';
    const start = input.prompt.indexOf(marker);
    const section = start < 0 ? '' : input.prompt.slice(start + marker.length).split('\n\n')[0];
    const items = section.split('\n').filter(Boolean).map(line => {
      const [id, caption] = line.split(' · ');
      return { id: Number(id), caption };
    });
    suggested.push(items);
    return parseReplyJson(`太好了！\n\`\`\`harmonia\n{"stickerId":${chosen}}\n\`\`\``);
  } });
  const status = { completed: 0, failed: 0 };
  let admin;
  const outgoing = [];
  const qq = createQQ(config, createDelivery(config, router, status), () => status,
    { stickers: manager, stickerDownload: async () => ({ buffer: picture }), admin: (...args) => admin(...args) });
  const address = await qq.start();
  admin = await createPluginAdmin({ ...config, port: address.port }, { stickers: manager });
  const ws = new WebSocket(`ws://127.0.0.1:${address.port}/ws`, { headers: { Authorization: `Bearer ${config.token}`, 'X-Self-ID': config.botQQ } });
  t.after(async () => {
    ws.terminate(); qq.close(); manager.close();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  await once(ws, 'open');
  ws.on('message', bytes => {
    const request = JSON.parse(bytes);
    outgoing.push(request);
    ws.send(JSON.stringify({ status: 'ok', retcode: 0, echo: request.echo, data: { message_id: 6000 + outgoing.length } }));
  });
  const groupEvent = (id, groupId, segments, userId = '555555') => ws.send(JSON.stringify({ ...tagged(segments), group_id: Number(groupId),
    user_id: Number(userId), self_id: Number(config.botQQ), message_id: id, time: Math.floor(Date.now() / 1000) }));
  groupEvent(1, '777777', [emoji]);
  groupEvent(2, group, [ordinaryImage]);
  groupEvent(3, group, [emoji]);
  await waitFor(() => manager.list().rows.length === 1);
  assert.equal(classified, 1);
  assert.equal(outgoing.length, 0);
  chosen = manager.list().rows[0].id;
  groupEvent(4, group, [emoji]);
  await waitFor(() => manager.list().counts.duplicates === 1);
  assert.equal(classified, 1);

  // Unified pool: sticker collected in group 333333 is available in group 444444 as well.
  const mention = [{ type: 'at', data: { qq: config.botQQ } }, { type: 'text', data: { text: '太开心了！' } }];
  groupEvent(5, '444444', mention, config.ownerQQ);
  await waitFor(() => outgoing.length === 2 && status.completed === 1);
  assert.equal(suggested[0][0].id, chosen);
  assert.equal(outgoing[0].params.message[0].type, 'text');
  assert.equal(outgoing[1].params.group_id, 444444);
  assert.equal(outgoing[1].params.message[0].type, 'image');
  assert.deepEqual(await readFile(fileURLToPath(outgoing[1].params.message[0].data.file)), picture);
  assert.equal(manager.list().rows[0].used, 1);
  assert.deepEqual(manager.candidates('444444', '开心'), []);

  // Different session (owner private chat) can also receive from the unified pool.
  const origin = `http://127.0.0.1:${address.port}/plugins/api/stickers`;
  const token = await readFile(path.join(root, 'runtime/plugin-admin.token'), 'utf8');
  const headers = { Authorization: `Bearer ${token}` };
  assert.equal((await fetch(origin)).status, 401);
  const post = async body => fetch(origin, { headers, method: 'POST', body: JSON.stringify(body) });
  const addedRes = await post({
    action: 'add',
    dataBase64: manualPicture.toString('base64'),
    caption: '莉莉手动收藏白名单',
    tags: ['白名单', '开心'],
    whitelist: true,
    source: 'work',
  });
  assert.equal(addedRes.status, 200);
  const added = await addedRes.json();
  assert.equal(added.row.whitelist, true);
  chosen = added.row.id;

  ws.send(JSON.stringify({
    post_type: 'message', message_type: 'private', user_id: Number(config.ownerQQ),
    self_id: Number(config.botQQ), message_id: 6, time: Math.floor(Date.now() / 1000),
    message: [{ type: 'text', data: { text: '开心' } }],
  }));
  await waitFor(() => outgoing.length === 4 && status.completed === 2);
  assert.ok(suggested[1].some(c => c.id === chosen));
  assert.equal(outgoing[2].action, 'send_private_msg');
  assert.equal(outgoing[3].action, 'send_private_msg');
  assert.equal(outgoing[3].params.message[0].type, 'image');
  assert.deepEqual(await readFile(fileURLToPath(outgoing[3].params.message[0].data.file)), manualPicture);

  assert.equal((await fetch(`${origin}/image/${chosen}`, { headers })).headers.get('content-type'), 'image/png');
  assert.equal((await post({ action: 'configure', collect: true, send: false })).status, 200);
  assert.equal((await post({ action: 'block', id: chosen })).status, 200);
  assert.equal((await fetch(`${origin}/image/${chosen}`, { headers })).status, 404);
  const details = await (await fetch(origin, { headers })).json();
  assert.equal(details.rows.find(r => r.id === chosen).state, 'blocked');
  assert.equal(details.settings.send, false);
});

test('auto-deletes stickers unused for over two weeks without blocking them', async t => {
  await mkdir(CACHE, { recursive: true });
  const root = await mkdtemp(path.join(CACHE, 'stickers-ttl-'));
  let current = 1_700_000_000_000;
  const day = 24 * 60 * 60 * 1000;
  const config = { ...loadConfig(), root, groups: [group] };
  const makePic = color => sharp({ create: { width: 32, height: 32, channels: 3, background: color } }).png().toBuffer();
  const [picA, picB, picC, picD] = await Promise.all(['#ff0000', '#00ff00', '#0000ff', '#ffff00'].map(makePic));
  let classifyCount = 0;
  let manager = await createStickerManager(config, {
    now: () => current,
    recognitionInterval: 0,
    classify: async () => { classifyCount++; return { caption: `表情-${classifyCount}`, tags: ['测试'] }; },
  });
  const closedManagers = new Set();
  t.after(async () => {
    if (!closedManagers.has(manager)) manager.close();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });

  manager.observe(group, [() => Promise.resolve(picA), () => Promise.resolve(picB)]);
  await waitFor(() => manager.list().rows.length === 2);
  manager.observe(group, [() => Promise.resolve(picC), () => Promise.resolve(picD)]);
  await waitFor(() => manager.list().rows.length === 4);
  const byCaption = name => manager.list().rows.find(row => row.caption === name);
  const idA = byCaption('表情-1').id;
  const idB = byCaption('表情-2').id;
  const idC = byCaption('表情-3').id;
  const idD = byCaption('表情-4').id;
  assert.equal(await manager.block(idD), true);

  current += 10 * day;
  assert.ok(manager.reserve(group, idB));
  manager.sent(idB);
  current += 60 * 60 * 1000;
  assert.ok(manager.reserve(group, idC));

  current = 1_700_000_000_000 + STICKER_TTL_MS;
  assert.equal(manager.list().rows.filter(row => row.state === 'active').length, 3);

  current = 1_700_000_000_000 + STICKER_TTL_MS + 1;
  await manager.prune();
  const remaining = manager.list().rows;
  assert.equal(remaining.some(row => row.id === idA), false);
  assert.equal(remaining.some(row => row.id === idC), false);
  assert.equal(remaining.some(row => row.id === idB && row.state === 'active'), true);
  assert.equal(remaining.some(row => row.id === idD && row.state === 'blocked'), true);
  assert.equal(manager.list().counts.expired, 2);

  const assetFiles = await readdir(path.join(root, 'runtime/stickers/assets'));
  assert.equal(assetFiles.length, 1);

  const prevClassify = classifyCount;
  manager.observe(group, [() => Promise.resolve(picA), () => Promise.resolve(picD)]);
  await waitFor(() => classifyCount === prevClassify + 1 && manager.list().counts.duplicates === 1);
  assert.equal(manager.list().rows.filter(row => row.state === 'active').length, 2);

  manager.close();
  closedManagers.add(manager);
  current = 1_700_000_000_000 + 10 * day + STICKER_TTL_MS + 1;
  manager = await createStickerManager(config, {
    now: () => current,
    recognitionInterval: 0,
    classify: async () => ({ caption: '新表情', tags: ['新'] }),
  });
  assert.equal(manager.list().rows.some(row => row.id === idB), false);
  assert.equal(manager.list().rows.some(row => row.id === idD && row.state === 'blocked'), true);
  assert.equal(manager.list().counts.expired, 1);
});

test('supports editing sticker descriptions from the console API and rejects invalid edits', async t => {
  await mkdir(CACHE, { recursive: true });
  const root = await mkdtemp(path.join(CACHE, 'stickers-edit-'));
  let handler;
  const server = createServer((req, res) => void handler(req, res));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const picture = await sharp({ create: { width: 48, height: 48, channels: 3, background: '#4488cc' } }).png().toBuffer();
  const config = { ...loadConfig(), root, groups: [group], port: server.address().port };
  const manager = await createStickerManager(config, {
    recognitionInterval: 0,
    classify: async () => ({ caption: '旧说明', tags: ['旧标签'] }),
  });
  t.after(async () => {
    manager.close();
    await new Promise(resolve => server.close(resolve));
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  handler = await createPluginAdmin(config, { stickers: manager });
  manager.observe(group, [() => Promise.resolve(picture)]);
  await waitFor(() => manager.list().rows.length === 1);
  const stickerId = manager.list().rows[0].id;
  const token = await readFile(path.join(root, 'runtime/plugin-admin.token'), 'utf8');
  const headers = { Authorization: `Bearer ${token}` };
  const origin = `http://127.0.0.1:${config.port}/plugins/api/stickers`;
  const post = body => fetch(origin, { headers, method: 'POST', body: JSON.stringify(body) });

  assert.equal((await post({ action: 'update', id: stickerId, caption: '   ' })).status, 400);
  assert.equal((await post({ action: 'update', id: stickerId, caption: '字'.repeat(221) })).status, 400);
  assert.equal((await post({ action: 'update', id: stickerId, caption: '合法', tags: Array.from({ length: 13 }, (_, i) => `t${i}`) })).status, 400);
  assert.equal((await post({ action: 'update', id: 999999, caption: '合法' })).status, 404);

  const res = await post({ action: 'update', id: stickerId, caption: '  改后的   表情说明  ', tags: ['开心', '点赞', '开心'] });
  assert.equal(res.status, 200);
  const updated = await res.json();
  assert.equal(updated.ok, true);
  assert.equal(updated.row.caption, '改后的 表情说明');
  assert.deepEqual(updated.row.tags, ['开心', '点赞']);
  assert.equal(manager.candidates(group, '点赞')[0].caption, '改后的 表情说明');

  const html = await readFile(path.join(process.cwd(), 'admin/index.html'), 'utf8');
  const js = await readFile(path.join(process.cwd(), 'admin/index.js'), 'utf8');
  assert.match(html, /id="sticker-editor"/);
  assert.match(html, /id="sticker-adder"/);
  assert.match(js, /action:\s*'update'/);
  assert.match(js, /action:\s*'whitelist'/);
  assert.match(js, /action:\s*'add'/);
});

test('whitelisted stickers are exempt from 14-day auto-deletion and legacy per-group tables migrate cleanly', async t => {
  await mkdir(CACHE, { recursive: true });
  const root = await mkdtemp(path.join(CACHE, 'stickers-wl-'));
  let current = 1_700_000_000_000;
  const config = { ...loadConfig(), root, groups: [group, '444444'] };
  const [picA, picB] = await Promise.all([
    sharp({ create: { width: 32, height: 32, channels: 3, background: '#112233' } }).png().toBuffer(),
    sharp({ create: { width: 32, height: 32, channels: 3, background: '#aa5500' } }).png().toBuffer(),
  ]);
  const { createHash } = await import('node:crypto');
  const { DatabaseSync } = await import('node:sqlite');
  const assets = path.join(root, 'runtime/stickers/assets');
  await mkdir(assets, { recursive: true });
  const digestA = createHash('sha256').update(picA).digest('hex');
  const digestB = createHash('sha256').update(picB).digest('hex');
  await writeFile(path.join(assets, `${group}-${digestA}.png`), picA);
  await writeFile(path.join(assets, `444444-${digestB}.png`), picB);
  const legacyDb = new DatabaseSync(path.join(root, 'runtime/stickers/manager.sqlite'));
  legacyDb.exec(`CREATE TABLE stickers (id INTEGER PRIMARY KEY AUTOINCREMENT, group_id TEXT NOT NULL, digest TEXT NOT NULL,
    ext TEXT NOT NULL, caption TEXT NOT NULL, tags TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'active',
    created INTEGER NOT NULL, used INTEGER NOT NULL DEFAULT 0, last_sent INTEGER NOT NULL DEFAULT 0, UNIQUE(group_id, digest));`);
  legacyDb.prepare('INSERT INTO stickers (group_id, digest, ext, caption, tags, created) VALUES (?, ?, ?, ?, ?, ?)')
    .run(group, digestA, 'png', '老图A', '["老"]', current);
  legacyDb.prepare('INSERT INTO stickers (group_id, digest, ext, caption, tags, created) VALUES (?, ?, ?, ?, ?, ?)')
    .run('444444', digestB, 'png', '老图B', '["老"]', current);
  legacyDb.close();

  const manager = await createStickerManager(config, { now: () => current, recognitionInterval: 0 });
  t.after(async () => {
    manager.close();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const rows = manager.list().rows;
  assert.equal(rows.length, 2);
  const idA = rows.find(r => r.caption === '老图A').id;
  const idB = rows.find(r => r.caption === '老图B').id;
  assert.equal(manager.whitelist(idA, true).whitelist, true);

  current += STICKER_TTL_MS + 1000;
  await manager.prune();
  const afterPrune = manager.list().rows;
  assert.equal(afterPrune.some(r => r.id === idA && r.whitelist), true);
  assert.equal(afterPrune.some(r => r.id === idB), false);

  assert.equal(manager.whitelist(idA, false).whitelist, false);
  await manager.prune();
  assert.equal(manager.list().rows.some(r => r.id === idA), false);
});

test('sent stickers are recorded with Lily attribution and rendered as text in subsequent turns without raw image re-attachment', async t => {
  await mkdir(CACHE, { recursive: true });
  const root = await mkdtemp(path.join(CACHE, 'stickers-history-'));
  const config = {
    ...loadConfig(), root, cache: path.join(root, '.cache'), groups: [group],
    token: 'x'.repeat(64), port: 0, qqEnabled: true, groupModerationEnabled: false,
    probability: 0, ownerProbabilities: { [group]: 0 }, ownerQQ: '111111', botQQ: '222222',
    bubbleDelay: 0, aliases: [], brain: 'agy',
  };
  await mkdir(path.join(root, 'config'), { recursive: true });
  await writeFile(path.join(root, 'config/PERSONA.md'), 'test persona');
  const picture = await sharp({ create: { width: 40, height: 40, channels: 3, background: '#ee8844' } }).png().toBuffer();
  const manager = await createStickerManager(config, { recognitionInterval: 0 });
  const added = await manager.add(picture, { caption: '小人左右摇摆扭腰跳舞', tags: ['开心', '扭腰'], whitelist: true });
  const stickerId = added.row.id;

  const { createHistoryImageDescriber, stripTransientImageAnnotations } = await import('../lib/history-image-captioner.mjs');
  const describer = createHistoryImageDescriber(config, { stickers: manager, auxRunner: async () => { throw new Error('should match by digest first'); } });
  const picPath = path.join(root, 'pic.png');
  await writeFile(picPath, picture);
  assert.match(await describer.describeFiles([picPath]), /表情包：小人左右摇摆扭腰跳舞（开心、扭腰）/);
  assert.equal(stripTransientImageAnnotations('看图\n[原图片 1 对应随附图片 1]'), '看图');

  const baseNow = Math.floor(Date.now() / 1000) * 1000 - 10000;
  const nativeHistoryLog = [];
  const capturedTurns = [];
  let qq;
  const router = createRouter(config, {
    stickers: manager,
    chatHistory: (msg, opts) => qq.chatHistory(msg, opts),
    brain: async input => {
      capturedTurns.push({ prompt: input.prompt, images: input.images });
      if (capturedTurns.length === 1) {
        return { reply: true, bubbles: ['刚忙完吗？'], stickerId, facts: [], todos: [], slang: [], impressions: [] };
      }
      return { reply: true, bubbles: ['知道啦'], facts: [], todos: [], slang: [], impressions: [] };
    },
  });
  const status = { completed: 0, failed: 0 };
  qq = createQQ(config, createDelivery(config, router, status), () => status, { stickers: manager });
  const address = await qq.start();
  const ws = new WebSocket(`ws://127.0.0.1:${address.port}/ws`, { headers: { Authorization: `Bearer ${config.token}`, 'X-Self-ID': config.botQQ } });
  t.after(async () => {
    ws.terminate(); qq.close(); manager.close();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  await once(ws, 'open');

  let msgIdSeq = 7000;
  ws.on('message', raw => {
    const req = JSON.parse(raw);
    if (req.action === 'get_friend_msg_history') {
      ws.send(JSON.stringify({ status: 'ok', retcode: 0, echo: req.echo, data: { messages: nativeHistoryLog } }));
      return;
    }
    const id = ++msgIdSeq;
    if (req.action === 'send_private_msg') {
      nativeHistoryLog.push({
        message_type: 'private', message_id: id, message_seq: id,
        user_id: Number(config.botQQ), target_id: Number(config.ownerQQ),
        time: Math.floor((baseNow + nativeHistoryLog.length * 1000) / 1000),
        message: req.params.message,
      });
    }
    ws.send(JSON.stringify({ status: 'ok', retcode: 0, echo: req.echo, data: { message_id: id } }));
  });

  nativeHistoryLog.push({
    message_type: 'private', message_id: 6999, message_seq: 6999,
    user_id: Number(config.ownerQQ), time: Math.floor(baseNow / 1000),
    message: [{ type: 'text', data: { text: '在吗' } }],
  });
  ws.send(JSON.stringify({
    post_type: 'message', message_type: 'private', self_id: Number(config.botQQ),
    user_id: Number(config.ownerQQ), message_id: 6999, time: Math.floor(baseNow / 1000),
    message: [{ type: 'text', data: { text: '在吗' } }],
  }));
  await waitFor(() => status.completed === 1);

  const followAt = baseNow + 5000;
  nativeHistoryLog.push({
    message_type: 'private', message_id: 7010, message_seq: 7010,
    user_id: Number(config.ownerQQ), time: Math.floor(followAt / 1000),
    message: [{ type: 'text', data: { text: '今天上午闲得慌' } }],
  });
  ws.send(JSON.stringify({
    post_type: 'message', message_type: 'private', self_id: Number(config.botQQ),
    user_id: Number(config.ownerQQ), message_id: 7010, time: Math.floor(followAt / 1000),
    message: [{ type: 'text', data: { text: '今天上午闲得慌' } }],
  }));
  await waitFor(() => status.completed === 2);

  assert.deepEqual(capturedTurns[1].images, []);
  assert.match(capturedTurns[1].prompt, /角色：莉莉[^\n]*\n文本：\n  \[莉莉发送了表情包：小人左右摇摆扭腰跳舞（标签：开心、扭腰）\]/);
  assert.doesNotMatch(capturedTurns[1].prompt, /附图编号|部分或全部原图未随附/);
});
