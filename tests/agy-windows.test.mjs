import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawn } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { connect } from 'node:net';
import { createInterface } from 'node:readline';
import { CACHE, ROOT } from '../lib/config.mjs';
import { MAX_IMAGE_BYTES } from '../lib/images.mjs';
import { acpPromptBlocks, agyLaunch, agyMcpTimeoutSeconds, agyModel, AGY_MODEL, agyRuntime, agyWorkLaunch, agyWorkModel, AGY_WORK_MODEL, closeAgyPools, createAgyPool, createAgyReadiness, getAgyPool, isAgyWarningErrorText, isAllowedReadFileCall, isAllowedReadImageCall, resolveAcpToolName, runAgyText } from '../brain/agy.mjs';
import { brainFailureNotice } from '../lib/delivery.mjs';
import { createMcpTurnRouter, serveTurnTools } from '../plugins/agy/turn-tools.mjs';

test('agy runtime is Windows-only and keeps the direct launch', () => {
  assert.equal(agyRuntime({ env: {} }), 'windows');
  assert.equal(agyRuntime({ agyRuntime: 'wsl', env: {} }), 'windows');
  const launch = agyLaunch({ env: { AGY_BIN: 'C:/agy/agy.exe' } }, 'E:\\cache\\agy-turn-1', ['--version']);
  assert.deepEqual(launch, { file: 'C:/agy/agy.exe', args: ['--version'], turn: 'E:\\cache\\agy-turn-1' });
});

test('agyWorkLaunch targets Windows agy directly and models default to helium medium / helium high', () => {
  const defaultConfig = { root: 'E:\\QQbot\\Harmonia', env: { AGY_BIN: 'C:/agy/agy.exe' } };
  assert.deepEqual(agyWorkLaunch(defaultConfig, ['acp', '--dangerously-skip-permissions']), {
    file: 'C:/agy/agy.exe',
    args: ['acp', '--dangerously-skip-permissions'],
    cwd: 'E:\\QQbot\\Harmonia',
  });
  const winConfig = { root: 'E:\\QQbot\\Harmonia', env: { AGY_BIN: 'C:/agy/agy.exe', AGY_WORK_MODEL: 'gemini-helium-xhigh' } };
  assert.deepEqual(agyWorkLaunch(winConfig, ['acp']), { file: 'C:/agy/agy.exe', args: ['acp'], cwd: 'E:\\QQbot\\Harmonia' });
  assert.equal(AGY_WORK_MODEL, 'gemini-helium-high');
  assert.equal(agyWorkModel(defaultConfig), 'gemini-helium-high');
  assert.equal(agyWorkModel(winConfig), 'gemini-helium-xhigh');
  assert.equal(AGY_MODEL, 'gemini-helium-medium');
  assert.equal(agyModel(defaultConfig), 'gemini-helium-medium');
  assert.equal(agyModel({ env: { AGY_MODEL: 'gemini-helium-high' } }), 'gemini-helium-high');
});

