import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import { readJson, writeJson } from './store.mjs';
import { stickerFrames } from './stickers.mjs';
import { runAuxText } from '../brain/aux-llm.mjs';

const MAX_CACHE_ENTRIES = 500;
const CAPTION_SYSTEM = '你是聊天记录图片内容描述器。请用一句简短、客观的中文描述图片或表情包里的主要画面、人物动作、神态和可见文字（最多80字），不要编造，不要输出多余前缀或格式。';

export function stripTransientImageAnnotations(text) {
  return String(text ?? '')
    .replace(/\n?\[原图片 \d+ 对应随附图片 \d+\]/g, '')
    .replace(/\n?\[图片 \d+ 是动图：[^\]]*\]/g, '')
    .replace(/\n?\[视频第[\d.]+秒对应随附图片\d+\]/g, '')
    .replace(/\n?\[引用附图从第 \d+ 张开始[^\]]*\]/g, '')
    .replace(/；附图编号 \d+–\d+/g, '')
    .trim();
}

export function formatSentStickerNote(sticker) {
  if (!sticker?.caption) return '[莉莉发送了表情包]';
  const tags = Array.isArray(sticker.tags) && sticker.tags.length ? `（标签：${sticker.tags.join('、')}）` : '';
  return `[莉莉发送了表情包：${sticker.caption}${tags}]`;
}

export function applyHistoryImageDescriptions(text, descriptions = [], { isAssistant = false } = {}) {
  const clean = stripTransientImageAnnotations(text);
  const valid = descriptions.map(item => String(item || '').replace(/\s+/g, ' ').trim()).filter(Boolean);
  if (!valid.length) return clean || (isAssistant ? '[莉莉发送了图片]' : '图片消息');
  const note = valid.map(desc => `[${isAssistant ? '莉莉发送的图片内容' : '图片内容'}：${desc}]`).join('\n');
  if (!clean || clean === '图片消息' || /^\[附件说明：\[(?:图片|动画表情)\]\]$/.test(clean)) return note;
  return `${clean}\n${note}`;
}

async function sampleImageBuffers(files) {
  if (!files.length) return { buffers: [], isAnimated: false };
  const firstBytes = await readFile(files[0]);
  if (files.length === 1) {
    try {
      const meta = await sharp(firstBytes, { limitInputPixels: 40_000_000 }).metadata();
      if ((meta.pages || 1) > 1) {
        const { frames } = await stickerFrames(firstBytes);
        return { buffers: frames.map(data => ({ mimeType: 'image/jpeg', data })), isAnimated: true };
      }
    } catch { /* Fall through to single-frame JPEG encoding. */ }
  }
  const buffers = [];
  for (const file of files.slice(0, 3)) {
    const bytes = file === files[0] ? firstBytes : await readFile(file);
    const jpeg = await sharp(bytes, { limitInputPixels: 40_000_000, failOn: 'error' })
      .resize(384, 384, { fit: 'inside', withoutEnlargement: true })
      .flatten({ background: '#eeeeee' })
      .jpeg({ quality: 80 })
      .toBuffer();
    buffers.push({ mimeType: 'image/jpeg', data: jpeg });
  }
  return { buffers, isAnimated: files.length > 1 };
}

export function createHistoryImageDescriber(config, { auxRunner = runAuxText, stickers } = {}) {
  const cacheFile = config?.cache ? path.join(config.cache, 'history-image-captions.json') : null;
  let loaded = false;
  let cache = new Map();
  let saveQueue = Promise.resolve();

  async function ensureLoaded() {
    if (loaded) return;
    loaded = true;
    if (!cacheFile) return;
    const raw = await readJson(cacheFile, {});
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      cache = new Map(Object.entries(raw).filter(([, value]) => typeof value === 'string' && value.trim()));
    }
  }

  function remember(keys, value) {
    if (!value) return;
    for (const key of keys) {
      if (!key) continue;
      if (cache.has(key)) cache.delete(key);
      cache.set(key, value);
    }
    while (cache.size > MAX_CACHE_ENTRIES) {
      cache.delete(cache.keys().next().value);
    }
    if (cacheFile) {
      const snapshot = Object.fromEntries(cache);
      saveQueue = saveQueue.then(() => writeJson(cacheFile, snapshot)).catch(() => {});
    }
  }

  return {
    async getCached(keys = []) {
      await ensureLoaded();
      for (const key of keys) {
        if (key && cache.has(key)) return cache.get(key);
      }
      return '';
    },
    async describeFiles(files = [], { keys = [], signal } = {}) {
      await ensureLoaded();
      const cached = await this.getCached(keys);
      if (cached) return cached;
      if (!files.length) return '';
      try {
        const firstBytes = await readFile(files[0]);
        const digestKey = `sha256:${createHash('sha256').update(firstBytes).digest('hex')}`;
        const byDigest = cache.get(digestKey);
        if (byDigest) {
          remember(keys, byDigest);
          return byDigest;
        }
        const knownSticker = stickers?.byDigest?.(firstBytes);
        if (knownSticker?.caption) {
          const text = `表情包：${knownSticker.caption}${knownSticker.tags?.length ? `（${knownSticker.tags.join('、')}）` : ''}`;
          remember([digestKey, ...keys], text);
          return text;
        }
        const { buffers, isAnimated } = await sampleImageBuffers(files);
        if (!buffers.length) return '';
        const deadline = AbortSignal.timeout(6000);
        const callSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
        const prompt = isAnimated
          ? '这是聊天历史中的动图或表情包抽样帧（按时间顺序），请用一句话描述画面、人物动作和文字。'
          : '这是聊天历史中的一张图片，请用一句话描述画面内容、表情和可见文字。';
        const raw = await auxRunner({
          system: CAPTION_SYSTEM,
          prompt,
          imageBuffers: buffers,
          maxTokens: 160,
          signal: callSignal,
        }, config);
        const description = String(raw || '').replace(/\s+/g, ' ').trim().slice(0, 120);
        if (description) remember([digestKey, ...keys], description);
        return description;
      } catch {
        return '';
      }
    },
    flush: () => saveQueue,
  };
}
