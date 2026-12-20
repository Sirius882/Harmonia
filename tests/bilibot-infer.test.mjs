import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { CACHE, loadConfig } from '../lib/config.mjs';
import { createBilibot, createBilibotInfer } from '../lib/bilibili-ai-bot.mjs';
import { createQQ } from '../adapters/qq.mjs';

async function fixture(t) {
  await mkdir(CACHE, { recursive: true });
  const root = await mkdtemp(path.join(CACHE, 'bilibot-infer-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'config'), { recursive: true });
  return {
    ...loadConfig(),
    root,
    brain: 'agy',
    cache: path.join(root, '.cache'),
    port: 0,
    token: 'x'.repeat(64),
    ownerQQ: '111111',
    botQQ: '222222',
    groups: ['333333'],
    qqEnabled: false,
    wechatEnabled: false,
  };
}

test('createBilibotInfer routes text, images and native MCP agent_run through agy and cleans up temp images', async t => {
  const config = await fixture(t);
  const calls = [];
  const infer = createBilibotInfer(config, async input => {
    calls.push({ ...input, existingAtCall: input.images.map(file => existsSync(file)) });
    if (input.tools?.web_search) {
      const toolReply = await input.tools.web_search.run({ query: 'test' }, { signal: input.signal });
      return `agent:${toolReply[0].text}`;
    }
    return '{"review":"好看","score":8.5}';
  }, {
    getTools: () => ({
      web: { search: async ({ query }) => ({ content: `hit:${query}`, sources: [{ title: 'T', url: 'https://example.com', snippet: 'S' }] }) },
      inspectBili: async (bv, signal) => ({ text: `bili:${bv}:${Boolean(signal)}`, source: 'subtitle' }),
      readBili: async () => { throw new Error('readBili must not be called for inspect'); },
    }),
  });

  const textResult = await infer({
    system: 'SYSTEM_PERSONA',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'evaluate video' }] }],
  });
  assert.deepEqual(textResult, { text: '{"review":"好看","score":8.5}', calls: [] });
  assert.equal(calls[0].instructions, 'SYSTEM_PERSONA');
  assert.equal(calls[0].prompt, 'evaluate video');
  assert.deepEqual(calls[0].images, []);

  let callbackHits = 0;
  const callbackServer = http.createServer(async (req, res) => {
    if (req.headers.authorization !== 'Bearer cb-secret' || req.url !== '/tool') {
      res.writeHead(403);
      res.end();
      return;
    }
    callbackHits++;
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ isError: false, text: `tool:${parsed.name}:${parsed.arguments.query}` }));
  });
  await new Promise(resolve => callbackServer.listen(0, '127.0.0.1', resolve));
  t.after(() => callbackServer.close());
  const cbPort = callbackServer.address().port;

  const pngBase64 = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64');
  const agentResult = await infer({
    operation: 'agent_run',
    callbackUrl: `http://127.0.0.1:${cbPort}/tool`,
    callbackToken: 'cb-secret',
    system: 'BILI_SYSTEM',
    tools: [{ name: 'web_search', description: 'search', parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } }],
    content: [{ type: 'text', text: 'check' }, { type: 'image', mediaType: 'image/png', data: pngBase64 }],
  });
  assert.equal(agentResult.text, 'agent:tool:web_search:test');
  assert.equal(callbackHits, 1);
  assert.deepEqual(calls[1].existingAtCall, [true]);
  assert.equal(existsSync(calls[1].images[0]), false);
  const leftovers = await readdir(config.cache).catch(() => []);
  assert.equal(leftovers.some(name => name.startsWith('bilibot-img-')), false);

  const searchResult = await infer({ operation: 'search', query: 'abc' });
  assert.match(searchResult.text, /hit:abc/);
  const inspectResult = await infer({ operation: 'inspect', bvid: 'BV1234567890' });
  assert.deepEqual(inspectResult, { text: 'bili:BV1234567890:true', source: 'subtitle' });

  // Legacy external tool-loop proxy calls must be rejected on agy.
  await assert.rejects(infer({
    system: 's',
    tools: [{ name: 'web_search', description: 'search', parameters: { type: 'object' } }],
    messages: [{ role: 'user', content: [{ type: 'text', text: 'check' }] }],
  }), { status: 400 });
  await assert.rejects(infer({ system: 's', messages: [] }), { status: 400 });
  await assert.rejects(infer({ system: 's', messages: [{ role: 'user', content: [{ type: 'image', mediaType: 'image/gif', data: pngBase64 }] }] }), { status: 400 });
});

