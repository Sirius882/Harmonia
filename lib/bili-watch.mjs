import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import sharp from 'sharp';
import { attachBiliImages } from './bili-images.mjs';
import { decodeHtmlEntities } from './web-tools.mjs';

const execute = promisify(execFile);
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const MIXIN_KEY_ENC_TAB = [46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52];
const MAX_MEDIA_BYTES = 100 * 1024 * 1024;
const MAX_JSON_BYTES = 4 * 1024 * 1024;
const MAX_FULL_CHARS = 24000;
const DEFAULT_TEXT_CAP = 2000;
const DEFAULT_HEAD_CHARS = 800;

export const BILI_WATCH_COMMANDS = [
  'bangumi-search', 'bangumi-detail', 'bangumi-timeline', 'bangumi-rank',
  'search', 'hot', 'peek', 'view', 'sub', 'comments', 'danmaku',
  'asr', 'frames', 'sheet', 'substrip', 'ocr', 'text',
];

export const BILI_WATCH_PARAMETERS = {
  command: { type: 'string', enum: [...BILI_WATCH_COMMANDS, 'watch-history'] },
  keyword: { type: 'string' },
  days: { type: 'number' },
  bv: { type: 'string' },
  at: { type: 'string' },
  p: { type: 'number' },
  step: { type: 'number' },
  ocr: { type: 'boolean' },
  fast: { type: 'boolean' },
  scene: { type: 'boolean' },
  full: { type: 'boolean' },
  head: { type: 'number' },
};

