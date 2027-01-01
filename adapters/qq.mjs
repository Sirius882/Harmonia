import http from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { allowed, identity, ownerAccess, hasWorkPrefix, modeFor, readJson, scopeFor, stripTrailingPeriod, formatLilyResponse } from '../lib/store.mjs';
import { mdToPlain } from '../vendor/qq-bridge/src/md-to-plain.js';
import { MAX_IMAGE_BYTES } from '../lib/images.mjs';
import { MAX_DOWNLOAD_BYTES, compressMedia, mediaKind, fitImageBatch, prepareVideoFrames } from '../lib/media.mjs';
import { downloadImage, downloadMedia } from '../lib/download-media.mjs';
import { recentMessage } from '../lib/history.mjs';
import { createQQHistory } from './qq-history.mjs';
import { isResetCommand } from '../lib/reset.mjs';
import { modelCommandArgument } from '../lib/model-command.mjs';
import { executeQQAction } from '../lib/qq-actions.mjs';
import { isQQStickerUrl, MAX_STICKER_BYTES } from '../lib/stickers.mjs';

const downloadOptions = config => (config?.env?.OUTBOUND_PROXY ? { allowProxyFakeIp: true } : undefined);

export async function prepareQQImages(message, config, download = downloadImage, call) {
  message.images = [];
  await mkdir(path.join(config.cache, 'media'), { recursive: true });
  let failures = 0;
  const fetchImage = (url, limit) => (download === downloadImage
    ? downloadImage(url, limit, undefined, undefined, downloadOptions(config))
    : download(url, limit));
  for (const [index, url] of message.imageUrls.entries()) {
    try {
      let result;
      if (url) result = await fetchImage(url, MAX_DOWNLOAD_BYTES).catch(() => null);
      const fileRef = message.imageFiles?.[index];
      // Only ask OneBot about a cache identifier, never a supplied local path or URL.
      if (!result && call && typeof fileRef === 'string' && /^[\w{}.-]{1,256}$/.test(fileRef)) {
        const info = oneBotData(await call('get_image', { file: fileRef }));
        const refreshed = imageUrl(info);
        if (refreshed && refreshed !== url) result = await fetchImage(refreshed, MAX_DOWNLOAD_BYTES);
      }
      if (!result) throw new Error('Image unavailable');
      const { buffer } = result;
      const extension = buffer[0] === 0x89 ? 'png' : buffer[0] === 0xff ? 'jpg' : buffer[0] === 0x47 ? 'gif' : 'webp';
      const file = path.join(config.cache, 'media', `${randomUUID()}.${extension}`);
      await writeFile(file, buffer);
      (message.cleanup ||= []).push(file);
      const compressed = await compressMedia(file, config);
      message.images.push(compressed.file);
    } catch {
      failures++;
    }
  }
  delete message.imageUrls;
  delete message.imageFiles;
  if (failures) {
    message.text += `\n[附件状态：${failures} 张图片未能加载，无法看到这些图片；只根据文字和已加载图片回应，不猜测缺失画面。]`;
    console.error(`[QQ] ${failures} image(s) unavailable; continuing with text (content and URLs omitted)`);
  }
}

