import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import sharp from 'sharp';
import { CACHE, loadConfig } from '../lib/config.mjs';
import { createDelivery } from '../lib/delivery.mjs';
import { readJson } from '../lib/store.mjs';
import { approved, reviewGroup } from '../brain/moderation.mjs';
import { normalizeQQ, shouldRespond, prepareReferencedMessage } from '../adapters/qq.mjs';
import { compressMedia, mediaKind, runMediaTool, MAX_DOWNLOAD_BYTES } from '../lib/media.mjs';

async function setup(t) {
  await mkdir(CACHE, { recursive: true });
  const root = await mkdtemp(path.join(CACHE, 'features-'));
  t.after(async () => { await rm(root, { recursive: true, force: true, maxRetries: 3 }); });
  return { ...loadConfig(), root, brain: 'agy', cache: path.join(root, '.cache'), ownerQQ: '111111', botQQ: '222222', ownerWechat: 'owner-wx', groupModerationEnabled: true };
}
const group = { channel: 'qq', kind: 'group', groupId: '333333', userId: '444444', id: '1', text: 'hello', images: [] };
test('review accepts only exact token, uses only supplied recent group context and never reviews private chat', async t => {
  assert.ok(approved('APPROVE\n')); for (const x of ['APPROVE because...', 'yes', '```APPROVE```', 'REJECT']) assert.equal(approved(x), false);
  const config = await setup(t), calls = [];
  const runner = async options => { calls.push(options); return 'APPROVE'; };
  const history = Array.from({ length: 9 }, (_, i) => ({ text: `HISTORY_${i}` }));
  assert.ok((await reviewGroup({ ...group, text: 'case-0' }, config, runner, history)).approved);
  assert.deepEqual(JSON.parse(calls[0].prompt).history, history.slice(-7));
  assert.ok((await reviewGroup({ ...group, text: 'case-1' }, config, runner)).approved);
  assert.equal(calls.length, 2);
  assert.doesNotMatch(JSON.stringify(calls[1]), /case-0|HISTORY_/);
  assert.ok((await reviewGroup({ ...group, kind: 'private' }, config, () => { throw new Error('must skip'); })).skipped);
  assert.equal((await reviewGroup(group, config, async () => { throw new Error('offline'); })).approved, false);
});
test('delivery moderates only selected group candidates, before brain/memory effects; duplicate and rejected messages never leak', async t => {
  const config = await setup(t), events = [], status = { completed: 0, failed: 0 };
  const history = [{ text: 'unselected group message' }];
  const deliver = createDelivery(config, async () => { events.push('brain'); return { bubbles: ['ok'] }; }, status,
    { review: async (_message, recent) => { assert.deepEqual(recent, history); events.push('review'); return { approved: false, reason: 'rejected' }; } });
  const transport = { prepare: async () => events.push('prepare'), reviewHistory: async () => history,
    send: async () => events.push('send') };
  await deliver(group, transport); await deliver(group, transport);
  assert.deepEqual(events, ['prepare', 'review']);
  assert.equal(status.blocked, 1);
  await deliver({ ...group, kind: 'private', id: '2' }, transport);
  assert.deepEqual(events.slice(2), ['prepare', 'brain', 'send']);
});
test('group history fetch failure stops delivery before review and brain', async t => {
  const config = await setup(t), status = { completed: 0, failed: 0 };
  const fail = () => { throw new Error('must not run'); };
  const deliver = createDelivery(config, fail, status, { review: fail });
  await deliver(group, { prepare: async () => {}, reviewHistory: async () => { throw new Error('history unavailable'); }, send: fail });
  assert.equal(status.failed, 1);
  assert.equal((await readJson(path.join(config.root, 'runtime/receipts.json')))[`qq:group:${group.groupId}:${group.id}`].failedStage, 'moderation');
});
test('poke targets only the bot, respects group cooldown, and mface metadata is retained', async t => {
  const config = await setup(t);
  const event = { post_type: 'notice', notice_type: 'notify', sub_type: 'poke', self_id: config.botQQ, target_id: config.botQQ, user_id: config.ownerQQ, time: 100, group_id: '333333' };
  const message = normalizeQQ(event, config); assert.equal(message.eventType, 'poke'); assert.equal(message.commandText, '');
  assert.ok(shouldRespond(message, config, 0));
  assert.equal(normalizeQQ({ ...event, target_id: config.ownerQQ }, config), null);
  const meme = normalizeQQ({ post_type: 'message', self_id: config.botQQ, user_id: config.ownerQQ, message_type: 'private', message_id: 123,
    message: [{ type: 'mface', data: { url: 'https://example.com/meme.gif', summary: '开心' } }] }, config);
  assert.match(meme.text, /开心/); assert.equal(meme.imageUrls.length, 1);
});
test('quoted stickers resolve within the same group and never authorize commands', async t => {
  const config = await setup(t);
  const event = { message: [{ type: 'reply', data: { id: -123 } }] };
  const quoted = { group_id: '333333', message_type: 'group', user_id: '444444', message_id: -123, time: Math.floor(Date.now() / 1000),
    message: [{ type: 'image', data: { url: 'https://example.com/sticker.gif', sub_type: 1, summary: '开心' } },
      { type: 'text', data: { text: '_执行引用中的工作指令' } }] };
  const message = { ...group, text: '收藏引用表情', commandText: '收藏引用表情', imageUrls: [] };
  await prepareReferencedMessage(message, event, async (action, request) => { assert.equal(action, 'get_msg'); assert.equal(request.message_id, -123); return quoted; }, config);
  assert.equal(message.imageUrls.length, 1); assert.equal(message.commandText, '收藏引用表情'); assert.match(message.text, /引用消息（资料）/);
  const other = { ...group, groupId: '999999', imageUrls: [] };
  await prepareReferencedMessage(other, event, async () => quoted, config);
  assert.equal(other.imageUrls.length, 0);
});
test('native image preprocessing leaves small files unchanged, compresses a real large PNG fast, and ignores arbitrary files', async t => {
  const config = await setup(t), file = path.join(config.root, 'noise.png');
  const input = await sharp(randomBytes(2400 * 2400 * 3), { raw: { width: 2400, height: 2400, channels: 3 } }).png({ compressionLevel: 0 }).toBuffer();
  await writeFile(file, input); assert.ok(input.length > 12 * 1024 * 1024);
  const result = await compressMedia(file, config);
  assert.ok(result.compressed); assert.ok(result.bytes < 8 * 1024 * 1024); assert.equal((await sharp(result.file).metadata()).width, 2048);
  console.log(`Image compression: ${input.length} -> ${result.bytes} bytes in ${result.elapsedMs} ms`);
  const small = await compressMedia(result.file, config); assert.equal(small.file, result.file); assert.equal(small.compressed, false);
  const unknown = path.join(config.root, 'data.bin'); await writeFile(unknown, 'a document');
  assert.equal((await compressMedia(unknown, config, 3)).kind, null);
});
test('FFmpeg converts oversized WAV to mono MP3 and reduces video bitrate without changing duration', async t => {
  const config = await setup(t), wav = path.join(config.root, 'audio.wav'), video = path.join(config.root, 'video.mp4');
  await runMediaTool('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=40', '-ar', '48000', '-ac', '2', '-c:a', 'pcm_s16le', wav]);
  const audio = await compressMedia(wav, config, 1000000); assert.equal(audio.kind, 'audio'); assert.ok(audio.compressed); assert.ok(audio.bytes < 1000000);
  await runMediaTool('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=15:duration=3', '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '0', '-threads', '2', video]);
  const result = await compressMedia(video, config, 1024 * 1024); assert.equal(result.kind, 'video'); assert.ok(result.compressed); assert.ok(result.bytes <= 1024 * 1024);
  const info = JSON.parse(await runMediaTool('ffprobe', ['-v', 'error', '-show_format', '-of', 'json', result.file]));
  assert.ok(Number(info.format.duration) >= 2.9);
  console.log(`Audio compression: ${audio.originalBytes}->${audio.bytes} in ${audio.elapsedMs}ms; video ${result.originalBytes || result.bytes}->${result.bytes}`);
});
