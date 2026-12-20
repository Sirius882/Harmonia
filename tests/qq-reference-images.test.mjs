import { test } from 'node:test';
import assert from 'node:assert/strict';
import dns from 'node:dns';
import http from 'node:http';
import net from 'node:net';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, readFile } from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import { CACHE } from '../lib/config.mjs';
import { modeFor, ownerAccess } from '../lib/store.mjs';

// Capture a deterministic public DNS answer in the upstream validator, before loading
// the adapter. Actual sockets are redirected to the test server, never the Internet.
const originalLookup = dns.promises.lookup;
let dnsRows = [{ address: '93.184.216.34', family: 4 }];
dns.promises.lookup = async () => dnsRows;
const { normalizeQQ, prepareReferencedMessage, prepareQQImages, prepareQQMedia, createQQ } = await import('../adapters/qq.mjs');
const { safeFetchBuffer } = await import('../vendor/qq-bridge/src/safe-fetch.js');
const { downloadImage } = await import('../lib/download-media.mjs');
dns.promises.lookup = originalLookup;

async function fixture(t) {
  await mkdir(CACHE, { recursive: true });
  const root = await mkdtemp(path.join(CACHE, 'qq-reference-images-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  return { root, cache: path.join(root, 'media-cache'), botQQ: '222222', ownerQQ: '111111', groups: ['333333'],
    aliases: [], token: 'x'.repeat(64), port: 0, probability: 0, cooldown: 0, timeout: 5000 };
}
const image = data => ({ type: 'image', data });
function incoming(config, segments = []) {
  return { post_type: 'message', self_id: config.botQQ, user_id: '444444', group_id: '333333', message_type: 'group',
    message_id: 10, time: Math.floor(Date.now() / 1000), message: [{ type: 'text', data: { text: 'CURRENT' } }, ...segments] };
}
function quoted(config, message) {
  return { message_id: -9, message_type: 'group', group_id: '333333', sender: { user_id: config.ownerQQ },
    time: Math.floor(Date.now() / 1000) - 2, message };
}
const reference = { message: [{ type: 'reply', data: { id: '-9' } }] };

test('quoted images download under an enabled environment proxy and reach the main brain as exact image bytes', async t => {
  const config = await fixture(t);
  const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: 'red' } }).png().toBuffer();
  const server = http.createServer((req, res) => { assert.equal(req.headers.host, 'images.example.com'); res.end(png); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const restoreProxy = http.setGlobalProxyFromEnv({ HTTP_PROXY: 'http://127.0.0.1:9', HTTPS_PROXY: 'http://127.0.0.1:9', NO_PROXY: '' });
  t.after(restoreProxy);
  const url = 'http://images.example.com/reference.png';
  await assert.rejects(safeFetchBuffer(url), { code: 'ERR_INVALID_ARG_VALUE' }, 'Reproduces the original Host versus proxy authority failure');
  let connections = 0;
  t.mock.method(http.Agent.prototype, 'createConnection', function(options) {
    connections++;
    assert.equal(options.host, 'images.example.com', 'The original authority is preserved');
    options.lookup(options.host, { all: true }, (error, addresses) => {
      assert.equal(error, null); assert.deepEqual(addresses, [{ address: '93.184.216.34', family: 4 }]);
    });
    return net.createConnection({ host: '127.0.0.1', port: server.address().port });
  });
  const raw = incoming(config, [...reference.message, { type: 'at', data: { qq: config.botQQ } }]);
  const message = normalizeQQ(raw, config);
  await prepareReferencedMessage(message, raw, async () => quoted(config, [image({ url, file: 'cached.png' })]), config);
  await prepareQQMedia(message, config);
  assert.equal(connections, 1); assert.equal(message.images.length, 1); assert.equal(message.visionImages.length, 1);
  assert.deepEqual(await readFile(message.visionImages[0]), png);
  const calls = [];
  const client = { async callUnary(name, data) {
    calls.push({ name, data });
    const value = name === 'session/modelCatalog' ? { default: { provider: 'test', model: 'test' }, groups: [{ id: 'test', models: [{ id: 'test' }] }] }
      : name === 'session/create' ? { sessionId: 'reference-test' } : {};
    return { result: { ok: true, value } };
  } };
  await runDsh({ prompt: message.text, images: message.visionImages, scope: 'qq-group-333333', owner: false }, config, client,
    async (_client, _session, submit) => { await submit(); return 'fixture reply'; });
  const content = calls.find(row => row.name === 'session/prompt').data.content;
  assert.deepEqual(content.filter(block => block.type === 'image'), [{ type: 'image', mediaType: 'image/png', data: png.toString('base64') }]);
  assert.match(content[0].text, /CURRENT.*引用内容/s);
  assert.equal(http.globalAgent.options.proxyEnv.HTTP_PROXY, 'http://127.0.0.1:9', 'Global proxy settings stay enabled');
});