const mediaUrl = data => [data?.url, data?.file].find(value => typeof value === 'string' && /^https?:\/\//i.test(value)) || '';
export async function prepareQQMedia(message, config, call) {
  await prepareQQImages(message, config, undefined, call);
  for (const item of message.otherMedia || []) {
    try {
      const { buffer } = await downloadMedia(item.url, MAX_DOWNLOAD_BYTES, 0, undefined, undefined, downloadOptions(config));
      const kind = mediaKind(buffer);
      if (!['audio', 'video'].includes(kind)) continue;
      const file = path.join(config.cache, 'media', randomUUID() + '.bin');
      await writeFile(file, buffer); (message.cleanup ||= []).push(file);
      if (kind === 'video') { await prepareVideoFrames(file, message, config); continue; }
      const result = await compressMedia(file, config, 8 * 1024 * 1024);
      message.cleanup.push(result.file);
      message.text += `\n[收到${kind === 'audio' ? '音频' : '视频'}附件，${result.compressed ? '已压缩' : '未超限无需压缩'}，${result.bytes}字节。当前没有直接传入音视频模型，不能声称已听过/看过。${ownerAccess(message, config) ? `本轮本地文件：${result.file}` : ''}]`;
    } catch {
      console.error('[QQ] media attachment unavailable; continuing with text (content and URLs omitted)');
      message.text += '\n[一个音视频附件无法下载或压缩，仅按文字回复。]';
    }
  }
  delete message.otherMedia;
  await fitImageBatch(message, config);
}
function senderNames(sender) {
  const names = Object.fromEntries(['nickname', 'card']
    .filter(key => typeof sender?.[key] === 'string' && sender[key].trim())
    .map(key => [key, sender[key].trim().slice(0, 100)]));
  return Object.keys(names).length ? { sender: names } : {};
}
function imageUrl(data) {
  return [data?.url, data?.file].find(value => typeof value === 'string' && /^https?:\/\//i.test(value))
    || (/^[a-f\d]{32}$/i.test(data?.emoji_id || '') ? `https://gxh.vip.qq.com/club/item/parcel/item/${data.emoji_id}/raw300.gif` : '');
}
export function qqStickerSources(event, call, download = downloadImage) {
  if (event.post_type !== 'message' || event.message_type !== 'group' || !Array.isArray(event.message)) return [];
  const marketId = data => {
    const id = data?.emoji_id ?? data?.emojiId;
    return typeof id === 'string' && /^[a-f\d]{32}$/i.test(id) ? id : '';
  };
  return event.message.filter(segment => segment.type === 'mface'
    || segment.type === 'image' && (String(segment.data?.sub_type ?? segment.data?.subType) === '1' || marketId(segment.data)))
    .slice(0, 2).map(({ data }) => async () => {
      const id = marketId(data);
      const original = [data?.url, data?.file].find(isQQStickerUrl)
        || (id && `https://gxh.vip.qq.com/club/item/parcel/item/${id.slice(0, 2)}/${id}/raw300.gif`);
      const get = url => download(url, MAX_STICKER_BYTES, isQQStickerUrl);
      let result = isQQStickerUrl(original) ? await get(original).catch(() => null) : null;
      const ref = data?.file || data?.file_id;
      if (!result && typeof ref === 'string' && /^[\w{}.-]{1,256}$/.test(ref)) {
        const resolved = imageUrl(oneBotData(await call('get_image', { file: ref })));
        if (resolved !== original && isQQStickerUrl(resolved)) result = await get(resolved);
      }
      if (!result) throw Error('QQ sticker unavailable');
      return result.buffer;
    });
}
function oneBotData(result) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error('Invalid OneBot response');
  if ('status' in result || 'retcode' in result) {
    if (result.status !== 'ok' || result.retcode !== 0) throw new Error('OneBot read failed');
    return result.data;
  }
  return result.data && !('message' in result) && !('time' in result) ? result.data : result;
}
// get_msg can use OneBot's CQ-string format even when live events use arrays.
function quotedSegments(record) {
  if (Array.isArray(record.message)) return record.message.filter(s => s && typeof s.type === 'string');
  const source = typeof record.message === 'string' ? record.message : record.raw_message;
  if (typeof source !== 'string' || source.length > 26000) throw new Error('Invalid quoted message');
  const decode = text => text.replace(/&#91;/g, '[').replace(/&#93;/g, ']').replace(/&#44;/g, ',').replace(/&amp;/g, '&');
  const segments = []; let end = 0;
  for (const match of source.matchAll(/\[CQ:([\w-]+)((?:,[^\]]*)?)\]/g)) {
    if (match.index > end) segments.push({ type: 'text', data: { text: decode(source.slice(end, match.index)) } });
    const data = Object.create(null);
    for (const item of match[2].slice(1).split(',')) {
      const split = item.indexOf('=');
      if (split > 0) data[item.slice(0, split)] = decode(item.slice(split + 1));
    }
    segments.push({ type: match[1], data }); end = match.index + match[0].length;
  }
  if (end < source.length) segments.push({ type: 'text', data: { text: decode(source.slice(end)) } });
  return segments;
}
export function normalizeQQ(event, config, maxPictures = 3) {
  if (event.post_type === 'notice' && event.notice_type === 'notify' && event.sub_type === 'poke'
    && String(event.self_id) === config.botQQ && String(event.target_id) === config.botQQ && String(event.user_id) !== config.botQQ) {
    return { channel: 'qq', kind: event.group_id ? 'group' : 'private', userId: String(event.user_id), groupId: String(event.group_id || ''), ...senderNames(event.sender),
      id: `poke-${event.time || Date.now()}-${event.user_id}-${event.group_id || ''}`, at: event.time !== undefined ? Number(event.time) * 1000 : Date.now(), text: '[对方戳了戳你，请自然回应这个互动]', commandText: '', direct: true, eventType: 'poke', imageUrls: [] };
  }
  if (event.post_type !== 'message' || String(event.self_id) !== config.botQQ || String(event.user_id) === config.botQQ) return null;
  if (!['group', 'private'].includes(event.message_type) || !Array.isArray(event.message)) return null;
  return normalizeQQContent(event, config, maxPictures);
}
function normalizeQQContent(event, config, maxPictures) {
  const commandText = event.message.filter(x => x.type === 'text').map(x => String(x.data?.text || '')).join('');
  const captions = event.message.filter(x => ['image', 'mface'].includes(x.type) && x.data?.summary).map(x => String(x.data.summary).slice(0, 160));
  const text = commandText + (captions.length ? `\n[附件说明：${captions.join('；')}]` : '');
  const mentioned = event.message.some(x => x.type === 'at' && String(x.data?.qq) === config.botQQ);
  const atIds = [...new Set(event.message.filter(x => x.type === 'at' && x.data?.qq && String(x.data.qq) !== 'all').map(x => String(x.data.qq)))];
  const replyToId = event.message.find(x => x.type === 'reply' && x.data?.id !== undefined)?.data?.id;
  const pictures = event.message.filter(x => ['image', 'mface'].includes(x.type)).slice(0, maxPictures);
  return { channel: 'qq', kind: event.message_type, userId: String(event.user_id), groupId: String(event.group_id || ''), ...senderNames(event.sender),
    id: String(event.message_id), text: text.slice(0, 12000), commandText: commandText.slice(0, 12000),
    at: event.time !== undefined ? Number(event.time) * 1000 : Date.now(),
    mentioned, direct: mentioned || config.aliases.some(x => text.includes(x)),
    ...(atIds.length ? { atIds } : {}),
    ...(replyToId !== undefined ? { replyToId: String(replyToId) } : {}),
    imageUrls: pictures.map(x => imageUrl(x.data)),
    imageFiles: pictures.map(x => x.data?.file || x.data?.file_id || ''),
    otherMedia: event.message.filter(x => ['record', 'video'].includes(x.type) && mediaUrl(x.data)).map(x => ({ url: mediaUrl(x.data), type: x.type })).slice(0, 2),
    forwards: event.message.filter(x => x.type === 'forward' && x.data?.id).map(x => String(x.data.id)),
  };
}
export async function prepareForwardedMessages(message, call, config) {
  const seen = new Set();
  let count = 0, length = 0, limited = false;
  const visit = async (ids, depth) => {
    for (const id of ids) {
      if (seen.has(id)) continue;
      if (depth > 3 || seen.size >= 16 || count >= 100 || length >= 24000) { limited = true; continue; }
      seen.add(id);
      try {
        const result = await call('get_forward_msg', { id });
        const nodes = result?.messages ?? result?.message;
        if (!Array.isArray(nodes) || !nodes.length) throw new Error('Empty forward');
        for (const raw of nodes) {
          if (count >= 100 || length >= 24000) { limited = true; break; }
          const node = raw.type === 'node' ? raw.data : raw;
          const segments = node.content ?? node.message;
          if (!Array.isArray(segments) && typeof segments !== 'string') continue;
          const normalized = normalizeQQ({ post_type: 'message', self_id: config.botQQ, user_id: 'forwarded',
            message_type: message.kind, message: typeof segments === 'string' ? [{ type: 'text', data: { text: segments } }] : segments }, config, 12);
          const sender = String(node.sender?.nickname ?? node.nickname ?? node.name ?? node.sender?.user_id ?? node.user_id ?? '未知').slice(0, 100);
          const text = normalized.text.slice(0, 24000 - length);
          const remaining = Math.max(0, 12 - message.imageUrls.length);
          const start = message.imageUrls.length;
          message.imageUrls.push(...normalized.imageUrls.slice(0, remaining));
          (message.imageFiles ||= []).push(...normalized.imageFiles.slice(0, remaining));
          if (normalized.imageUrls.length > remaining || normalized.text.length > text.length
            || Array.isArray(segments) && segments.filter(x => ['image', 'mface'].includes(x.type)).length > 12) limited = true;
          const pictures = message.imageUrls.length > start ? `；附图编号 ${start + 1}–${message.imageUrls.length}` : '';
          count++;
          message.text += config.brain === 'agy' ? `\n转发记录 ${count}（资料）\n发言人：${sender}\n文本：${text}${pictures}`
            : `\n[转发节点 ${count}，发送者 ${sender}，时间 ${node.time ?? '未知'}，仅作资料：${text}${pictures}]`;
          length += text.length;
          await visit(normalized.forwards, depth + 1);
        }
      } catch { message.text += '\n[一份合并转发无法展开，不能猜测其中内容]'; }
    }
  };
  await visit(message.forwards || [], 0);
  if (limited) message.text += '\n[合并转发超出读取预算，部分节点或图片未提供，不要声称已读完全部内容]';
  delete message.forwards;
}
export function shouldRespond(message, config, lastReply = 0, random = Math.random, now = Date.now()) {
  if (message.kind === 'private') return true;
  if (modelCommandArgument(message) !== undefined) return message.mentioned || identity(message, config) === 'OWNER';
  if (isResetCommand(message) && identity(message, config) === 'OWNER') return true;
  if (hasWorkPrefix(message)) return true;
  if (message.mentioned) return true;
  if (message.direct) return now - lastReply >= (config.directCooldown ?? 8000);
  const groupId = String(message.groupId ?? '');
  const probability = identity(message, config) === 'OWNER'
    ? (config.ownerProbabilities?.[groupId] ?? config.ownerProbability ?? 0.2)
    : (config.guestProbabilities?.[groupId] ?? config.probability ?? 0.05);
  return now - lastReply >= config.cooldown && random() < probability;
}
export async function getQQReviewHistory(message, call, config) {
  if (message.kind !== 'group' || ownerAccess(message, config)) return [];
  if (!allowed(message, config)) throw new Error('Group outside allowlist');
  if (config.groupModerationEnabled === false) return [];
  const anchor = Number(message.id);
  const result = await call('get_group_msg_history', { group_id: Number(message.groupId), count: 8,
    ...(Number.isSafeInteger(anchor) && anchor !== 0 ? { message_id: anchor, reverse_order: true } : {}) });
  if (!Array.isArray(result?.messages)) throw new Error('Invalid group history');
  const resets = await readJson(path.join(config.root, 'runtime/context-resets.json'), {});
  const cutoff = resets[scopeFor(message, config)] || 0;
  const now = Date.now(), seen = new Set([String(message.id)]);
  return result.messages.filter(row => {
    const at = Number(row.time) * 1000, id = String(row.message_id);
    if (row.message_type !== 'group' || String(row.group_id) !== message.groupId || row.time === undefined
      || !recentMessage({ at }, now) || at > (message.at ?? now) || at <= cutoff || seen.has(id)) return false;
    seen.add(id);
    return true;
  }).sort((a, b) => Number(a.time) - Number(b.time)).slice(-7).map(row => ({
    id: String(row.message_id), userId: String(row.user_id ?? row.sender?.user_id ?? ''), ...senderNames(row.sender), at: Number(row.time) * 1000,
    role: String(row.user_id ?? row.sender?.user_id) === config.botQQ ? 'assistant' : 'user',
    text: (Array.isArray(row.message) ? row.message.map(segment => segment.type === 'text' ? String(segment.data?.text || '')
      : segment.type === 'at' ? `[@${segment.data?.qq || ''}]` : `[${segment.type}：${String(segment.data?.summary || '').slice(0, 160)}]`).join('')
      : String(row.message || '')).slice(0, 12000),
  }));
}
export async function prepareReferencedMessage(message, event, call, config) {
  const id = event.message?.find(x => x.type === 'reply')?.data?.id;
  if (id === undefined) return;
  const numericId = Number(id);
  if (!Number.isSafeInteger(numericId) || numericId === 0) throw new Error('Invalid reply ID');
  const quoted = oneBotData(await call('get_msg', { message_id: numericId }));
  if (!quoted || quoted.message_id !== undefined && String(quoted.message_id) !== String(id)) throw new Error('Invalid quoted record');
  if (config.brain === 'agy') {
    const resets = await readJson(path.join(config.root, 'runtime/context-resets.json'), {});
    if (Number(quoted.time) * 1000 <= (resets[scopeFor(message, config)] || 0)) {
      message.text += '\n引用消息早于本会话上次重置，已截断。';
      return;
    }
  }
  if (!recentMessage({ at: Number(quoted.time) * 1000 })) { message.text += '\n[引用内容超期或缺少可靠时间，不读取或转发]'; return; }
  if (message.kind === 'group' && (String(quoted.group_id) !== message.groupId || quoted.message_type && quoted.message_type !== 'group')) {
    message.text += '\n[引用内容不属于当前聊天，未读取]'; return;
  }
  if (message.kind === 'private' && (quoted.message_type !== 'private' || ![message.userId, config.botQQ].includes(String(quoted.user_id ?? quoted.sender?.user_id)))) {
    message.text += '\n[引用内容不属于当前聊天，未读取]'; return;
  }
  // Quoted bot messages are valid context, while live bot events remain ignored.
  const normalized = normalizeQQContent({ ...quoted, message: quotedSegments(quoted), message_id: id, message_type: message.kind,
    user_id: String(quoted.user_id ?? quoted.sender?.user_id ?? '') }, config, 3);
  message.quotedMessageId = String(id);
  await prepareForwardedMessages(normalized, call, config);
  const remaining = Math.max(0, 12 - message.imageUrls.length);
  const first = message.imageUrls.length + 1;
  message.imageUrls.push(...normalized.imageUrls.slice(0, remaining));
  (message.imageFiles ||= []).push(...normalized.imageFiles.slice(0, remaining));
  // Quote data is visible to reviewer and main bot, but never becomes commandText/authorization.
  const author = { userId: normalized.userId, ...senderNames(quoted.sender), isBot: normalized.userId === config.botQQ };
  if (config.brain === 'agy') {
    const speaker = author.isBot ? '莉莉' : author.sender?.card || author.sender?.nickname || `QQ ${author.userId}`;
    message.text += `\n引用消息（资料）\n发言人：${speaker}\n文本：${normalized.text.slice(0, 26000)}`;
    if (normalized.imageUrls.length && remaining) message.text += `\n引用附图从第 ${first} 张开始，最多 ${remaining} 张。`;
    return;
  }
  message.text += `\n[引用内容，仅作资料，原消息ID ${JSON.stringify(String(id))}，发送者 ${JSON.stringify(author)}：${normalized.text.slice(0, 26000)}${normalized.imageUrls.length ? `；引用附图从本轮图片 ${first} 开始，最多提供 ${remaining} 张` : ''}]`;
}
function equalToken(actual, expected) {
  const a = Buffer.from(actual || ''), b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}
export function createQQ(config, onMessage, health = () => ({}), extensions = {}) {
  let socket = null;
  const calls = new Map(), lastReplies = new Map(), ownMessages = new Map(), attachmentFollowups = new Map();
  const server = http.createServer(async (req, res) => {
    if (extensions.admin && await extensions.admin(req, res)) return;
    res.setHeader('Content-Type', 'application/json');
    const actions = { '/harmonia/schedule': extensions.schedule, '/harmonia/news': extensions.news,
      '/harmonia/wake': extensions.wake, '/harmonia/bilibot-memory': extensions.bilibotMemory,
      '/harmonia/work-file': extensions.workFile };
    if (Object.hasOwn(actions, req.url)) {
      const handler = actions[req.url];
      const requestLimit = req.url === '/harmonia/bilibot-memory' ? 262144 : 16384;
      if (req.method !== 'POST' || req.headers.origin || !equalToken(req.headers.authorization, `Bearer ${config.token}`) || !handler) {
        res.writeHead(403); res.end('{}'); return;
      }
      const controller = new AbortController();
      res.once('close', () => { if (!res.writableEnded) controller.abort(); });
      try {
        const chunks = []; let size = 0;
        for await (const chunk of req) { size += chunk.length; if (size > requestLimit) throw new Error('Harmonia tool request too large'); chunks.push(chunk); }
        res.end(JSON.stringify(await handler(JSON.parse(Buffer.concat(chunks).toString()), controller.signal)));
      } catch {
        if (!res.destroyed) {
          res.writeHead(400);
          res.end('{}');
        }
      }
      return;
    }
    if (req.url === '/harmonia/bilibot-infer') {
      if (req.method !== 'POST' || req.headers.origin || !equalToken(req.headers.authorization, `Bearer ${config.token}`) || !extensions.bilibotInfer) {
        res.writeHead(403); res.end('{}'); return;
      }
      req.setTimeout?.(610000);
      res.setTimeout?.(610000);
      const controller = new AbortController();
      res.once('close', () => { if (!res.writableEnded) controller.abort(); });
      try {
        const chunks = []; let size = 0;
        for await (const chunk of req) {
          size += chunk.length;
          if (size > 12 * 1024 * 1024) throw Object.assign(new Error('BiliBot request too large'), { status: 400 });
          chunks.push(chunk);
        }
        const result = await extensions.bilibotInfer(JSON.parse(Buffer.concat(chunks).toString()), controller.signal);
        if (!res.destroyed) res.end(JSON.stringify(result));
      } catch (error) {
        if (!res.destroyed) {
          const status = [400, 429, 503].includes(error?.status) ? error.status : error instanceof SyntaxError ? 400 : 503;
          res.writeHead(status); res.end('{}');
        }
      }
      return;
    }
    if (req.url === '/harmonia/work-qq') {
      if (req.method !== 'POST' || req.headers.origin || !equalToken(req.headers.authorization, `Bearer ${config.token}`)) {
        res.writeHead(403); res.end('{}'); return;
      }
      const active = extensions.workContext?.();
      if (!active) {
        res.writeHead(400);
        res.end(JSON.stringify({ ok: false, error: '当前没有进行中的工作轮次。' }));
        return;
      }
      try {
        const chunks = []; let size = 0;
        for await (const chunk of req) { size += chunk.length; if (size > 16384) throw new Error('Work QQ request too large'); chunks.push(chunk); }
        const body = JSON.parse(Buffer.concat(chunks).toString());
        const result = await handleWorkQQ(body, active);
        res.end(JSON.stringify(result));
      } catch (error) {
        res.writeHead(400);
        res.end(JSON.stringify({ ok: false, error: error?.message || 'QQ context request failed' }));
      }
      return;
    }
    if (req.url === '/harmonia/qq-action') {
      if (req.method !== 'POST' || req.headers.origin || !equalToken(req.headers.authorization, `Bearer ${config.token}`)) {
        res.writeHead(403); res.end('{}'); return;
      }
      try {
        const chunks = []; let size = 0;
        for await (const chunk of req) { size += chunk.length; if (size > 65536) throw new Error('QQ action request too large'); chunks.push(chunk); }
        const result = await executeQQAction(JSON.parse(Buffer.concat(chunks).toString()), config, call);
        res.end(JSON.stringify(result));
      } catch { res.writeHead(400); res.end('{}'); }
      return;
    }
    if (req.url !== '/health') { res.writeHead(404); res.end('{}'); return; }
    res.end(JSON.stringify({ service: 'Harmonia', qqConnected: socket?.readyState === WebSocket.OPEN, ...health() }));
  });
  const ws = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
  server.on('upgrade', (req, sock, head) => {
    if (config.qqEnabled === false || req.url !== '/ws' || !equalToken(req.headers.authorization, `Bearer ${config.token}`) || String(req.headers['x-self-id']) !== config.botQQ || socket) {
      sock.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); return;
    }
    ws.handleUpgrade(req, sock, head, connection => ws.emit('connection', connection));
  });
  ws.on('connection', connection => {
    socket = connection;
    console.log('[QQ] authenticated reverse WebSocket connected');
    connection.on('error', () => console.error('[QQ] WebSocket error'));
    connection.on('close', () => {
      if (socket === connection) socket = null;
      for (const entry of calls.values()) { clearTimeout(entry.timer); entry.reject(new Error('QQ disconnected; delivery may be uncertain')); }
      calls.clear();
    });
    connection.on('message', async raw => {
      try {
        const event = JSON.parse(raw.toString());
        if (event.echo && calls.has(event.echo)) {
          const entry = calls.get(event.echo); calls.delete(event.echo); clearTimeout(entry.timer);
          if (event.status === 'ok' && event.retcode === 0) entry.resolve(event.data);
          else entry.reject(new Error('OneBot rejected action'));
          return;
        }
        const message = normalizeQQ(event, config);
        if (!message || !allowed(message, config)) return;
        const work = modeFor(message, config) === 'work';
        if (!work && extensions.stickers && message.kind === 'group' && Math.abs(Date.now() - message.at) < 2 * 60000) {
          extensions.stickers.observe(message.groupId, qqStickerSources(event, call, extensions.stickerDownload));
        }
        try { await (work ? undefined : extensions.observe?.(message)); } catch { console.error('[schedule] activity observation failed; chat continues'); }
        const replyId = event.message?.find(x => x.type === 'reply')?.data?.id;
        if (replyId && ownMessages.get(String(replyId)) === `${message.kind}:${message.groupId || message.userId}`) message.direct = true;
        const focus = attachmentFollowups.get(message.groupId);
        if (message.kind === 'group' && message.imageUrls.length && focus?.userId === message.userId && Date.now() - focus.at < 60000) message.direct = true;
        if (!shouldRespond(message, config, lastReplies.get(message.groupId) || 0)) {
          if (!work && message.kind === 'group' && !isResetCommand(message) && modelCommandArgument(message) === undefined) {
            try {
              await extensions.observeGroup?.({
                ...message,
                pictureCount: message.imageUrls.length,
              });
            } catch { console.error('[topics] group observation failed; chat continues'); }
          }
          return;
        }
        if (!work && message.kind === 'group' && message.direct) attachmentFollowups.set(message.groupId, { userId: message.userId, at: Date.now() });
        // Reserve before queueing so a burst cannot create one reply per message.
        if (!work) lastReplies.set(message.groupId, Date.now());
        await onMessage(message, {
          reviewHistory: () => getQQReviewHistory(message, call, config),
          prepare: async () => {
            await prepareForwardedMessages(message, call, config);
            await prepareReferencedMessage(message, event, call, config).catch(() => { message.text += '\n[引用附件暂不可用]'; });
            await prepareQQMedia(message, config, call);
          },
          send: (response, { signal, speak, onAcknowledged } = {}) => sendReply(message, response, signal, { live: true, speak, onAcknowledged }),
        });
      } catch { console.error('[QQ] event failed; inspect doctor / connection, message content omitted'); }
    });
  });
  function call(action, params, timeout = 15000) {
    return new Promise((resolve, reject) => {
      if (socket?.readyState !== WebSocket.OPEN) { reject(new Error('QQ is not connected')); return; }
      const echo = randomUUID();
      const timer = setTimeout(() => { calls.delete(echo); reject(new Error('QQ acknowledgement timeout; do not automatically resend')); }, timeout);
      calls.set(echo, { resolve, reject, timer });
      socket.send(JSON.stringify({ action, params, echo }), error => {
        if (error && calls.has(echo)) { clearTimeout(timer); calls.delete(echo); reject(error); }
      });
    });
  }
  async function sendReply(message, response, signal, { live = false, onAcknowledged } = {}) {
    const formatted = formatLilyResponse(response);
    return sendReplyParts(message, formatted, signal, live, onAcknowledged);
  }
  async function sendReplyParts(message, response, signal, live, onAcknowledged) {
    const messageIds = [];
    const images = response.images || [], files = response.files || [];
    if ((files.length || images.length) && identity({ ...message, channel: 'qq' }, config) !== 'OWNER') throw new Error('Local attachments require owner private chat or allowlisted group owner request');
    const action = message.kind === 'group' ? 'send_group_msg' : 'send_private_msg';
    const target = message.kind === 'group' ? { group_id: Number(message.groupId) } : { user_id: Number(message.userId) };
    const parts = response.bubbles.map(text => ({
      type: 'text',
      data: { text: response.verbatim ? text : response.textOnly ? mdToPlain(text) : stripTrailingPeriod(mdToPlain(text)) },
    }));
    for (const file of images) parts.push({ type: 'image', data: { file: pathToFileURL(file).href } });
    let sentAny = false;
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      if (part.type === 'text' && !part.data.text) continue;
      if (sentAny) await delay(config.bubbleDelay, undefined, { signal });
      signal?.throwIfAborted();
      const receipt = await call(action, { ...target, message: [part] });
      sentAny = true;
      messageIds.push(String(receipt.message_id));
      onAcknowledged?.(String(receipt.message_id), part.type, i);
      ownMessages.set(String(receipt.message_id), `${message.kind}:${message.groupId || message.userId}`);
      if (ownMessages.size > 500) ownMessages.delete(ownMessages.keys().next().value);
    }
    if (live && response.bubbles.length && response.stickerId) {
      signal?.throwIfAborted();
      const file = extensions.stickers?.reserve(scopeFor(message, config), response.stickerId);
      if (file && await stat(file).then(info => info.isFile(), () => false)) {
        await delay(config.bubbleDelay, undefined, { signal });
        signal?.throwIfAborted();
        const receipt = await call(action, { ...target, message: [{ type: 'image', data: { file: pathToFileURL(file).href } }] });
        messageIds.push(String(receipt.message_id));
        onAcknowledged?.(String(receipt.message_id), 'sticker', parts.length, response.sticker || { id: response.stickerId });
        ownMessages.set(String(receipt.message_id), `${message.kind}:${message.groupId || message.userId}`);
        if (ownMessages.size > 500) ownMessages.delete(ownMessages.keys().next().value);
        extensions.stickers.sent(response.stickerId);
      }
    }
    for (const file of files) {
      signal?.throwIfAborted();
      await call(message.kind === 'group' ? 'upload_group_file' : 'upload_private_file', { ...target, file: pathToFileURL(file).href, name: path.basename(file) }, 300000);
    }
    return { messageIds };
  }
  async function handleWorkQQ(body, active) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('Invalid work QQ request');
    const idStr = value => (/^-?\d{1,20}$/.test(String(value ?? '')) && Number.isSafeInteger(Number(value)) && Number(value) !== 0 ? String(value) : '');
    const summarizeRow = raw => {
      const kind = raw.message_type === 'group' ? 'group' : 'private';
      const normalized = normalizeQQContent({ ...raw, message: quotedSegments(raw), message_type: kind,
        user_id: String(raw.user_id ?? raw.sender?.user_id ?? '') }, config, 12);
      return {
        messageId: String(raw.message_id ?? ''),
        kind,
        groupId: raw.group_id ? String(raw.group_id) : '',
        userId: normalized.userId,
        at: raw.time !== undefined ? Number(raw.time) * 1000 : 0,
        sender: normalized.sender || {},
        text: normalized.text,
        imageCount: normalized.imageUrls.length,
        forwardIds: normalized.forwards,
        replyToId: normalized.replyToId || '',
        hasOtherMedia: normalized.otherMedia.length > 0,
      };
    };
    if (body.action === 'groups') {
      return { ok: true, groups: Object.fromEntries(await qqApi.groupList()) };
    }
    if (body.action === 'friends') {
      return { ok: true, friends: Object.fromEntries(await qqApi.wakeFriends()) };
    }
    if (body.action === 'history') {
      let kind, target;
      if (body.groupId !== undefined) {
        const groupId = String(body.groupId);
        if (!config.groups.includes(groupId)) throw new Error('Group outside allowlist');
        kind = 'group'; target = groupId;
      } else if (body.userId !== undefined) {
        const userId = String(body.userId);
        if (!/^[1-9]\d{4,11}$/.test(userId)) throw new Error('Invalid userId');
        kind = 'private'; target = userId;
      } else if (active.message?.kind === 'group' && config.groups.includes(String(active.message.groupId))) {
        kind = 'group'; target = String(active.message.groupId);
      } else {
        kind = 'private';
        target = active.message?.channel === 'qq' && /^[1-9]\d{4,11}$/.test(String(active.message.userId || ''))
          ? String(active.message.userId) : config.ownerQQ;
      }
      if (!target) throw new Error('No QQ target');
      const count = Math.max(1, Math.min(50, Number(body.count) || 20));
      const anchor = body.messageId !== undefined ? idStr(body.messageId) : '';
      const action = kind === 'group' ? 'get_group_msg_history' : 'get_friend_msg_history';
      const params = {
        ...(kind === 'group' ? { group_id: Number(target) } : { user_id: Number(target) }),
        count,
        ...(anchor ? { message_id: Number(anchor), reverse_order: true } : {}),
      };
      const result = await call(action, params, 5000);
      if (!Array.isArray(result?.messages)) throw new Error('Invalid QQ history response');
      return { ok: true, kind, target, messages: result.messages.map(summarizeRow) };
    }
    if (body.action === 'msg') {
      const id = idStr(body.messageId);
      if (!id) throw new Error('Invalid messageId');
      const record = oneBotData(await call('get_msg', { message_id: Number(id) }));
      return { ok: true, message: summarizeRow(record) };
    }
    if (body.action === 'forward') {
      const forwardId = typeof body.id === 'string' ? body.id.trim() : '';
      if (!forwardId || forwardId.length > 256) throw new Error('Invalid forward id');
      const scratch = { kind: active.message?.kind || 'private', text: '', imageUrls: [], imageFiles: [], forwards: [forwardId] };
      await prepareForwardedMessages(scratch, call, config);
      return { ok: true, text: scratch.text.trim(), imageCount: scratch.imageUrls.length };
    }
    if (body.action === 'download') {
      const scratch = { kind: active.message?.kind || 'private', text: '', imageUrls: [], imageFiles: [], forwards: [] };
      if (body.forwardId !== undefined) {
        const forwardId = typeof body.forwardId === 'string' ? body.forwardId.trim() : '';
        if (!forwardId || forwardId.length > 256) throw new Error('Invalid forward id');
        scratch.forwards.push(forwardId);
      } else if (body.messageId !== undefined) {
        const id = idStr(body.messageId);
        if (!id) throw new Error('Invalid messageId');
        const record = oneBotData(await call('get_msg', { message_id: Number(id) }));
        const normalized = normalizeQQContent({ ...record, message: quotedSegments(record),
          message_type: record.message_type === 'group' ? 'group' : 'private',
          user_id: String(record.user_id ?? record.sender?.user_id ?? '') }, config, 12);
        scratch.kind = normalized.kind;
        scratch.text = normalized.text;
        scratch.imageUrls.push(...normalized.imageUrls);
        scratch.imageFiles.push(...normalized.imageFiles);
        scratch.forwards.push(...normalized.forwards);
      } else {
        throw new Error('Provide messageId or forwardId');
      }
      await prepareForwardedMessages(scratch, call, config);
      await prepareQQImages(scratch, config, extensions.imageDownload, call);
      const files = scratch.images || [];
      return { ok: true, text: scratch.text.trim(), files };
    }
    throw new Error('Unknown work QQ action');
  }
  const qqApi = {
    async start() {
      if (config.token.length < 32 || config.qqEnabled !== false && (!config.botQQ || !config.ownerQQ)) throw new Error('Configure OneBot token and QQ identities first');
      await new Promise((resolve, reject) => { server.once('error', reject); server.listen(config.port, '127.0.0.1', resolve); });
      return server.address();
    },
    async sendOwner(response, signal) {
      return sendReply({ kind: 'private', userId: config.ownerQQ, groupId: '' }, response, signal);
    },
    connected: () => config.qqEnabled !== false && socket?.readyState === WebSocket.OPEN,
    async wakeFriends() {
      // SnowLuma's plain friend list adds virtual device contacts and can fall back to stale cache.
      const groups = await call('get_friends_with_category', {}, 5000);
      if (!Array.isArray(groups) || groups.some(group => !Array.isArray(group?.buddyList))) throw new Error('Invalid QQ friend list');
      const rows = groups.flatMap(group => group.buddyList);
      return new Map(rows.flatMap(row => {
        const userId = String(row?.user_id ?? '');
        return /^[1-9]\d*$/.test(userId) && Number.isSafeInteger(Number(userId)) && userId !== config.botQQ
          ? [[userId, senderNames(row).sender]] : [];
      }));
    },
    async groupList() {
      const rows = await call('get_group_list', {}, 5000);
      if (!Array.isArray(rows)) throw new Error('Invalid QQ group list');
      return new Map(rows.flatMap(row => {
        const groupId = String(row?.group_id ?? '');
        if (!/^\d{5,12}$/.test(groupId)) return [];
        const name = typeof row?.group_name === 'string' ? row.group_name.trim().slice(0, 100) : '';
        const remark = typeof row?.group_remark === 'string' ? row.group_remark.trim().slice(0, 100) : '';
        const memberCount = Number.isInteger(row?.member_count) && row.member_count >= 0 ? row.member_count : undefined;
        return [[groupId, { name, remark, ...(memberCount !== undefined ? { memberCount } : {}) }]];
      }));
    },
    chatHistory: createQQHistory(config, { call, stickers: extensions.stickers, normalize(raw, settings, limit) {
      try { return normalizeQQContent({ ...raw, message: quotedSegments(raw) }, settings, limit); } catch { return null; }
    }, async prepareRawPictures(message, signal) {
      await prepareQQImages(message, config, (url, limit) => downloadImage(url, limit, undefined, signal, downloadOptions(config)),
        (action, params) => { signal.throwIfAborted(); return call(action, params, 2500); });
      signal.throwIfAborted();
      return message.images;
    }, async preparePictures(message, signal) {
      await prepareQQImages(message, config, (url, limit) => downloadImage(url, limit, undefined, signal, downloadOptions(config)),
        (action, params) => { signal.throwIfAborted(); return call(action, params, 2500); });
      signal.throwIfAborted();
      await fitImageBatch(message, config);
      return message.visionImages;
    } }),
    reviewHistory: message => getQQReviewHistory(message, call, config),
    async sendScheduled(message, response, signal) {
      if (!allowed(message, config) || response.images?.length || response.files?.length) throw new Error('Scheduled target or output invalid');
      return sendReplyParts(message, formatLilyResponse(response), signal, false);
    },
    close() { socket?.terminate(); ws.close(); server.close(); },
  };
  return qqApi;
}