export function parseBvid(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (/^BV[0-9A-Za-z]{10}$/.test(trimmed)) return trimmed;
  const match = /(?:\/video\/|[?&]bvid=)(BV[0-9A-Za-z]{10})(?:[/?#&]|$)/i.exec(trimmed);
  if (!match) return null;
  const bvid = match[1];
  return /^BV[0-9A-Za-z]{10}$/.test(bvid) ? bvid : null;
}

export function parseBangumiId(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (/^(ss|ep)[1-9]\d{0,9}$/i.test(trimmed)) return trimmed.toLowerCase();
  const match = /\/play\/((?:ss|ep)[1-9]\d{0,9})(?:[/?#]|$)/i.exec(trimmed);
  return match ? match[1].toLowerCase() : null;
}

function parseClock(token) {
  const parts = token.trim().split(':').map(Number);
  if (!parts.length || parts.length > 3 || parts.some(x => !Number.isFinite(x) || x < 0)) return NaN;
  return parts.reduce((acc, value) => acc * 60 + value, 0);
}

export function parseAtRange(at, duration = 0, step) {
  if (at === undefined || at === null || String(at).trim() === '') return null;
  const raw = String(at).trim();
  const range = /^([0-9:.]+)\s*[-–~至]\s*([0-9:.]+)$/.exec(raw);
  const maxDur = duration > 0 ? Math.max(0, duration - 0.5) : Infinity;
  if (range) {
    const start = parseClock(range[1]);
    const end = parseClock(range[2]);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) throw new Error('Invalid time range in at');
    const clampedEnd = Math.min(end, maxDur);
    const span = Math.max(0, clampedEnd - start);
    const interval = Number.isFinite(step) && step > 0 ? Math.max(0.5, step) : Math.max(1, span / 8 || 2);
    const times = [];
    for (let t = start; t <= clampedEnd + 0.001 && times.length < 36; t += interval) {
      times.push(Number(t.toFixed(2)));
    }
    return times.length ? times : [Number(start.toFixed(2))];
  }
  const single = parseClock(raw);
  if (!Number.isFinite(single)) throw new Error('Invalid timestamp in at');
  return [Number(Math.min(single, maxDur).toFixed(2))];
}

function formatSec(seconds) {
  const s = Math.max(0, Math.floor(Number(seconds) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}` : `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
}

function stripHtmlTags(text) {
  return decodeHtmlEntities(String(text ?? '').replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
}

function formatCount(n) {
  const v = Number(n) || 0;
  return v >= 10000 ? `${(v / 10000).toFixed(1)}万` : String(v);
}

async function readCookieHeader(config) {
  const file = path.join(config.root, 'runtime/bili-watch/credential.json');
  try {
    const data = JSON.parse(await readFile(file, 'utf8'));
    if (typeof data?.cookie === 'string' && data.cookie.trim()) return data.cookie.trim();
    const pairs = [];
    for (const [k, v] of [['SESSDATA', data?.SESSDATA || data?.sessdata], ['bili_jct', data?.bili_jct], ['buvid3', data?.buvid3], ['DedeUserID', data?.DedeUserID || data?.dedeuserid]]) {
      if (typeof v === 'string' && v.trim()) pairs.push(`${k}=${v.trim()}`);
    }
    return pairs.join('; ');
  } catch {
    return '';
  }
}

function safeCachePath(cacheRoot, ...segments) {
  const target = path.resolve(cacheRoot, ...segments);
  const relative = path.relative(path.resolve(cacheRoot), target);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error('Cache path escaped bili-watch cache directory');
  }
  return target;
}

function trimText(text, { full = false, head, savedFile } = {}) {
  const limit = Number.isInteger(head) && head > 0 ? Math.min(head, MAX_FULL_CHARS) : (full ? MAX_FULL_CHARS : DEFAULT_TEXT_CAP);
  const chars = Array.from(String(text ?? ''));
  if (chars.length <= limit) return String(text ?? '');
  const shown = Number.isInteger(head) && head > 0 ? limit : (full ? MAX_FULL_CHARS : DEFAULT_HEAD_CHARS);
  return `${chars.slice(0, shown).join('')}\n\n…（全文 ${chars.length} 字，当前返回前 ${shown} 字${savedFile ? `；全文已缓存在 ${savedFile}` : ''}。如需完整内容请传 full:true。）`;
}

function combineSignal(signal, timeoutMs) {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function makeAsrBusyError(reason, hardwareIdle) {
  return Object.assign(new Error(reason || '本机硬件资源繁忙'), {
    code: 'ASR_HARDWARE_BUSY',
    ...(hardwareIdle ? { hardwareIdle } : {}),
  });
}

export function createBiliWatch(config, { fetchImpl = fetch, execImpl = execute, cacheRoot: customCacheRoot, checkIdle } = {}) {
  const cacheRoot = customCacheRoot ? path.resolve(customCacheRoot) : path.resolve(config.root, '../.cache/bili-watch');
  const venvPython = path.join(config.root, 'vendor/bilibili-ai-bot-python/Scripts/python.exe');
  const ytDlpPython = existsSync(venvPython) ? venvPython : 'python';
  let wbiCache = null;
  let asrInFlight = false;

  async function ensureCache() {
    await mkdir(cacheRoot, { recursive: true });
    return realpath(cacheRoot);
  }

  async function biliHeaders(extra = {}) {
    const cookie = await readCookieHeader(config);
    return {
      'User-Agent': USER_AGENT,
      Referer: 'https://www.bilibili.com/',
      Accept: 'application/json, text/plain, */*',
      ...(cookie ? { Cookie: cookie } : {}),
      ...extra,
    };
  }

  async function fetchJson(url, signal, timeoutMs = 15000) {
    const res = await fetchImpl(url, { headers: await biliHeaders(), signal: combineSignal(signal, timeoutMs) });
    if (!res.ok) throw new Error(`Bilibili HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > MAX_JSON_BYTES) throw new Error('Bilibili response too large');
    return JSON.parse(buf.toString('utf8'));
  }

  async function getWbiMixin(signal) {
    if (wbiCache && Date.now() - wbiCache.at < 6 * 3600 * 1000) return wbiCache.key;
    const data = await fetchJson('https://api.bilibili.com/x/web-interface/nav', signal);
    const img = data?.data?.wbi_img;
    if (!img?.img_url || !img?.sub_url) throw new Error('Bilibili WBI keys unavailable');
    const ik = img.img_url.slice(img.img_url.lastIndexOf('/') + 1).split('.')[0];
    const sk = img.sub_url.slice(img.sub_url.lastIndexOf('/') + 1).split('.')[0];
    const raw = ik + sk;
    const key = MIXIN_KEY_ENC_TAB.map(i => raw[i] || '').join('').slice(0, 32);
    wbiCache = { at: Date.now(), key };
    return key;
  }

  async function wbiGet(endpoint, params, signal) {
    const requestOnce = async () => {
      const mixin = await getWbiMixin(signal);
      const signed = { ...params, wts: Math.floor(Date.now() / 1000) };
      const query = Object.keys(signed).sort()
        .map(k => `${encodeURIComponent(k)}=${encodeURIComponent(String(signed[k]).replace(/[!'()*]/g, ''))}`)
        .join('&');
      const wRid = createHash('md5').update(query + mixin).digest('hex');
      return fetchJson(`${endpoint}?${query}&w_rid=${wRid}`, signal);
    };
    let result = await requestOnce();
    if (result?.code === -352) {
      wbiCache = null;
      result = await requestOnce();
    }
    return result;
  }

  async function getView(bvid, signal) {
    const json = await fetchJson(`https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`, signal);
    if (json?.code !== 0 || !json.data) throw new Error(json?.message || `Bilibili view error (${json?.code})`);
    return json.data;
  }

  async function getPage(bvid, pageNum = 1, signal) {
    const view = await getView(bvid, signal);
    const pages = Array.isArray(view.pages) ? view.pages : [];
    const index = Number.isInteger(pageNum) && pageNum >= 1 && pageNum <= pages.length ? pageNum - 1 : 0;
    const page = pages[index] || { page: 1, cid: view.cid, duration: view.duration, part: view.title };
    return { view, page };
  }

  async function fetchSubtitleLines(bvid, cid, signal) {
    const json = await wbiGet('https://api.bilibili.com/x/player/wbi/v2', { bvid, cid }, signal);
    const subtitles = json?.data?.subtitle?.subtitles;
    if (!Array.isArray(subtitles) || !subtitles.length) return { lines: [], note: '未检测到可用字幕（若未配置只读登录态，AI 字幕可能不可见）。' };
    const preferred = subtitles.find(s => /^zh/i.test(s.lan || '')) || subtitles[0];
    let subUrl = String(preferred?.subtitle_url || '').trim();
    if (!subUrl) return { lines: [], note: '字幕地址为空。' };
    if (subUrl.startsWith('//')) subUrl = `https:${subUrl}`;
    const parsed = new URL(subUrl);
    if (parsed.protocol !== 'https:' || !/(^|\.)(hdslb\.com|bilibili\.com)$/i.test(parsed.hostname)) {
      throw new Error('Unexpected subtitle host');
    }
    const body = await fetchJson(parsed.href, signal);
    const entries = Array.isArray(body?.body) ? body.body : [];
    const lines = entries.map(item => `[${formatSec(item.from)}] ${String(item.content || '').trim()}`).filter(Boolean);
    return { lines, language: preferred.lan_doc || preferred.lan || '' };
  }

  async function findDownloadedMedia(dir, prefix) {
    const names = await readdir(dir);
    const match = names.find(name => name.startsWith(prefix) && !/\.(?:part|ytdl|temp|json|txt)$/i.test(name));
    return match ? safeCachePath(dir, match) : null;
  }

  async function downloadMedia(bvid, pageNum, kind, signal) {
    const root = await ensureCache();
    const dir = safeCachePath(root, bvid);
    await mkdir(dir, { recursive: true });
    const prefix = `${kind}-p${pageNum}.`;
    const cached = await findDownloadedMedia(dir, prefix);
    if (cached && (await stat(cached)).size > 0) return cached;
    const url = pageNum > 1
      ? `https://www.bilibili.com/video/${bvid}?p=${pageNum}`
      : `https://www.bilibili.com/video/${bvid}`;
    const format = kind === 'audio'
      ? 'ba[ext=m4a]/ba/worstaudio/worst'
      : 'bv*[height<=480][ext=mp4]+ba[ext=m4a]/bv*[width<=480][ext=mp4]+ba[ext=m4a]/bv*[height<=720][ext=mp4]+ba[ext=m4a]/bv*[width<=720][ext=mp4]+ba[ext=m4a]/bv*+ba/b';
    const template = safeCachePath(dir, `${kind}-p${pageNum}.%(ext)s`);
    const cookie = await readCookieHeader(config);
    const args = [
      '-m', 'yt_dlp',
      '--no-playlist',
      '--no-warnings',
      '--max-filesize', '100M',
      '--format', format,
      ...(kind === 'video' ? ['--merge-output-format', 'mp4'] : []),
      '--output', template,
      '--add-headers', `Referer:https://www.bilibili.com/`,
      '--user-agent', USER_AGENT,
      ...(cookie ? ['--add-headers', `Cookie:${cookie}`] : []),
      url,
    ];
    await execImpl(ytDlpPython, args, {
      signal: combineSignal(signal, 180000),
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
    });
    const target = await findDownloadedMedia(dir, prefix);
    if (!target) throw new Error(`yt-dlp did not produce ${kind}-p${pageNum} (video may exceed 100 MiB or require login)`);
    const info = await stat(target);
    if (info.size <= 0 || info.size > MAX_MEDIA_BYTES) {
      await rm(target, { force: true }).catch(() => {});
      throw new Error('Downloaded media outside size limit');
    }
    return target;
  }

  async function checkHardwareIdle(signal) {
    if (typeof checkIdle === 'function') return checkIdle(signal);
    const script = path.join(config.root, 'scripts/hardware_idle.py');
    const idleConfig = path.join(config.root, 'config/asr-idle.json');
    if (!existsSync(script)) {
      return { idle: false, summary: '无法确认硬件空闲状态：缺少 scripts/hardware_idle.py' };
    }
    const args = ['-B', script, '--json', ...(existsSync(idleConfig) ? ['--config', idleConfig] : [])];
    try {
      const { stdout } = await execImpl('python', args, {
        signal: combineSignal(signal, 30000),
        windowsHide: true,
        maxBuffer: 1024 * 1024,
        env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
      });
      const parsed = JSON.parse(String(stdout || '').trim());
      if (typeof parsed?.idle !== 'boolean') {
        return { idle: false, summary: '无法确认硬件空闲状态：检测结果格式无效' };
      }
      return parsed;
    } catch (error) {
      if (signal?.aborted) throw error;
      return { idle: false, summary: `无法确认硬件空闲状态：${error?.message || error}` };
    }
  }

  async function runAsr(bvid, pageNum, cid, signal) {
    const root = await ensureCache();
    const dir = safeCachePath(root, bvid);
    await mkdir(dir, { recursive: true });
    const adapter = path.join(config.root, 'scripts/bili-local-asr.py');
    const asrMain = 'C:\\1Programmes\\ASR\\main.py';
    if (!existsSync(adapter) || !existsSync(asrMain)) {
      throw new Error('本机 ASR 环境（scripts/bili-local-asr.py 或 C:\\1Programmes\\ASR\\main.py）不可用。');
    }
    const [adapterBytes, mainBytes] = await Promise.all([readFile(adapter), readFile(asrMain)]);
    const key = createHash('sha256').update(adapterBytes).update(mainBytes).update(`${bvid}:${cid}`).digest('hex').slice(0, 16);
    const cacheFile = safeCachePath(dir, `asr-p${pageNum}-${key}.json`);
    if (existsSync(cacheFile)) {
      try { return JSON.parse(await readFile(cacheFile, 'utf8')); } catch { /* Recompute corrupted cache. */ }
    }
    if (asrInFlight) {
      throw makeAsrBusyError('另一个本机 ASR 转写任务正在运行，请等待其结束后再试。');
    }
    asrInFlight = true;
    try {
      const idleStatus = await checkHardwareIdle(signal);
      if (!idleStatus?.idle) {
        throw makeAsrBusyError(idleStatus?.summary || '本机硬件资源繁忙，已暂缓转写。', idleStatus);
      }
      const audio = await downloadMedia(bvid, pageNum, 'audio', signal);
      const idleConfig = path.join(config.root, 'config/asr-idle.json');
      const args = [
        '-B', adapter, audio, '--json',
        ...(existsSync(idleConfig) ? ['--idle-config', idleConfig] : []),
        '--idle-samples', '1',
      ];
      let stdout;
      try {
        ({ stdout } = await execImpl('python', args, {
          signal: combineSignal(signal, 600000),
          windowsHide: true,
          maxBuffer: 8 * 1024 * 1024,
          env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
        }));
      } catch (error) {
        const stderr = String(error?.stderr || '');
        if (error?.code === 2 || /\[asr-busy\]/.test(stderr)) {
          const line = stderr.split(/\r?\n/).find(item => item.includes('[asr-busy]')) || '';
          throw makeAsrBusyError(line.replace(/^.*\[asr-busy\]\s*/, '').trim() || '本机硬件资源繁忙，已暂缓转写。');
        }
        throw error;
      }
      const parsed = JSON.parse(stdout.trim());
      await writeFile(cacheFile, JSON.stringify(parsed, null, 2), 'utf8');
      return parsed;
    } finally {
      asrInFlight = false;
    }
  }

  async function extractFramesToDir(videoFile, dir, times, signal) {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
    await mkdir(dir, { recursive: true });
    const files = [];
    const validTimes = [];
    for (let i = 0; i < times.length; i++) {
      const t = times[i];
      const name = `frame-${String(i + 1).padStart(2, '0')}.jpg`;
      const out = path.join(dir, name);
      try {
        await execImpl('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-ss', String(t), '-i', videoFile, '-frames:v', '1', '-q:v', '3', out], {
          signal: combineSignal(signal, 30000),
          windowsHide: true,
        });
        if (existsSync(out) && (await stat(out)).size > 0) {
          files.push(name);
          validTimes.push(t);
        }
      } catch { /* Keep successfully extracted frames. */ }
    }
    if (!files.length) throw new Error('未能抽出任何视频帧。');
    await writeFile(path.join(dir, 'manifest.json'), JSON.stringify({ ok: true, files, times: validTimes }), 'utf8');
    return { dir, files, times: validTimes };
  }

  async function composeSheet(framePaths, outFile, { columns = 3, width = 480, height = 270, cropBottom = false } = {}) {
    const tiles = [];
    for (const file of framePaths) {
      let pipeline = sharp(file).rotate();
      if (cropBottom) {
        const meta = await pipeline.metadata();
        const top = Math.floor((meta.height || 360) * 0.65);
        const h = Math.max(1, (meta.height || 360) - top);
        pipeline = pipeline.extract({ left: 0, top, width: meta.width || 640, height: h });
      }
      tiles.push(await pipeline.resize(width, height, { fit: 'cover' }).jpeg({ quality: 82 }).toBuffer());
    }
    const rows = Math.ceil(tiles.length / columns);
    const canvas = sharp({
      create: { width: columns * width, height: rows * height, channels: 3, background: '#111111' },
    });
    const composites = tiles.map((input, idx) => ({
      input,
      left: (idx % columns) * width,
      top: Math.floor(idx / columns) * height,
    }));
    await canvas.composite(composites).jpeg({ quality: 84 }).toFile(outFile);
    return outFile;
  }

  async function runBangumi(command, args, signal) {
    const script = path.join(config.root, 'scripts/bilibili-ai-bot-read.py');
    let raw = '';
    if (command === 'bangumi-search') raw = String(args.keyword || '').trim();
    else if (command === 'bangumi-detail') {
      const id = parseBangumiId(args.bv || '');
      if (!id) return { ok: false, text: '请在 bv 参数填入 ss123、ep123 或 B 站番剧链接。' };
      raw = id;
    }
    const { stdout } = await execImpl(ytDlpPython, ['-B', script, command, raw], {
      signal: combineSignal(signal, 20000),
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
    });
    return JSON.parse(stdout.trim());
  }

  async function readBili(args, signal) {
    const command = String(args?.command || '').trim();
    if (!BILI_WATCH_COMMANDS.includes(command)) {
      return { ok: false, text: `不支持的只读命令：${command}` };
    }
    try {
      if (command.startsWith('bangumi-')) {
        return await runBangumi(command, args, signal);
      }
      if (command === 'hot') {
        const json = await fetchJson('https://api.bilibili.com/x/web-interface/popular?ps=15&pn=1', signal);
        if (json?.code !== 0) throw new Error(json?.message || '热门接口不可用');
        const list = json.data?.list || [];
        const text = list.map((item, i) =>
          `${i + 1}. [${item.bvid}] ${item.title} · UP:${item.owner?.name || ''} · 播放${formatCount(item.stat?.view)} · 时长${formatSec(item.duration)}`
        ).join('\n');
        return { ok: true, text: text || '暂无热门结果。' };
      }
      if (command === 'search') {
        const keyword = String(args.keyword || '').trim();
        if (!keyword) return { ok: false, text: 'search 需要传 keyword 参数。' };
        const json = await wbiGet('https://api.bilibili.com/x/web-interface/wbi/search/type', {
          search_type: 'video',
          keyword,
          page: 1,
          order: args.days ? 'pubdate' : 'totalrank',
        }, signal);
        if (json?.code !== 0) throw new Error(json?.message || `B站搜索失败 (${json?.code})`);
        const cutoff = Number.isFinite(args.days) && args.days > 0 ? Math.floor(Date.now() / 1000) - args.days * 86400 : 0;
        let items = (json.data?.result || []).filter(item => item?.bvid && (!cutoff || (item.pubdate || 0) >= cutoff));
        if (args.days) items.sort((a, b) => (Number(b.play) || 0) - (Number(a.play) || 0));
        items = items.slice(0, 12);
        const text = items.map((item, i) =>
          `${i + 1}. [${item.bvid}] ${stripHtmlTags(item.title)} · UP:${item.author || ''} · 播放${formatCount(item.play)} · 时长${item.duration || ''}`
        ).join('\n');
        return { ok: true, text: text || '未搜索到符合条件的视频。' };
      }

      const bvid = parseBvid(args.bv || '');
      if (!bvid) return { ok: false, text: '请在 bv 参数填入合法的 BV 号或视频链接。' };
      const pageNum = Number.isInteger(args.p) && args.p > 0 ? args.p : 1;
      const { view, page } = await getPage(bvid, pageNum, signal);
      const header = `标题：${view.title}\nBV：${bvid}（P${page.page}/${view.pages?.length || 1}）\nUP：${view.owner?.name || ''} (mid ${view.owner?.mid || ''})\n时长：${formatSec(page.duration)} · 播放：${formatCount(view.stat?.view)} · 点赞：${formatCount(view.stat?.like)} · 投币：${formatCount(view.stat?.coin)} · 评论：${formatCount(view.stat?.reply)}`;

      if (command === 'view') {
        const desc = String(view.desc || '').trim();
        const pages = (view.pages || []).slice(0, 20).map(p => `  P${p.page}: ${p.part} (${formatSec(p.duration)})`).join('\n');
        return { ok: true, text: [header, desc ? `简介：\n${desc}` : '', view.pages?.length > 1 ? `分P：\n${pages}` : ''].filter(Boolean).join('\n\n') };
      }
      if (command === 'comments') {
        const json = await fetchJson(`https://api.bilibili.com/x/v2/reply?type=1&oid=${encodeURIComponent(view.aid)}&sort=2&ps=20&pn=1`, signal);
        if (json?.code !== 0) throw new Error(json?.message || '评论接口不可用');
        const replies = (json.data?.replies || []).slice(0, 20);
        const body = replies.map((r, i) => `${i + 1}. ${r.member?.uname || '用户'}（赞${r.like || 0}）：${String(r.content?.message || '').replace(/\s+/g, ' ').trim()}`).join('\n');
        return { ok: true, text: trimText(`${header}\n\n热评（只读）：\n${body || '暂无热评。'}`, args) };
      }
      if (command === 'danmaku') {
        const res = await fetchImpl(`https://comment.bilibili.com/${page.cid}.xml`, { headers: await biliHeaders({ Accept: 'application/xml,text/xml' }), signal: combineSignal(signal, 15000) });
        if (!res.ok) throw new Error(`弹幕 HTTP ${res.status}`);
        const xml = await res.text();
        const entries = [...xml.matchAll(/<d p="([^"]+)">([\s\S]*?)<\/d>/g)].map(m => {
          const t = Number(m[1].split(',')[0]) || 0;
          return { t, text: decodeHtmlEntities(m[2]).trim() };
        }).filter(x => x.text).sort((a, b) => a.t - b.t).slice(0, 120);
        const body = entries.map(e => `[${formatSec(e.t)}] ${e.text}`).join('\n');
        return { ok: true, text: trimText(`${header}\n\n弹幕采样（共 ${entries.length} 条）：\n${body || '暂无弹幕。'}`, args) };
      }
      if (command === 'sub') {
        const sub = await fetchSubtitleLines(bvid, page.cid, signal);
        const body = sub.lines.length ? sub.lines.join('\n') : sub.note;
        return { ok: sub.lines.length > 0, text: trimText(`${header}\n${sub.language ? `字幕语言：${sub.language}\n` : ''}\n${body}`, args) };
      }
      if (command === 'asr') {
        const asr = await runAsr(bvid, page.page, page.cid, signal);
        const lines = Array.isArray(asr.segments) && asr.segments.length
          ? asr.segments.map(s => `[${formatSec(s.start)}] ${String(s.text || '').trim()}`).join('\n')
          : String(asr.text || '');
        const root = await ensureCache();
        const saved = safeCachePath(root, bvid, `asr-p${page.page}.txt`);
        await writeFile(saved, lines, 'utf8');
        return { ok: true, text: trimText(`${header}\n[本机 ASR 机器转写，未测 VAD，时间轴与文字仅供参考]\n\n${lines}`, { ...args, savedFile: saved }) };
      }
      if (command === 'text') {
        const sub = await fetchSubtitleLines(bvid, page.cid, signal);
        if (sub.lines.length) {
          return { ok: true, text: trimText(`${header}\n来源：字幕（${sub.language || '默认'}）\n\n${sub.lines.join('\n')}`, args) };
        }
        if (args.fast) {
          return { ok: false, text: `${header}\n${sub.note}（fast 模式跳过本机转写）` };
        }
        const asr = await runAsr(bvid, page.page, page.cid, signal);
        const lines = Array.isArray(asr.segments) && asr.segments.length
          ? asr.segments.map(s => `[${formatSec(s.start)}] ${String(s.text || '').trim()}`).join('\n')
          : String(asr.text || '');
        return { ok: true, text: trimText(`${header}\n来源：本机 ASR 机器转写（未测 VAD，文字与时间轴为估算）\n\n${lines}`, args) };
      }

      const root = await ensureCache();
      const videoFile = await downloadMedia(bvid, page.page, 'video', signal);
      const dur = Number(page.duration) || 60;
      if (command === 'peek') {
        const times = [0.08, 0.28, 0.5, 0.72, 0.9].map(r => Number(Math.max(0, Math.min(dur - 0.5, dur * r)).toFixed(2)));
        const outDir = safeCachePath(root, bvid, `peek-p${page.page}`);
        const { dir } = await extractFramesToDir(videoFile, outDir, times, signal);
        const raw = { ok: true, text: `${header}\n目录：${dir}\n概览帧时间：${times.map(formatSec).join('、')}` };
        return attachBiliImages(args, raw, raw.text, root, { admitPromptContent: blocks => blocks });
      }
      if (command === 'frames' || command === 'ocr') {
        const times = parseAtRange(args.at, dur, args.step) || [0.1, 0.3, 0.5, 0.7, 0.9].map(r => Number((dur * r).toFixed(2)));
        const outDir = safeCachePath(root, bvid, `${command}-p${page.page}`);
        const { dir, times: actual } = await extractFramesToDir(videoFile, outDir, times, signal);
        const note = command === 'ocr' ? '\n说明：当前未安装独立本机 OCR 引擎，已附上采样画面供直接读取文字。' : '';
        const raw = { ok: true, text: `${header}\n目录：${dir}\n抽帧时间：${actual.map(formatSec).join('、')}${note}` };
        return attachBiliImages(args, raw, raw.text, root, { admitPromptContent: blocks => blocks });
      }
      if (command === 'sheet' || command === 'substrip') {
        const count = command === 'sheet' ? 9 : 8;
        const times = Array.from({ length: count }, (_, i) => Number(Math.max(0, Math.min(dur - 0.5, dur * (i + 0.5) / count)).toFixed(2)));
        const outDir = safeCachePath(root, bvid, `${command}-p${page.page}-frames`);
        const { dir, files } = await extractFramesToDir(videoFile, outDir, times, signal);
        const output = safeCachePath(root, bvid, `${command}-p${page.page}.jpg`);
        await composeSheet(files.map(name => path.join(dir, name)), output, command === 'sheet'
          ? { columns: 3, width: 420, height: 236, cropBottom: false }
          : { columns: 1, width: 720, height: 180, cropBottom: true });
        const label = command === 'sheet' ? '拼图' : '字幕带';
        const raw = { ok: true, text: `${header}\n${label}：${output}\n格子时间顺序：${times.map(formatSec).join('、')}` };
        return attachBiliImages(args, raw, raw.text, root, { admitPromptContent: blocks => blocks });
      }
      return { ok: false, text: `未实现的命令：${command}` };
    } catch (error) {
      if (error?.code === 'ASR_HARDWARE_BUSY') {
        return {
          ok: false,
          asrBlocked: true,
          text: `当前电脑硬件资源繁忙，已暂缓本机 ASR 视频转写（未启动 Whisper，避免影响前台使用）。\n原因：${error.message}\n请勿立即重复调用 asr 或 text；可先查看视频信息、字幕、评论或抽帧画面，或等电脑空闲后再试。`,
        };
      }
      return { ok: false, text: `读取未成功：${error?.message || error}` };
    }
  }

  async function inspectBili(bvid, signal) {
    const res = await readBili({ command: 'text', bv: bvid, full: true }, signal);
    if (res.asrBlocked) return { text: res.text || '', source: 'asr_deferred', asrBlocked: true };
    const source = /来源：字幕/.test(res.text) ? 'subtitle' : /来源：本机 ASR/.test(res.text) ? 'asr' : 'view';
    return { text: res.text || '', source };
  }

  return { readBili, inspectBili, cacheRoot };
}