test('get_msg array, envelope, CQ string and raw_message variants preserve quote images and current authorization', async t => {
  const config = await fixture(t), url = 'https://example.com/image?a=1&b=2,c=3';
  const segments = [{ type: 'text', data: { text: '_QUOTED' } }, { type: 'at', data: { qq: config.botQQ } }, image({ file: url })];
  const row = quoted(config, segments);
  const cq = '_QUOTED[CQ:at,qq=222222][CQ:image,file=https://example.com/image?a=1&amp;b=2&#44;c=3]';
  for (const result of [row, { status: 'ok', retcode: 0, data: row }, { data: row }, { ...row, message: cq }, { ...row, message: undefined, raw_message: cq }]) {
    const message = normalizeQQ(incoming(config), config);
    await prepareReferencedMessage(message, reference, async (action, params) => {
      assert.equal(action, 'get_msg'); assert.deepEqual(params, { message_id: -9 }); return result;
    }, config);
    assert.deepEqual(message.imageUrls, [url]); assert.equal(message.quotedMessageId, '-9');
    assert.equal(message.commandText, 'CURRENT'); assert.equal(message.userId, '444444');
    assert.equal(message.mentioned, false); assert.equal(modeFor(message, config), 'chat'); assert.equal(ownerAccess(message, config), false);
  }
});

test('image downloader retains DNS failover, redirect validation, image signatures and byte limits', async t => {
  const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: 'red' } }).png().toBuffer();
  const server = http.createServer((req, res) => {
    if (req.url === '/private') { res.writeHead(302, { Location: 'http://127.0.0.1/private' }); res.end(); }
    else if (req.url === '/redirect') { res.writeHead(302, { Location: '/image' }); res.end(); }
    else if (req.url === '/bad-redirect') { res.writeHead(302, { Location: 'http://[' }); res.end(); }
    else if (req.url === '/chunked') { res.write(png.subarray(0, 20)); res.end(png.subarray(20)); }
    else if (req.url === '/html') res.end('<html>not an image</html>');
    else res.end(png);
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  dnsRows = [...dnsRows, { address: '2606:4700::1111', family: 6 }];
  t.after(() => { dnsRows = dnsRows.slice(0, 1); });
  let connections = 0;
  t.mock.method(http.Agent.prototype, 'createConnection', function() {
    return net.createConnection({ host: '127.0.0.1', port: ++connections === 1 ? 1 : server.address().port });
  });
  assert.deepEqual((await downloadImage('http://failover.example.com/image')).buffer, png);
  assert.equal(connections, 2, 'A refused first address falls back to the next validated address');
  assert.deepEqual((await downloadImage('http://failover.example.com/redirect')).buffer, png);
  await assert.rejects(downloadImage('http://failover.example.com/private'), /内网/);
  await assert.rejects(downloadImage('http://failover.example.com/bad-redirect'), /Invalid URL/);
  await assert.rejects(downloadImage('http://failover.example.com/html'), /Invalid image/);
  await assert.rejects(downloadImage('http://failover.example.com/image', 12), /Media response rejected|Media exceeds/);
  await assert.rejects(downloadImage('http://failover.example.com/chunked', 12), /Media exceeds/);
});

test('missing or expired image URLs use safe get_image cache references and disclose unavailable pictures', async t => {
  const config = await fixture(t), png = await sharp({ create: { width: 2, height: 2, channels: 3, background: 'blue' } }).png().toBuffer();
  for (const fields of [{ file: 'cached.png' }, { file_id: 'cached.png' }, { file: 'cached.png', url: 'https://example.com/stale' }]) {
    const message = normalizeQQ(incoming(config), config), calls = [];
    await prepareReferencedMessage(message, reference, async () => quoted(config, [image(fields)]), config);
    await prepareQQImages(message, config, async url => {
      if (url.endsWith('/stale')) throw new Error('HTTP 403');
      assert.equal(url, 'https://example.com/fresh'); return { buffer: png };
    }, async (action, params) => {
      calls.push(action); assert.deepEqual(params, { file: 'cached.png' });
      return { status: 'ok', retcode: 0, data: { file: 'https://example.com/fresh' } };
    });
    assert.deepEqual(calls, ['get_image']); assert.equal(message.images.length, 1); assert.equal(message.imageFiles, undefined);
  }
  for (const fields of [{ file: 'C:\\private.png' }, {}, { file: 'missing.png' }]) {
    const message = normalizeQQ(incoming(config), config);
    await prepareReferencedMessage(message, reference, async () => quoted(config, [image(fields)]), config);
    await prepareQQImages(message, config, async () => { throw new Error('unavailable'); }, async () => { throw new Error('not cached'); });
    assert.deepEqual(message.images, []); assert.match(message.text, /CURRENT.*1 张图片未能加载/s);
  }
});