test('createBilibotInfer enforces concurrency limit and maps agy failures to 503', async t => {
  const config = await fixture(t);
  let release;
  const blocker = new Promise(resolve => { release = resolve; });
  const slow = createBilibotInfer(config, async () => { await blocker; return 'ok'; });
  const active = [
    slow({ system: '', messages: [{ role: 'user', content: [{ type: 'text', text: '1' }] }] }),
    slow({ system: '', messages: [{ role: 'user', content: [{ type: 'text', text: '2' }] }] }),
    slow({ system: '', messages: [{ role: 'user', content: [{ type: 'text', text: '3' }] }] }),
  ];
  await assert.rejects(slow({ system: '', messages: [{ role: 'user', content: [{ type: 'text', text: '4' }] }] }), { status: 429 });
  release();
  assert.equal((await Promise.all(active)).length, 3);

  const failing = createBilibotInfer(config, async () => { throw new Error('AGY_INCOMPLETE'); });
  await assert.rejects(failing({ system: '', messages: [{ role: 'user', content: [{ type: 'text', text: 'x' }] }] }), { status: 503 });
});

test('QQ bridge exposes /harmonia/bilibot-infer only with bearer token and no origin', async t => {
  const config = await fixture(t);
  const infer = createBilibotInfer(config, async input => `echo:${input.prompt}`);
  const qq = createQQ(config, async () => {}, () => ({}), { bilibotInfer: infer });
  t.after(() => qq.close());
  const { port } = await qq.start();
  const base = `http://127.0.0.1:${port}/harmonia/bilibot-infer`;

  const unauth = await fetch(base, { method: 'POST', body: '{}' });
  assert.equal(unauth.status, 403);
  const withOrigin = await fetch(base, {
    method: 'POST',
    headers: { Authorization: `Bearer ${config.token}`, Origin: 'http://localhost' },
    body: '{}',
  });
  assert.equal(withOrigin.status, 403);
  const badInput = await fetch(base, {
    method: 'POST',
    headers: { Authorization: `Bearer ${config.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ system: '', messages: [] }),
  });
  assert.equal(badInput.status, 400);
  const ok = await fetch(base, {
    method: 'POST',
    headers: { Authorization: `Bearer ${config.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ system: 's', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] }),
  });
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { text: 'echo:hi', calls: [] });
});

test('bilibot_runtime routes all LLM, search, inspect and native agent_run calls to HARMONIA_BILIBOT_LLM on agy', async () => {
  const config = loadConfig();
  const python = path.join(config.root, 'vendor/bilibili-ai-bot-python/Scripts/python.exe');
  if (!existsSync(python)) return;
  const bilibot = createBilibot({ ...config, brain: 'agy' });
  assert.ok(bilibot?.infer);
  const script = `
import asyncio, json, os
from unittest.mock import MagicMock
import sys
sys.path.insert(0, 'scripts')
import bilibot_runtime

class Resp:
    def __init__(self, payload): self.payload = payload
    def raise_for_status(self): pass
    async def json(self): return self.payload
    async def __aenter__(self): return self
    async def __aexit__(self, *a): pass

async def main():
    calls = []
    http = MagicMock()
    def post(url, **kw):
        calls.append((url, kw.get('json'), kw.get('timeout')))
        return Resp({'text': 'ok', 'calls': []})
    http.post = post
    ctx = bilibot_runtime.HostContext(http)
    os.environ['HARMONIA_BILIBOT_LLM'] = 'http://127.0.0.1:8080/harmonia/bilibot-infer'
    os.environ['HARMONIA_BILIBOT_BRIDGE'] = 'http://127.0.0.1:8080'
    os.environ['HARMONIA_BILIBOT_TOKEN'] = 'tok'
    await ctx.generate('hello', 'sys')
    await ctx.call_host('dsh', {'operation': 'search', 'query': 'q'})
    await ctx.call_host('dsh', {'operation': 'inspect', 'bvid': 'BV1234567890'})
    await ctx.call_host('bridge', {'op': 'list'})
    tool = bilibot_runtime.FunctionTool(name='ping', description='p', parameters={'type': 'object', 'properties': {}}, handler=lambda ev: 'pong')
    out = await ctx.run_tools(None, 'hi', 'sys', [tool], 3, 5, 100)
    print(json.dumps([(u, bool(t), p.get('operation')) for u, p, t in calls] + [['out', out]]))

asyncio.run(main())
`;
  const out = execFileSync(python, ['-c', script], { cwd: config.root, encoding: 'utf8', windowsHide: true });
  assert.deepEqual(JSON.parse(out.trim()), [
    ['http://127.0.0.1:8080/harmonia/bilibot-infer', false, null],
    ['http://127.0.0.1:8080/harmonia/bilibot-infer', false, 'search'],
    ['http://127.0.0.1:8080/harmonia/bilibot-infer', true, 'inspect'],
    ['http://127.0.0.1:8080/harmonia/bilibot-memory', false, null],
    ['http://127.0.0.1:8080/harmonia/bilibot-infer', true, 'agent_run'],
    ['out', 'ok'],
  ]);
});

