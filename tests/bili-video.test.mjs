import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile, rm, symlink } from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import { CACHE } from '../lib/config.mjs';
import { attachBiliImages, renderBiliOutput } from '../lib/bili-images.mjs';
import { BILI_WATCH_COMMANDS, createBiliWatch, parseAtRange, parseBangumiId, parseBvid } from '../lib/bili-watch.mjs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { prepareVideoFrames, fitImageBatch, runMediaTool } from '../lib/media.mjs';

async function fixture(t) {
  await mkdir(CACHE, { recursive: true });
  const root = await mkdtemp(path.join(CACHE, 'bili-video-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  return root;
}

test('Bili tools attach bounded real images with matching times; read-only tools stay owner-only', async t => {
  const root = await fixture(t), dir = path.join(root, 'frames'); await mkdir(dir);
  const files = Array.from({ length: 20 }, (_, i) => `BV1444B6pE71-${String(i + 1).padStart(2, '0')}.jpg`);
  for (const name of files) await sharp({ create: { width: 16, height: 16, channels: 3, background: 'red' } }).jpeg().toFile(path.join(dir, name));
  await writeFile(path.join(dir, 'manifest.json'), JSON.stringify({ ok: true, files, step: 10 }));
  const stored = [];
  const result = await attachBiliImages({ command: 'frames' }, { ok: true, text: `目录: ${dir}` }, 'result', root, {
    async admitPromptContent(images) { stored.push(...images); return images.map((_, i) => ({ type: 'image', attachment: { attachmentId: `fixture-${i}`, mediaType: 'image/jpeg' } })); },
  });
  assert.equal(result.images.length, 12); assert.equal(result.files.length, 12); assert.match(result.text, /第0秒/); assert.match(result.text, /第190秒/);
  assert.match(result.text, /候选20张/); assert.match(result.text, /不代表逐帧看完/);
  assert.equal((await sharp(Buffer.from(stored[0].data, 'base64')).metadata()).format, 'jpeg');
  assert.equal(result.images[0].attachment.attachmentId, 'fixture-0'); assert.equal(result.images[0].data, undefined);
  assert.equal(renderBiliOutput({}, result, () => [{ type: 'text', text: 'result' }]).length, 13);
  assert.equal((await attachBiliImages({ command: 'sub' }, { ok: true, text: `目录: ${dir}` }, 'subtitle', root)).images, undefined);
});

test('Bili image intake rejects paths and junctions outside its cache, incomplete frames and missing files', async t => {
  const root = await fixture(t), cache = path.join(root, 'cache'), outside = path.join(root, 'outside');
  await mkdir(cache); await mkdir(outside);
  const secretImage = path.join(outside, 'private.jpg');
  await sharp({ create: { width: 16, height: 16, channels: 3, background: 'blue' } }).jpeg().toFile(secretImage);
  const linked = path.join(cache, 'linked'); await symlink(outside, linked, 'junction');
  for (const file of [secretImage, path.join(linked, 'private.jpg'), path.join(cache, 'missing.jpg')]) {
    const result = await attachBiliImages({ command: 'peek' }, { ok: true, text: `拼图: ${file}` }, 'result', cache);
    assert.equal(result.images.length, 0); assert.match(result.text, /不能声称看到/);
  }
  await writeFile(path.join(cache, 'manifest.json'), '{"ok":false}');
  assert.equal((await attachBiliImages({ command: 'frames' }, { ok: false, text: `目录: ${cache}` }, 'failed', cache)).images.length, 0);
  await rm(linked); // Remove the junction before fixture cleanup on Windows.
});

test('built-in bili-watch exposes only read-only commands, parses IDs/times, and stays inside cache', async t => {
  for (const name of ['search', 'hot', 'peek', 'view', 'sub', 'comments', 'danmaku', 'asr', 'frames', 'sheet', 'substrip', 'ocr', 'text',
    'bangumi-search', 'bangumi-detail', 'bangumi-timeline', 'bangumi-rank']) {
    assert.ok(BILI_WATCH_COMMANDS.includes(name));
  }
  assert.equal(BILI_WATCH_COMMANDS.some(c => /login|publish|like|coin|follow|send|post|clean/.test(c)), false);
  assert.equal(parseBvid('BV1444B6pE71'), 'BV1444B6pE71');
  assert.equal(parseBvid('https://www.bilibili.com/video/BV1444B6pE71?p=2'), 'BV1444B6pE71');
  assert.equal(parseBvid('https://example.com/BV1444B6pE71'), null);
  assert.equal(parseBangumiId('ss12345'), 'ss12345');
  assert.equal(parseBangumiId('https://www.bilibili.com/bangumi/play/ep67890?spm=1'), 'ep67890');
  assert.equal(parseBangumiId('invalid'), null);
  assert.deepEqual(parseAtRange('01:10-01:14', 120, 2), [70, 72, 74]);
  assert.deepEqual(parseAtRange('00:05', 3), [2.5]);

  const cache = await fixture(t);
  const calls = [];
  const jsonRes = body => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  const bili = createBiliWatch({ root: cache, cache }, {
    cacheRoot: path.join(cache, 'bw'),
    async fetchImpl(url) {
      calls.push(String(url));
      if (url.includes('/popular')) {
        return jsonRes({ code: 0, data: { list: [{ bvid: 'BV1444B6pE71', title: '测试视频', owner: { name: 'UP主' }, stat: { view: 12345 }, duration: 95 }] } });
      }
      if (url.includes('/view?bvid=')) {
        return jsonRes({ code: 0, data: { aid: 1, cid: 2, title: '测试视频', desc: '简介内容', owner: { name: 'UP主', mid: 9 }, duration: 95, stat: { view: 12000, like: 30, coin: 10, reply: 5 }, pages: [{ page: 1, cid: 2, duration: 95, part: 'P1' }] } });
      }
      if (url.includes('/nav')) {
        return jsonRes({ code: 0, data: { wbi_img: { img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png', sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png' } } });
      }
      if (url.includes('/wbi/search/type')) {
        return jsonRes({ code: 0, data: { result: [{ bvid: 'BV1444B6pE71', title: '<em>节点</em>教程', author: '作者', play: 2000, duration: '01:35', pubdate: Math.floor(Date.now() / 1000) }] } });
      }
      if (url.includes('/wbi/v2')) {
        return jsonRes({ code: 0, data: { subtitle: { subtitles: [{ lan: 'zh-CN', lan_doc: '中文', subtitle_url: '//aisubtitle.hdslb.com/test.json' }] } } });
      }
      if (url.includes('aisubtitle.hdslb.com/test.json')) {
        return jsonRes({ body: [{ from: 12, content: '第一句字幕' }] });
      }
      if (url.includes('/x/v2/reply')) {
        return jsonRes({ code: 0, data: { replies: [{ member: { uname: '路人' }, like: 8, content: { message: '不错' } }] } });
      }
      if (url.includes('comment.bilibili.com/2.xml')) {
        return new Response('<i><d p="3.2,1,25,16777215">前排 &amp; 打卡</d></i>', { status: 200, headers: { 'content-type': 'application/xml' } });
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  });

  const hot = await bili.readBili({ command: 'hot' });
  assert.equal(hot.ok, true);
  assert.match(hot.text, /BV1444B6pE71/);
  const search = await bili.readBili({ command: 'search', keyword: '节点', days: 7 });
  assert.equal(search.ok, true);
  assert.match(search.text, /节点教程/);
  const view = await bili.readBili({ command: 'view', bv: 'BV1444B6pE71' });
  assert.match(view.text, /简介内容/);
  const comments = await bili.readBili({ command: 'comments', bv: 'BV1444B6pE71' });
  assert.match(comments.text, /路人（赞8）：不错/);
  const danmaku = await bili.readBili({ command: 'danmaku', bv: 'BV1444B6pE71' });
  assert.match(danmaku.text, /\[00:03\] 前排 & 打卡/);
  const sub = await bili.readBili({ command: 'sub', bv: 'BV1444B6pE71' });
  assert.equal(sub.ok, true);
  assert.match(sub.text, /\[00:12\] 第一句字幕/);
  const inspected = await bili.inspectBili('BV1444B6pE71');
  assert.equal(inspected.source, 'subtitle');
  assert.match(inspected.text, /第一句字幕/);
  const rejected = await bili.readBili({ command: 'like', bv: 'BV1444B6pE71' });
  assert.equal(rejected.ok, false);
  const badSubHost = createBiliWatch({ root: cache, cache }, {
    cacheRoot: path.join(cache, 'bw2'),
    async fetchImpl(url) {
      if (url.includes('/view?bvid=')) return jsonRes({ code: 0, data: { aid: 1, cid: 2, title: 't', duration: 10, pages: [{ page: 1, cid: 2, duration: 10 }] } });
      if (url.includes('/nav')) return jsonRes({ code: 0, data: { wbi_img: { img_url: 'https://i0.hdslb.com/a.png', sub_url: 'https://i0.hdslb.com/b.png' } } });
      return jsonRes({ code: 0, data: { subtitle: { subtitles: [{ lan: 'zh-CN', subtitle_url: 'https://evil.example/s.json' }] } } });
    },
  });
  const blockedSub = await badSubHost.readBili({ command: 'sub', bv: 'BV1444B6pE71' });
  assert.equal(blockedSub.ok, false);
  assert.match(blockedSub.text, /Unexpected subtitle host/);
  assert.equal(calls.some(u => u.includes('write') || u.includes('like')), false);
});

test('local ASR adapter preserves entry output, timestamps and failure cleanup', async t => {
  const cache = await fixture(t);
  execFileSync('python', [fileURLToPath(new URL('./test_bili_local_asr.py', import.meta.url))], { windowsHide: true, timeout: 20000,
    stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, PYTHONUTF8: '1', PYTHONPYCACHEPREFIX: path.join(cache, 'pycache'), ASR_TEST_CACHE: cache } });
});

test('real video attachments expose eight distinct timed frames through normal image intake without sticker collection', async t => {
  const root = await fixture(t), file = path.join(root, 'clip.mp4');
  await runMediaTool('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=12:duration=2', '-c:v', 'libx264', '-threads', '2', file]);
  const message = { text: '看这个', images: [] };
  await prepareVideoFrames(file, message, { cache: root });
  await fitImageBatch(message, { cache: root });
  assert.equal(message.visionImages.length, 8); assert.equal(message.images.length, 0); assert.equal(message.videoFrames, undefined);
  assert.match(message.text, /第0.13秒/); assert.match(message.text, /第1.88秒/); assert.match(message.text, /没有听到音轨/);
  assert.notDeepEqual(await readFile(message.visionImages[0]), await readFile(message.visionImages.at(-1)));
  const invalid = path.join(root, 'bad.mp4'); await writeFile(invalid, 'not a video');
  await assert.rejects(prepareVideoFrames(invalid, { text: '', images: [] }, { cache: root }));
});
