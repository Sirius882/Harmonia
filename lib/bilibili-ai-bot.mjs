import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import path from 'node:path';
import { runAgyText } from '../brain/agy.mjs';
import { MAX_IMAGE_BYTES } from './images.mjs';
import { wakeQuiet } from './wake-policy.mjs';

const httpError = (status, message) => Object.assign(new Error(message), { status });
const imageExtensions = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };
const PROACTIVE_VIDEO_SOURCES = new Set(['proactive', 'pool', 'search', 'follow', 'special_follow']);
const RECENT_ACTIVITY_WINDOW_MS = 72 * 3600000;

export function biliActivityKey(row) {
  const bili = row?.bili;
  if (!bili || typeof bili !== 'object') return row?.id !== undefined ? `id:${row.id}` : '';
  if (bili.memory_type === 'video' && bili.bvid) return `video:${bili.bvid}`;
  if (bili.memory_type === 'bangumi' && (bili.ep_id || bili.season_id)) return `bangumi:${bili.season_id || ''}:${bili.ep_id || ''}`;
  if (bili.memory_type === 'dynamic' && bili.dynamic_id) return `dynamic:${bili.dynamic_id}`;
  if (bili.rpid) return `rpid:${bili.rpid}`;
  return row?.id !== undefined ? `id:${row.id}` : '';
}

function rowTimestamp(row) {
  const raw = row?.at ?? row?.source?.at;
  const parsed = typeof raw === 'number' ? raw : Date.parse(raw);
  if (Number.isFinite(parsed)) return parsed;
  const biliTime = String(row?.bili?.time || '').trim().replace(' ', 'T');
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?$/.test(biliTime)) {
    const fallback = Date.parse(`${biliTime}+08:00`);
    if (Number.isFinite(fallback)) return fallback;
  }
  return NaN;
}

function isProactiveBiliWatch(row) {
  const bili = row?.bili;
  if (!bili || typeof bili !== 'object') return false;
  if (['metadata', 'preview', 'seen_only'].includes(bili.analysis_basis) || bili.content_analyzed === false) return false;
  if (bili.memory_type === 'video') {
    if (!bili.analysis_basis) return false;
    return PROACTIVE_VIDEO_SOURCES.has(bili.source)
      || bili.scope === 'proactive'
      || ['proactive_watch', 'special_follow_watch'].includes(bili.thread_id);
  }
  if (bili.memory_type === 'bangumi') return true;
  if (bili.memory_type === 'dynamic') return String(bili.thread_id || '').startsWith('dynamic_watch:');
  return false;
}

function sanitizeBiliText(text) {
  return String(text || '')
    .replace(/\s*\|\s*觉得不错，已通过[^|]+/g, '')
    .replace(/\s*\|\s*兴趣信号:[^|]+/g, '')
    .replace(/\s*\|\s*可继续搜索:[^|]+/g, '')
    .trim()
    .slice(0, 450);
}

export function selectRecentBiliActivity(facts, at = Date.now(), { excludeKeys, limit = 2, windowMs = RECENT_ACTIVITY_WINDOW_MS } = {}) {
  const excluded = excludeKeys instanceof Set ? excludeKeys : new Set(excludeKeys || []);
  return (Array.isArray(facts) ? facts : [])
    .filter(row => {
      if (!isProactiveBiliWatch(row)) return false;
      const key = biliActivityKey(row);
      if (!key || excluded.has(key) || (row.id !== undefined && excluded.has(`id:${row.id}`))) return false;
      const time = rowTimestamp(row);
      return Number.isFinite(time) && time >= at - windowMs && time <= at + 60000;
    })
    .sort((a, b) => rowTimestamp(b) - rowTimestamp(a))
    .slice(0, limit)
    .map(row => ({
      key: biliActivityKey(row),
      id: row.id,
      kind: row.bili.memory_type,
      time: String(row.bili.time || ''),
      title: String(row.bili.video_title || row.bili.season_title || row.bili.title || ''),
      author: String(row.bili.owner_name || row.bili.up_name || ''),
      bvid: String(row.bili.bvid || ''),
      review: String(row.bili.review || row.bili.video_summary || row.bili.impression || '').trim(),
      text: sanitizeBiliText(row.text),
    }));
}

function sanitizeBiliToolSchema(parameters) {
  if (!parameters || typeof parameters !== 'object' || Array.isArray(parameters)) {
    return { type: 'object', properties: {}, required: [], additionalProperties: true };
  }
  const properties = parameters.properties && typeof parameters.properties === 'object' && !Array.isArray(parameters.properties)
    ? parameters.properties : {};
  const required = Array.isArray(parameters.required) ? parameters.required.filter(item => typeof item === 'string') : [];
  return {
    type: 'object',
    properties,
    required,
    additionalProperties: parameters.additionalProperties !== false,
  };
}

function validateLoopbackCallbackUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw httpError(400, 'Invalid callbackUrl'); }
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.username || url.password || url.pathname !== '/tool') {
    throw httpError(400, 'Invalid callbackUrl');
  }
  return url.href;
}

async function extractContentBlocks(content, config, { includeImageTag = false } = {}) {
  const images = [];
  const parts = [];
  let imageBytes = 0;
  let imageDir;
  try {
    for (const block of content) {
      if (block?.type === 'text' && typeof block.text === 'string') {
        parts.push(block.text);
      } else if (block?.type === 'image') {
        const ext = imageExtensions[block.mediaType];
        if (!ext || typeof block.data !== 'string' || !block.data) throw httpError(400, 'Invalid BiliBot image');
        const buffer = Buffer.from(block.data, 'base64');
        imageBytes += buffer.length;
        if (!buffer.length || imageBytes > MAX_IMAGE_BYTES) throw httpError(400, 'Invalid BiliBot image size');
        if (!imageDir) {
          await mkdir(config.cache, { recursive: true });
          imageDir = await mkdtemp(path.join(config.cache, 'bilibot-img-'));
        }
        const file = path.join(imageDir, `img-${images.length}.${ext}`);
        await writeFile(file, buffer);
        images.push(file);
        if (includeImageTag) parts.push(`[随附图片 ${images.length}]`);
      }
    }
    return { text: parts.join('\n'), images, cleanup: () => imageDir ? rm(imageDir, { recursive: true, force: true }).catch(() => {}) : Promise.resolve() };
  } catch (error) {
    if (imageDir) await rm(imageDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

export function createBilibotInfer(config, runAgy = runAgyText, { getTools } = {}) {
  let running = 0;
  return async (payload, signal) => {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw httpError(400, 'Invalid BiliBot input');
    if (payload.operation === 'search') {
      const query = typeof payload.query === 'string' && payload.query.trim();
      if (!query || query.length > 300) throw httpError(400, 'Invalid search query');
      const web = getTools?.()?.web;
      if (web?.search) {
        const result = await web.search({ query, maxResults: 5 }, signal);
        const sources = Array.isArray(result?.sources) ? result.sources : [];
        return { text: [result?.content?.slice(0, 3000), ...sources.slice(0, 5).map(source =>
          `${source.title || source.url}\n${source.url}\n${source.snippet?.slice(0, 350) || ''}`)].filter(Boolean).join('\n\n') };
      }
      throw httpError(503, 'Search unavailable');
    }
    if (payload.operation === 'inspect') {
      if (!/^BV[0-9a-zA-Z]{10}$/.test(payload.bvid || '')) throw httpError(400, 'Invalid BV ID');
      const inspectBili = getTools?.()?.inspectBili;
      if (inspectBili) {
        const timeout = AbortSignal.timeout(600000);
        const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
        const result = await inspectBili(payload.bvid, combined);
        return { text: result?.text || '', source: result?.source || '' };
      }
      throw httpError(503, 'BiliBot inspect unavailable');
    }
    if (payload.operation === 'agent_run') {
      const { system = '', content, tools = [], callbackUrl, callbackToken, maxSteps = 8 } = payload;
      if (typeof system !== 'string' || !Array.isArray(content) || !content.length || !Array.isArray(tools) || tools.length > 45 || typeof callbackToken !== 'string' || !callbackToken) {
        throw httpError(400, 'Invalid BiliBot agent input');
      }
      const targetUrl = validateLoopbackCallbackUrl(callbackUrl);
      if (running >= 3) throw httpError(429, 'BiliBot inference busy');
      running++;
      let extracted;
      try {
        extracted = await extractContentBlocks(content, config, { includeImageTag: true });
        let callsMade = 0;
        const stepLimit = Math.max(1, Math.min(12, Number(maxSteps) || 8));
        const mcpTools = {};
        for (const tool of tools) {
          if (!tool || typeof tool.name !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(tool.name)) throw httpError(400, 'Invalid BiliBot tool spec');
          mcpTools[tool.name] = {
            spec: {
              name: tool.name,
              description: String(tool.description || ''),
              inputSchema: sanitizeBiliToolSchema(tool.parameters),
            },
            run: async (args, turn) => {
              if (++callsMade > stepLimit) return [{ type: 'text', text: '已达到本轮工具调用步数上限，请直接总结或回复。' }];
              const res = await fetch(targetUrl, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${callbackToken}` },
                body: JSON.stringify({ name: tool.name, arguments: args }),
                signal: turn?.signal,
              });
              if (!res.ok) throw Error('BiliBot tool callback failed');
              const body = await res.json();
              return [{ type: 'text', text: String(body?.text || '') }];
            },
          };
        }
        const timeout = AbortSignal.timeout(180000);
        const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
        const instructions = system.trim() || '按要求准确完成下方 B 站站内任务。只使用本轮授权提供的 MCP 工具。';
        const text = await runAgy({ instructions, prompt: extracted.text, images: extracted.images, tools: mcpTools, signal: combined }, config);
        return { text };
      } catch (error) {
        if (error?.status) throw error;
        throw httpError(503, error?.message || 'BiliBot inference failed');
      } finally {
        running--;
        await extracted?.cleanup();
      }
    }
    const { messages, system, tools = [] } = payload;
    if (typeof system !== 'string' || !Array.isArray(messages) || !messages.length || messages.length > 100 || !Array.isArray(tools) || tools.length > 45) {
      throw httpError(400, 'Invalid BiliBot input');
    }
    if (tools.length) throw httpError(400, 'BiliBot agy mode requires native MCP operation=agent_run');
    if (running >= 3) throw httpError(429, 'BiliBot inference busy');
    running++;
    const cleanups = [];
    try {
      const images = [];
      const turns = [];
      const singleUser = messages.length === 1 && messages[0]?.role === 'user';
      for (const message of messages) {
        if (!message || !['user', 'assistant'].includes(message.role) || !Array.isArray(message.content)) {
          throw httpError(400, 'Unsupported BiliBot message');
        }
        const extracted = await extractContentBlocks(message.content, config, { includeImageTag: !singleUser });
        cleanups.push(extracted.cleanup);
        images.push(...extracted.images);
        if (singleUser) turns.push(extracted.text);
        else turns.push(`${message.role === 'assistant' ? '[你的上一轮回复]' : '[输入]'}\n${extracted.text}`);
      }
      const instructions = system.trim() || '按要求准确完成下方任务。';
      const timeout = AbortSignal.timeout(120000);
      const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
      const text = await runAgy({ instructions, prompt: turns.join('\n\n'), images, signal: combined }, config);
      return { text, calls: [] };
    } catch (error) {
      if (error?.status) throw error;
      throw httpError(503, error?.message || 'BiliBot inference failed');
    } finally {
      running--;
      await Promise.all(cleanups.map(fn => fn()));
    }
  };
}

export function createBilibot(config, livingMemory, runAgy = runAgyText, { getTools } = {}) {
  const python = path.join(config.root, 'vendor/bilibili-ai-bot-python/Scripts/python.exe');
  const vendor = path.join(config.root, 'vendor/bilibili-ai-bot-native');
  if (!existsSync(python) || !existsSync(path.join(vendor, 'metadata.yaml'))) return undefined;
  const infer = createBilibotInfer(config, runAgy, { getTools });
  let child, id = 0, closed = false;
  const pending = new Map();
  function start() {
    const env = {
      ...process.env,
      HARMONIA_BILIBOT_DATA: path.join(config.root, 'runtime/bilibili-ai-bot'),
      HARMONIA_BILIBOT_BRIDGE: `http://127.0.0.1:${config.port}`,
      HARMONIA_BILIBOT_TOKEN: config.token,
      HARMONIA_BILIBOT_LLM: `http://127.0.0.1:${config.port}/harmonia/bilibot-infer`,
    };
    const worker = spawn(python, ['-B', path.join(config.root, 'scripts/bilibili-ai-bot-host.py')], {
      cwd: config.root, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
      env,
    });
    child = worker;
    const lines = createInterface({ input: worker.stdout });
    lines.on('line', line => {
      try {
        const { id, status, body } = JSON.parse(line);
        pending.get(id)?.finish(null, { status, body });
      } catch { /* Ignore upstream stdout that is not an RPC record. */ }
    });
    const fail = () => {
      if (child !== worker) return;
      child = undefined;
      for (const request of pending.values()) request.finish(Error('BiliBot worker unavailable'));
    };
    worker.once('error', fail);
    worker.once('exit', fail);
    worker.stdin.on('error', () => worker.kill());
    return worker;
  }
  function call(route, method = 'GET', { query, body } = {}) {
    if (closed || pending.size >= 20) return Promise.reject(Error('BiliBot worker unavailable'));
    const worker = child ?? start();
    const request = ++id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.get(request)?.finish(Error('BiliBot worker timed out'));
      }, 70000);
      pending.set(request, { finish(error, result) {
        clearTimeout(timer);
        pending.delete(request);
        if (error) reject(error); else resolve(result);
      } });
      worker.stdin.write(JSON.stringify({ route, method, query, body, id: request }) + '\n');
    });
  }
  const memory = livingMemory && (async request => {
    if (request.op === 'list') return { facts: (await livingMemory.list()).facts.filter(row => row.bili) };
    if (request.op === 'recall' && typeof request.query === 'string' && request.query.length <= 6000) {
      const recalled = await livingMemory.recall(request.query);
      return { facts: recalled.facts, todos: recalled.todos };
    }
    const capturedAt = String(request.record?.time ?? '').trim().replace(' ', 'T');
    const original = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?$/.test(capturedAt) ? Date.parse(capturedAt + '+08:00') : NaN;
    const at = new Date().toISOString();
    const source = { ...(Number.isFinite(original) ? { at: new Date(original).toISOString() } : {}), channel: 'bilibili', messageId: String(request.record?.rpid || request.id || '') };
    const candidateId = request.previous?.id ?? request.id;
    const existing = candidateId && (await livingMemory.list()).facts.find(row => row.id === candidateId && row.bili);
    if (request.op === 'delete' && existing && existing.text === request.text) {
      if (await livingMemory.apply({ edits: [{ id: existing.id, expected: existing.text, text: '' }], at, source })) return {};
    }
    if (request.op === 'save' && typeof request.record?.text === 'string' && request.record.text.trim() && source.messageId) {
      const { text, ...record } = request.record;
      const tid = String(record.thread_id || '');
      if (record.memory_type === 'video' || record.memory_type === 'bangumi' || tid.startsWith('dynamic_watch:')) {
        return {};
      }
      const bili = { ...record, text };
      if (request.previous) {
        if (existing?.bili?.rpid === record.rpid && await livingMemory.apply({ at, source,
          edits: [{ id: existing.id, expected: request.previous.text, text, bili }] })) return {};
      } else {
        if (await livingMemory.apply({ at, source, facts: [{ at: source.at ?? at, source, text, bili }] })) return {};
      }
    }
    throw Error('BiliBot memory write rejected');
  });
  async function watchHistory({ query = '', limit = 15 } = {}) {
    const res = await call('harmonia/watch-history', 'GET', {
      query: { ...(query ? { q: String(query) } : {}), limit: String(Math.max(1, Math.min(Number(limit) || 15, 50))) },
    });
    const items = res?.body?.data?.items;
    return Array.isArray(items) ? items : [];
  }
  async function recentActivity(at = Date.now(), options = {}) {
    const res = await call('harmonia/watch-history', 'GET', { query: { for_wake: '1', limit: '40' } }).catch(() => null);
    const items = Array.isArray(res?.body?.data?.items) ? res.body.data.items : [];
    return selectRecentBiliActivity(items, at, options);
  }
  let ticking = false;
  return { vendor, call, memory, infer, recentActivity, watchHistory, async tick(settings) {
    if (ticking || closed) return;
    ticking = true;
    try {
      await call('harmonia/tick', 'POST', { body: { enabled: settings.enabled && !wakeQuiet(settings, Date.now()), browse: settings.allowBrowse,
        quietStart: settings.quietStartHour, quietEnd: settings.quietEndHour } });
    } finally { ticking = false; }
  }, close() { closed = true; child?.stdin.end(); } };
}

const assetTypes = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.woff2': 'font/woff2' };
export async function bilibotAsset(root, vendor, pathname) {
  const relative = pathname.slice('/plugins/bilibot/'.length) || 'index.html';
  if (relative === 'harmonia-bridge.js') return { type: assetTypes['.js'], bytes: await readFile(path.join(root, 'admin/bilibot-bridge.js')) };
  if (relative !== 'index.html' && !/^(?:(?:assets\/)[\w/-]+|app|icons|styles|creator)\.[a-z0-9]+$/.test(relative)) return null;
  const type = assetTypes[path.extname(relative)];
  if (!type) return null;
  const bytes = await readFile(path.join(vendor, 'pages/bilibot', relative));
  if (relative !== 'index.html') return { type, bytes };
  return { type, bytes: bytes.toString('utf8').replace('<script type="module" src="./app.js">', '<script src="./harmonia-bridge.js"></script>\n  <script type="module" src="./app.js">') };
}