test('acpPromptBlocks attaches ordered images with detected MIME types and enforces MAX_IMAGE_BYTES', async t => {
  await mkdir(CACHE, { recursive: true });
  const root = await mkdtemp(path.join(CACHE, 'agy-blocks-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const png = path.join(root, 'a.png');
  const jpg = path.join(root, 'b.jpg');
  const webp = path.join(root, 'c.webp');
  await writeFile(png, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  await writeFile(jpg, Buffer.from([0xff, 0xd8, 0xff, 0xe0]));
  await writeFile(webp, Buffer.from('RIFF\0\0\0\0WEBP'));
  const blocks = await acpPromptBlocks('PROMPT', [png, jpg, webp]);
  assert.deepEqual(blocks, [
    { type: 'text', text: 'PROMPT' },
    { type: 'text', text: '随附图片 1' },
    { type: 'image', mimeType: 'image/png', data: Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64') },
    { type: 'text', text: '随附图片 2' },
    { type: 'image', mimeType: 'image/jpeg', data: Buffer.from([0xff, 0xd8, 0xff, 0xe0]).toString('base64') },
    { type: 'text', text: '随附图片 3' },
    { type: 'image', mimeType: 'image/webp', data: Buffer.from('RIFF\0\0\0\0WEBP').toString('base64') },
  ]);
  const huge = path.join(root, 'huge.png');
  await writeFile(huge, Buffer.alloc(MAX_IMAGE_BYTES + 1, 0x89));
  await assert.rejects(acpPromptBlocks('PROMPT', [huge]), { code: 'AGY_IMAGE_LIMIT' });
});

test('createAgyReadiness skips redundant periodic probes after startup until invalidated', async () => {
  let checks = 0;
  let available = false;
  let tools = false;
  const readiness = createAgyReadiness(async () => { checks++; return available; }, () => tools);

  assert.equal(await readiness.refresh(), false);
  assert.equal(checks, 0);

  tools = true;
  assert.equal(await readiness.refresh(), false);
  assert.equal(checks, 1);

  available = true;
  assert.deepEqual(await Promise.all([readiness.refresh(), readiness.refresh()]), [true, true]);
  assert.equal(checks, 2);

  assert.equal(await readiness.refresh(), true);
  assert.equal(checks, 2);

  assert.equal(readiness.markStale(Object.assign(new Error('timeout'), { code: 'AGY_TIMEOUT' })), true);
  assert.equal(await readiness.refresh(), true);
  assert.equal(checks, 2);

  assert.equal(readiness.markStale(Object.assign(new Error('missing'), { code: 'AGY_START_FAILED' })), false);
  assert.equal(await readiness.refresh(), true);
  assert.equal(checks, 3);

  assert.equal(await readiness.refresh({ force: true }), true);
  assert.equal(checks, 4);
});

test('createAgyReadiness prevents stale in-flight probes from overwriting invalidation', async () => {
  let release;
  let checks = 0;
  const readiness = createAgyReadiness(() => {
    checks++;
    return checks === 1 ? new Promise(resolve => { release = resolve; }) : Promise.resolve(true);
  });

  const pending = readiness.refresh();
  assert.equal(readiness.markStale(), false);
  release(true);
  assert.equal(await pending, false);
  assert.equal(await readiness.refresh(), true);
  assert.equal(checks, 2);
});

test('agyMcpTimeoutSeconds allows long image generation MCP calls while staying bounded', () => {
  assert.equal(agyMcpTimeoutSeconds({}), 600);
  assert.equal(agyMcpTimeoutSeconds({ maxTurnMs: 900000 }), 600);
  assert.equal(agyMcpTimeoutSeconds({ maxTurnMs: 1800000 }), 600);
  assert.equal(agyMcpTimeoutSeconds({ maxTurnMs: 30000 }), 180);
});

test('serveTurnTools aborts in-flight tool execution on notifications/cancelled', async t => {
  await mkdir(CACHE, { recursive: true });
  const dir = await mkdtemp(path.join(CACHE, 'turn-tools-cancel-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  let started = false;
  let aborted = false;
  const server = await serveTurnTools(dir, {
    slow_tool: {
      spec: {
        name: 'slow_tool',
        description: 'wait until cancelled',
        inputSchema: { type: 'object', properties: {}, required: [], additionalProperties: false },
      },
      run: (_args, { signal }) => new Promise((_resolve, reject) => {
        started = true;
        signal.addEventListener('abort', () => {
          aborted = true;
          reject(signal.reason);
        }, { once: true });
      }),
    },
  }, 'sess-cancel', new AbortController().signal);
  t.after(() => server.close());

  const socket = connect(server.address);
  t.after(() => socket.destroy());
  await new Promise(resolve => socket.once('connect', resolve));
  const responses = [];
  const rl = createInterface({ input: socket });
  rl.on('line', line => responses.push(JSON.parse(line)));

  socket.write(`${JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'slow_tool', arguments: {} } })}\n`);
  while (!started) await new Promise(r => setTimeout(r, 10));
  socket.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 7, reason: 'context deadline exceeded' } })}\n`);
  while (!aborted) await new Promise(r => setTimeout(r, 10));
  await new Promise(r => setTimeout(r, 20));
  assert.equal(responses.length, 0);
});

test('createMcpTurnRouter isolates turns across pipe handshake and HTTP MCP transport', async t => {
  await mkdir(CACHE, { recursive: true });
  const dir = await mkdtemp(path.join(CACHE, 'mcp-router-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const router = await createMcpTurnRouter(dir, { enableHttp: true });
  t.after(() => router.close());

  const turnA = router.registerTurn({
    tool_a: {
      spec: { name: 'tool_a', description: 'a', inputSchema: { type: 'object', properties: { v: { type: 'string' } }, required: ['v'], additionalProperties: false } },
      run: async ({ v }, ctx) => `A:${ctx.sessionId}:${v}`,
    },
  }, 's-a', new AbortController().signal);
  t.after(() => turnA.release());

  const turnB = router.registerTurn({
    tool_b: {
      spec: { name: 'tool_b', description: 'b', inputSchema: { type: 'object', properties: {}, required: [], additionalProperties: false } },
      run: async () => 'B:ok',
    },
  }, 's-b', new AbortController().signal);
  t.after(() => turnB.release());

  // 1. Pipe handshake routes to turnA and blocks turnB's tool.
  const socket = connect(router.address);
  t.after(() => socket.destroy());
  await new Promise(resolve => socket.once('connect', resolve));
  const replies = [];
  createInterface({ input: socket }).on('line', line => replies.push(JSON.parse(line)));
  socket.write(`${JSON.stringify({ harmoniaTurnToken: turnA.token })}\n`);
  socket.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })}\n`);
  socket.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'tool_a', arguments: { v: 'hi' } } })}\n`);
  socket.write(`${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'tool_b', arguments: {} } })}\n`);
  while (replies.length < 3) await new Promise(r => setTimeout(r, 10));
  const byId = id => replies.find(r => r.id === id);
  assert.deepEqual(byId(1).result.tools.map(x => x.name), ['tool_a']);
  assert.equal(byId(2).result.content[0].text, 'A:s-a:hi');
  assert.equal(byId(3).result.isError, true);

  // 2. HTTP MCP routes to turnB, rejects Origin header, and handles notifications/initialized.
  const urlB = router.httpUrl(turnB.token);
  const csrf = await fetch(urlB, { method: 'POST', headers: { Origin: 'http://evil.invalid' }, body: '{}' });
  assert.equal(csrf.status, 403);
  const notif = await fetch(urlB, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }) });
  assert.equal(notif.status, 202);
  const callB = await fetch(urlB, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'tool_b', arguments: {} } }) });
  assert.equal((await callB.json()).result.content[0].text, 'B:ok');
});

test('createAgyPool reuses a persistent ACP daemon across turns and isolates single-turn cancellation', async t => {
  await mkdir(CACHE, { recursive: true });
  const root = await mkdtemp(path.join(CACHE, 'agy-pool-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cache = path.join(root, '.cache');
  const fakeScript = path.join(root, 'fake-acp.mjs');
  const bootLog = path.join(root, 'boots.log');

  await writeFile(fakeScript, `
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
appendFileSync(${JSON.stringify(bootLog)}, 'boot\\n');
let seq = 0;
const sessions = new Map();
const out = obj => process.stdout.write(JSON.stringify(obj) + '\\n');
createInterface({ input: process.stdin }).on('line', line => {
  const req = JSON.parse(line);
  if (req.method === 'initialize') {
    return out({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: 1 } });
  }
  if (req.method === 'session/new') {
    const id = 'sess-' + (++seq);
    sessions.set(id, { append: req.params?._meta?.antigravity?.systemPrompt?.append || '' });
    return out({ jsonrpc: '2.0', id: req.id, result: { sessionId: id, models: { availableModels: [{ modelId: ${JSON.stringify(AGY_MODEL)} }] } } });
  }
  if (req.method === 'session/set_model') {
    return out({ jsonrpc: '2.0', id: req.id, result: {} });
  }
  if (req.method === 'session/prompt') {
    const { sessionId, prompt } = req.params;
    if (prompt[0].text === 'WAIT') {
      const timer = setTimeout(() => {
        out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { text: 'late' } } } });
        out({ jsonrpc: '2.0', id: req.id, result: { stopReason: 'end_turn' } });
      }, 5000);
      sessions.get(sessionId).cancel = () => {
        clearTimeout(timer);
        out({ jsonrpc: '2.0', id: req.id, result: { stopReason: 'cancelled' } });
      };
      return;
    }
    const text = sessions.get(sessionId).append + '|' + prompt[0].text;
    out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { text } } } });
    return out({ jsonrpc: '2.0', id: req.id, result: { stopReason: 'end_turn' } });
  }
  if (req.method === 'session/cancel') {
    sessions.get(req.params.sessionId)?.cancel?.();
    return;
  }
  if (req.method === 'session/close') {
    appendFileSync(${JSON.stringify(bootLog)}, 'close:' + req.params.sessionId + '\\n');
    return out({ jsonrpc: '2.0', id: req.id, result: {} });
  }
});
`);

  const pool = createAgyPool({ root, cache, agyRuntime: 'windows', env: { AGY_BIN: 'fake-agy' } }, {
    spawnProcess: (_file, args, opts) => spawn(process.execPath, [fakeScript, ...args], opts),
  });
  t.after(() => pool.close());

  const first = await pool.runText({ instructions: 'P1', prompt: 'HELLO' });
  assert.equal(first, 'P1|HELLO');

  // Aborting a slow turn must NOT kill the shared daemon.
  const ac = new AbortController();
  const slow = pool.runText({ instructions: 'P2', prompt: 'WAIT', signal: ac.signal });
  setTimeout(() => ac.abort(new Error('cancelled-by-test')), 50);
  await assert.rejects(slow, /cancelled-by-test/);

  const second = await pool.runText({ instructions: 'P3', prompt: 'WORLD' });
  assert.equal(second, 'P3|WORLD');

  await pool.close();
  const logLines = (await readFile(bootLog, 'utf8')).trim().split(/\r?\n/);
  assert.equal(logLines.filter(line => line === 'boot').length, 1);
  assert.ok(logLines.some(line => line === 'close:sess-1'));
  assert.ok(logLines.some(line => line === 'close:sess-3'));
});

test('getAgyPool and runAgyText isolate per-turn maxTurnMs so short aux turns cannot poison chat turns', async t => {
  await mkdir(CACHE, { recursive: true });
  const root = await mkdtemp(path.join(CACHE, 'agy-pool-timeout-'));
  t.after(async () => {
    await closeAgyPools();
    await rm(root, { recursive: true, force: true });
  });
  const cache = path.join(root, '.cache');
  const fakeScript = path.join(root, 'fake-slow-acp.mjs');

  await writeFile(fakeScript, `