test('failed, malformed, mismatched and foreign get_msg results never supply quote images', async t => {
  const config = await fixture(t), row = quoted(config, [image({ url: 'https://example.com/image' })]);
  for (const result of [null, { status: 'failed', retcode: 1, data: row }, { ...row, message: {} }, { ...row, message_id: -8 }]) {
    const message = normalizeQQ(incoming(config), config);
    await assert.rejects(prepareReferencedMessage(message, reference, async () => result, config));
    assert.deepEqual(message.imageUrls, []); assert.equal(message.quotedMessageId, undefined);
  }
  for (const result of [{ ...row, group_id: '999999' }, { ...row, message_type: 'private' }, { ...row, time: undefined }, { ...row, time: row.time - 5 * 86400 }]) {
    const message = normalizeQQ(incoming(config), config);
    await prepareReferencedMessage(message, reference, async () => result, config);
    assert.deepEqual(message.imageUrls, []); assert.equal(message.quotedMessageId, undefined); assert.match(message.text, /未读取|不读取/);
  }
  for (const id of ['invalid', '0', '9007199254740992']) {
    await assert.rejects(prepareReferencedMessage(normalizeQQ(incoming(config), config), { message: [{ type: 'reply', data: { id } }] },
      async () => { assert.fail('Invalid reply IDs must not call OneBot'); }, config), /Invalid reply ID/);
  }
});

test('transport get_msg failure retains current text with an explicit quote failure notice', async t => {
  const config = await fixture(t), done = Promise.withResolvers();
  const qq = createQQ(config, async (message, transport) => {
    try {
      await transport.prepare(); assert.match(message.text, /CURRENT.*引用附件暂不可用/s);
      assert.deepEqual(message.images, []); assert.equal(message.commandText, 'CURRENT'); done.resolve();
    } catch (error) { done.reject(error); }
  });
  t.after(() => qq.close()); const address = await qq.start();
  const { default: WebSocket } = await import('ws');
  const socket = new WebSocket(`ws://127.0.0.1:${address.port}/ws`, { headers: { Authorization: `Bearer ${config.token}`, 'X-Self-ID': config.botQQ } });
  t.after(() => socket.terminate()); await once(socket, 'open');
  socket.on('message', bytes => {
    const request = JSON.parse(bytes); assert.equal(request.action, 'get_msg');
    socket.send(JSON.stringify({ status: 'failed', retcode: 1, echo: request.echo, data: null }));
  });
  socket.send(JSON.stringify(incoming(config, [...reference.message, { type: 'at', data: { qq: config.botQQ } }])));
  await done.promise;
});

test('proxy fake-IP DNS answers are accepted for hostnames under proxy mode while literal fake-IPs and LAN IPs stay blocked', async t => {
  const config = await fixture(t);
  config.env = { OUTBOUND_PROXY: 'http://127.0.0.1:7897' };
  const png = await sharp({ create: { width: 4, height: 4, channels: 3, background: 'green' } }).png().toBuffer();
  const server = http.createServer((req, res) => {
    assert.equal(req.headers.host, 'multimedia.nt.qq.com.cn');
    res.end(png);
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));

  dnsRows = [{ address: '198.18.0.45', family: 4 }];
  t.after(() => { dnsRows = [{ address: '93.184.216.34', family: 4 }]; });

  // Without allowProxyFakeIp or an active proxy, 198.18.x.x remains blocked.
  await assert.rejects(downloadImage('http://multimedia.nt.qq.com.cn/download?id=1', undefined, undefined, undefined, { allowProxyFakeIp: false }), /内网/);
  // Literal fake-IP URLs remain blocked even when allowProxyFakeIp is enabled.
  await assert.rejects(downloadImage('http://198.18.0.45/download?id=1', undefined, undefined, undefined, { allowProxyFakeIp: true }), /内网/);

  t.mock.method(http.Agent.prototype, 'createConnection', function(options) {
    assert.equal(options.host, 'multimedia.nt.qq.com.cn');
    return net.createConnection({ host: '127.0.0.1', port: server.address().port });
  });

  const message = { channel: 'qq', kind: 'private', userId: config.ownerQQ, text: '', imageUrls: ['http://multimedia.nt.qq.com.cn/download?id=1'], imageFiles: ['cached.png'] };
  await prepareQQImages(message, config);
  assert.equal(message.images.length, 1);
  assert.deepEqual(await readFile(message.images[0]), png);

  // Real private LAN / loopback DNS answers stay blocked even with allowProxyFakeIp.
  dnsRows = [{ address: '192.168.1.10', family: 4 }];
  await assert.rejects(downloadImage('http://multimedia.nt.qq.com.cn/download?id=2', undefined, undefined, undefined, { allowProxyFakeIp: true }), /内网/);
});
