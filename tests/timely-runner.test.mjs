import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { CACHE } from '../lib/config.mjs';
import { collectSources, newsSlot } from '../scripts/timely-search.mjs';
import { screenTitles } from '../skills/timely-search/scripts/_agy.mjs';
import { runSourceModel } from '../skills/timely-search/scripts/_model.mjs';
import { messageParts, sendOwnerReport } from '../lib/owner-message.mjs';

const execFileAsync = promisify(execFile);

test('timely-search uses Beijing slots', () => {
  assert.deepEqual(newsSlot(new Date('2026-11-12T00:00:00Z')), { date: '2026-11-12', morning: true });
  assert.deepEqual(newsSlot(new Date('2026-11-12T12:00:00Z')), { date: '2026-11-12', morning: false });
  assert.deepEqual(newsSlot(new Date('2026-11-12T16:00:00Z')), { date: '2026-11-13', morning: true });
});

test('source discovery accepts a new script without a source list and isolates failures', async t => {
  const root = await mkdtemp(path.join(CACHE, 'timely-discovery-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const name of ['new_source.py', 'broken.py', 'invalid.py', '_common.py', '_dsh.mjs']) await writeFile(path.join(root, name), 'fixture');
  const manifest = path.join(root, 'new_source.json');
  await writeFile(manifest, JSON.stringify({ source: 'new_source', articles: [], errors: [] }));
  const invalid = path.join(root, 'invalid.json');
  await writeFile(invalid, '{}');
  const calls = [];
  const exec = async (command, args, options) => {
    calls.push(args);
    assert.equal(command, 'python'); assert.equal(options.windowsHide, true);
    assert.equal(options.env.HARMONIA_TIMELY_BACKEND, 'agy');
    if (args[1].endsWith('broken.py')) throw new Error('offline');
    if (args[1].endsWith('invalid.py')) return { stdout: JSON.stringify({ manifest: invalid }) };
    return { stdout: JSON.stringify({ manifest }) };
  };
  const result = await collectSources(root, root, { now: 123, morning: true, exec, backend: 'agy' });
  assert.equal(calls.length, 3);
  assert.ok(calls.every(args => args.includes('--morning') && args.includes('123')));
  assert.equal(result.find(x => x.manifest.source === 'new_source').manifest.errors.length, 0);
  assert.equal(result.find(x => x.manifest.source === 'broken.py').manifest.errors.length, 1);
  assert.match(result.find(x => x.manifest.source === 'invalid.py').manifest.errors[0].error, /Invalid source manifest/);
});

test('agy title screening runs on Windows and returns one checked decision per title', async () => {
  const config = { root: CACHE, agyRuntime: 'windows', auxBackend: 'api', geminiApiKey: 'ignored-by-title-screening' };
  const memory = JSON.stringify({ facts: [{ id: 'internal-id', text: 'Game preferences', source: { userId: 'internal-user' } }], todos: [] });
  const inputs = Array.from({ length: 21 }, (_, i) => [memory, 'Apply game preferences', 'true or false', `Title ${i}`]);
  const calls = [];
  const run = async ({ prompt, tools }) => {
    assert.equal(tools, undefined);
    const request = JSON.parse(prompt);
    assert.deepEqual(JSON.parse(request.memory).facts, [{ id: 1, text: 'Game preferences' }]);
    calls.push(...request.titles);
    return JSON.stringify(request.titles.map(title => title === 'Title 20'));
  };
  assert.deepEqual(await screenTitles(inputs, config, run), [...Array(20).fill('false'), 'true']);
  assert.deepEqual(calls, inputs.map(parts => parts[3]));
  assert.deepEqual(
    await screenTitles({ memory, task: 'Apply game preferences', titles: ['Title A', 'Title 20'] }, config, async ({ prompt }) => {
      const request = JSON.parse(prompt);
      return '```json\r\n' + JSON.stringify(request.titles.map(title => title === 'Title 20')) + '\r\n```';
    }),
    ['false', 'true'],
  );
  await assert.rejects(screenTitles(inputs.slice(0, 1), config, async () => '["false"]'), { code: 'NEWS_AGY_TITLE_FORMAT' });
});

test('report splitting keeps complete items and bounds ordinary QQ messages', () => {
  const report = `Timely Search\n1.${'甲'.repeat(2500)}\n2.${'乙'.repeat(2000)}`;
  const parts = messageParts(report);
  assert.equal(parts.length, 2); assert.ok(parts.every(x => x.length <= 3800));
  assert.ok(parts[1].startsWith('2.'));
  assert.throws(() => messageParts('Timely Search\n' + '甲'.repeat(3801)));
  assert.throws(() => messageParts('unrelated message'));
});

test('bot sends only to configured owner and never repeats acknowledged or uncertain reports', async t => {
  const root = await mkdtemp(path.join(CACHE, 'timely-send-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = { root, ownerQQ: '111111', botQQ: '222222', env: { SNOWLUMA_WEBUI_PASSWORD: 'fixture' } };
  const calls = []; let uncertain = false;
  const request = async (url, options) => {
    const body = JSON.parse(options.body || '{}');
    if (url.endsWith('/api/login')) return { ok: true, json: async () => ({ success: true, token: 'fixture-session' }) };
    if (url.endsWith('/api/logout')) return { ok: true };
    calls.push(body);
    assert.equal(body.uin, config.botQQ);
    if (body.action === 'send_private_msg' && uncertain) throw new Error('ack timed out');
    return { ok: true, json: async () => ({ status: 'ok', retcode: 0, data: body.action === 'get_login_info' ? { user_id: Number(config.botQQ) } : { message_id: 123 } }) };
  };
  const report = 'Timely Search\n1.普通测试消息';
  const result = await sendOwnerReport(config, 'acknowledged', report, request);
  assert.equal(result.state, 'completed'); assert.equal(result.historyUpdated, true);
  const sent = calls.filter(x => x.action === 'send_private_msg');
  assert.equal(sent.length, 1); assert.equal(sent[0].params.user_id, Number(config.ownerQQ));
  assert.equal((await sendOwnerReport(config, 'acknowledged', report, request)).repeated, true);
  uncertain = true;
  assert.equal((await sendOwnerReport(config, 'uncertain', report, request)).state, 'failed-or-uncertain');
  assert.equal((await sendOwnerReport(config, 'uncertain', report, request)).repeated, true);
  assert.equal(calls.filter(x => x.action === 'send_private_msg').length, 2);
});

test('title screening _model.mjs forwards to host proxy when set', async t => {
  const root = await mkdtemp(path.join(CACHE, 'timely-proxy-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const inputFile = path.join(root, 'cls-input.json');
  const payload = { kind: 'titles', source: 'cls', memory: '{}', task: 'pick', titles: ['A', 'B'] };
  await writeFile(inputFile, JSON.stringify(payload));
  const received = [];
  const server = createServer(async (req, res) => {
    assert.equal(req.headers.authorization, 'Bearer test-proxy-token');
    const chunks = [];
    for await (const c of req) chunks.push(c);
    received.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(['true', 'false']));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { port } = server.address();
  const modelScript = fileURLToPath(new URL('../skills/timely-search/scripts/_model.mjs', import.meta.url));
  const { stdout } = await execFileAsync(process.execPath, [modelScript, inputFile], {
    env: { ...process.env, HARMONIA_TIMELY_MODEL_URL: `http://127.0.0.1:${port}/`, HARMONIA_TIMELY_MODEL_TOKEN: 'test-proxy-token' },
  });
  assert.deepEqual(JSON.parse(stdout), ['true', 'false']);
  assert.deepEqual(received, [payload]);
});

test('_model.mjs preserves safe error code from host proxy HTTP errors', async t => {
  const root = await mkdtemp(path.join(CACHE, 'timely-proxy-err-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const inputFile = path.join(root, 'gpu-input.json');
  await writeFile(inputFile, JSON.stringify({ kind: 'harmonia', prompt: 'test' }));
  const server = createServer((_req, res) => {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'AGY_UNEXPECTED_TOOL' }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { port } = server.address();
  const modelScript = fileURLToPath(new URL('../skills/timely-search/scripts/_model.mjs', import.meta.url));
  await assert.rejects(
    execFileAsync(process.execPath, [modelScript, inputFile], {
      env: { ...process.env, HARMONIA_TIMELY_MODEL_URL: `http://127.0.0.1:${port}/`, HARMONIA_TIMELY_MODEL_TOKEN: 'test-proxy-token' },
    }),
    error => error.stderr.trim() === 'AGY_UNEXPECTED_TOOL',
  );
});