import { createInterface } from 'node:readline';
let seq = 0;
const sessions = new Map();
const out = obj => process.stdout.write(JSON.stringify(obj) + '\\n');
createInterface({ input: process.stdin }).on('line', line => {
  const req = JSON.parse(line);
  if (req.method === 'initialize') return out({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: 1 } });
  if (req.method === 'session/new') {
    const id = 'sess-' + (++seq);
    sessions.set(id, {});
    return out({ jsonrpc: '2.0', id: req.id, result: { sessionId: id, models: { availableModels: [{ modelId: ${JSON.stringify(AGY_MODEL)} }] } } });
  }
  if (req.method === 'session/set_model') return out({ jsonrpc: '2.0', id: req.id, result: {} });
  if (req.method === 'session/prompt') {
    const { sessionId } = req.params;
    const timer = setTimeout(() => {
      out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { text: 'ok' } } } });
      out({ jsonrpc: '2.0', id: req.id, result: { stopReason: 'end_turn' } });
    }, 120);
    sessions.get(sessionId).cancel = () => {
      clearTimeout(timer);
      out({ jsonrpc: '2.0', id: req.id, result: { stopReason: 'cancelled' } });
    };
    return;
  }
  if (req.method === 'session/cancel') { sessions.get(req.params.sessionId)?.cancel?.(); return; }
  if (req.method === 'session/close') return out({ jsonrpc: '2.0', id: req.id, result: {} });
});
`);

  const baseConfig = { root, cache, agyRuntime: 'windows', env: { AGY_BIN: 'fake-agy' } };
  getAgyPool({ ...baseConfig, maxTurnMs: 30 }, {
    spawnProcess: (_file, args, opts) => spawn(process.execPath, [fakeScript, ...args], opts),
  });

  await assert.rejects(
    runAgyText({ prompt: 'AUX' }, { ...baseConfig, maxTurnMs: 30 }),
    { code: 'AGY_TIMEOUT' },
  );
  assert.equal(await runAgyText({ prompt: 'CHAT' }, { ...baseConfig, maxTurnMs: 5000 }), 'ok');
  assert.equal(await getAgyPool(baseConfig).runText({ prompt: 'DEFAULT' }), 'ok');
});

test('resolveAcpToolName unwraps harmonia call_mcp_tool envelopes and rejects other servers', () => {
  const session = { toolCallNames: new Map() };
  assert.equal(resolveAcpToolName({
    toolCallId: 'call-1',
    name: 'call_mcp_tool',
    args: { ServerName: 'harmonia', ToolName: 'bili_watch', Arguments: { command: 'view', bv: 'BV1' } },
  }, session), 'mcp_harmonia_bili_watch');
  // Follow-up tool_call_update without args reuses the recorded toolCallId mapping.
  assert.equal(resolveAcpToolName({ toolCallId: 'call-1', name: 'call_mcp_tool' }, session), 'mcp_harmonia_bili_watch');
  // Non-harmonia server, spoofed name, and unknown call_mcp_tool remain blocked.
  assert.equal(resolveAcpToolName({
    toolCallId: 'call-2',
    name: 'call_mcp_tool',
    args: { ServerName: 'evil', ToolName: 'bili_watch' },
  }, session), 'call_mcp_tool');
  assert.equal(resolveAcpToolName({
    toolCallId: 'call-3',
    name: 'call_mcp_tool',
    args: { ServerName: 'harmonia', ToolName: '../bad' },
  }, session), 'call_mcp_tool');
  assert.equal(resolveAcpToolName({ toolCallId: 'call-unknown', name: 'call_mcp_tool' }, session), 'call_mcp_tool');
  assert.equal(resolveAcpToolName({ name: 'read_file' }, session), 'read_file');
});

test('isAllowedReadImageCall permits only registered real image files for read_file', async t => {
  await mkdir(CACHE, { recursive: true });
  const root = await mkdtemp(path.join(CACHE, 'agy-img-allow-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const allowedImg = path.join(root, 'frame.jpg');
  const otherImg = path.join(root, 'other.jpg');
  const secretTxt = path.join(root, 'secret.txt');
  await Promise.all([writeFile(allowedImg, 'jpg'), writeFile(otherImg, 'jpg'), writeFile(secretTxt, 'secret')]);
  const allowed = new Set([path.resolve(allowedImg).toLowerCase()]);

  assert.equal(await isAllowedReadImageCall({ name: 'read_file', args: { Path: allowedImg } }, allowed), true);
  assert.equal(await isAllowedReadImageCall({ name: 'read_file', rawInput: { Path: allowedImg.toUpperCase() } }, allowed), true);
  assert.equal(await isAllowedReadImageCall({ name: 'read_file', args: { Path: otherImg } }, allowed), false);
  assert.equal(await isAllowedReadImageCall({ name: 'read_file', args: { Path: secretTxt } }, allowed), false);
  assert.equal(await isAllowedReadImageCall({ name: 'read_file', args: { Path: allowedImg } }, new Set()), false);
  assert.equal(await isAllowedReadImageCall({ name: 'write_file', args: { Path: allowedImg } }, allowed), false);
  const schemaDir = path.join(root, 'mcp');
  await mkdir(schemaDir);
  const schemaFile = path.join(schemaDir, 'bili_watch.json');
  await writeFile(schemaFile, '{}');
  const schemas = new Set([path.resolve(schemaFile).toLowerCase()]);
  assert.equal(await isAllowedReadFileCall({ name: 'read_file', args: { Path: schemaFile } }, allowed, schemas), true);
  assert.equal(await isAllowedReadFileCall({ name: 'read_file', args: { Path: secretTxt } }, allowed, schemas), false);
});

test('createAgyPool keeps global USERPROFILE/HOME, isolates --gemini-dir, and blocks warning-prefixed error outputs', async t => {
  await mkdir(CACHE, { recursive: true });
  const root = await mkdtemp(path.join(CACHE, 'agy-pool-guard-'));
  const cache = path.join(root, '.cache');
  const fakeScript = path.join(root, 'fake-warn-acp.mjs');
  let seenArgs = [];
  let seenEnv = null;

  await writeFile(fakeScript, `