test('createBilibot never writes video/bangumi/dynamic watch records into LivingMemory and collect_watch_history reads local logs', async t => {
  const config = loadConfig();
  const python = path.join(config.root, 'vendor/bilibili-ai-bot-python/Scripts/python.exe');
  if (!existsSync(python)) return;
  let applied = 0;
  const fakeMemory = {
    list: async () => ({ facts: [], todos: [] }),
    recall: async () => ({ facts: [], todos: [] }),
    apply: async () => { applied++; return true; },
  };
  const bilibot = createBilibot({ ...config, brain: 'agy' }, fakeMemory);
  await bilibot.memory({
    op: 'save',
    record: { rpid: 'proactive_watch_1', memory_type: 'video', bvid: 'BV1xx', text: '看过视频', time: '2026-12-10 08:00' },
  });
  await bilibot.memory({
    op: 'save',
    record: { rpid: 'bangumi:1', memory_type: 'bangumi', season_id: '1', text: '看过番剧', time: '2026-12-10 08:00' },
  });
  assert.equal(applied, 0);

  const script = `
import json, sys
from types import SimpleNamespace
sys.path.insert(0, 'scripts')
import importlib.util
spec = importlib.util.spec_from_file_location('bilibot_host', 'scripts/bilibili-ai-bot-host.py')
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

bot = SimpleNamespace(
    activity_logs=SimpleNamespace(
        watch=SimpleNamespace(recent=lambda: [
            {'time': '2026-12-09 20:19', 'bvid': 'BV1Hx411V7n9', 'title': '【三无】病名为爱', 'up_name': '三无Marblue', 'up_mid': '284120', 'score': 8.2, 'mood': '平静', 'review': '监护仪画面很有感觉', 'analysis_basis': 'asr', 'source': 'pool', 'content_summary': '翻唱视频'},
            {'time': '2026-12-09 20:20', 'bvid': 'BV1bad', 'title': '失败记录', 'up_name': '测试', 'evaluation_status': 'failed', 'analysis_basis': 'metadata'},
        ]),
        bangumi=SimpleNamespace(recent=lambda: []),
        dynamic_watch=SimpleNamespace(recent=lambda: []),
    ),
    memory_docs=SimpleNamespace(video_memory=SimpleNamespace(read=lambda _d: {})),
)
wake_items = mod.collect_watch_history(bot, for_wake=True)
search_items = mod.collect_watch_history(bot, query='病名为爱', for_wake=False)
print(json.dumps({'wake': len(wake_items), 'bvid': wake_items[0]['bili']['bvid'], 'search': len(search_items)}))
`;
  const out = execFileSync(python, ['-c', script], { cwd: config.root, encoding: 'utf8', windowsHide: true });
  assert.deepEqual(JSON.parse(out.trim()), { wake: 1, bvid: 'BV1Hx411V7n9', search: 1 });
});