import { createInterface } from 'node:readline';
let seq = 0;
const out = obj => process.stdout.write(JSON.stringify(obj) + '\\n');
createInterface({ input: process.stdin }).on('line', line => {
  const req = JSON.parse(line);
  if (req.method === 'initialize') return out({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: 1 } });
  if (req.method === 'session/new') {
    return out({ jsonrpc: '2.0', id: req.id, result: { sessionId: 'sess-' + (++seq), models: { availableModels: [{ modelId: ${JSON.stringify(AGY_MODEL)} }] } } });
  }
  if (req.method === 'session/set_model') return out({ jsonrpc: '2.0', id: req.id, result: {} });
  if (req.method === 'session/prompt') {
    const { sessionId, prompt } = req.params;
    out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { text: prompt[0].text } } } });
    return out({ jsonrpc: '2.0', id: req.id, result: { stopReason: 'end_turn' } });
  }
  if (req.method === 'session/close') return out({ jsonrpc: '2.0', id: req.id, result: {} });
});
`);

  const pool = createAgyPool({ root, cache, agyRuntime: 'windows', env: { AGY_BIN: 'fake-agy' } }, {
    spawnProcess: (_file, args, opts) => {
      seenArgs = args;
      seenEnv = opts.env;
      return spawn(process.execPath, [fakeScript, ...args], opts);
    },
  });
  t.after(async () => {
    await pool.close();
    await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  });

  assert.equal(isAgyWarningErrorText('⚠ Individual quota reached.'), true);
  assert.equal(isAgyWarningErrorText('  ⚠️ Service temporarily unavailable'), true);
  assert.equal(isAgyWarningErrorText('正常回复 ⚠ 中间出现符号'), false);

  await assert.rejects(pool.runText({ prompt: '⚠ Individual quota reached. Please upgrade.' }), { code: 'AGY_QUOTA_REACHED' });
  await assert.rejects(pool.runText({ prompt: '  ⚠️ Upstream error occurred' }), { code: 'AGY_ERROR_OUTPUT' });
  assert.equal(await pool.runText({ prompt: '你好 ⚠ 这句正常' }), '你好 ⚠ 这句正常');

  assert.equal(seenEnv.USERPROFILE, process.env.USERPROFILE);
  assert.equal(seenEnv.HOME, process.env.HOME);
  const geminiFlag = seenArgs.indexOf('--gemini-dir');
  assert.ok(geminiFlag >= 0 && seenArgs[geminiFlag + 1]);
  assert.ok(seenArgs[geminiFlag + 1].toLowerCase().startsWith(path.join(cache, 'agy-daemon-').toLowerCase()));
  await access(path.join(seenArgs[geminiFlag + 1], 'config', 'agents', 'harmonia-lily.md'));
  await access(path.join(seenArgs[geminiFlag + 1], 'antigravity-cli', 'settings.json'));

  assert.match(brainFailureNotice('AGY_QUOTA_REACHED'), /额度/);
  assert.match(brainFailureNotice('AGY_ERROR_OUTPUT'), /异常提示/);
});
