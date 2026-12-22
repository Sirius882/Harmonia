import { readFile, readdir, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import { MAX_IMAGE_BYTES } from './images.mjs';

export async function attachBiliImages(args, result, text, cache, attachments) {
  if (!['peek', 'frames', 'sheet', 'substrip', 'ocr', 'text'].includes(args.command)) return { ok: result.ok, text };
  const images = [], labels = [], candidates = [], files = [];
  let bytes = 0;
  const root = await realpath(cache);
  const insideCache = async file => {
    const absolute = await realpath(file), relative = path.relative(root, absolute);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('Frame outside Bili cache');
    return absolute;
  };
  // Only CLI result labels identify images; never treat video/subtitle/comment text as arbitrary file access.
  for (const line of result.text.split(/\r?\n/)) {
    const match = /^(?:5 帧（[^）]*）|目录|抽帧目录|拼图|字幕带)[:：]\s*(.+)$/.exec(line);
    if (!match) continue;
    try {
      const file = await insideCache(match[1].split('（')[0].trim());
      if ((await stat(file)).isDirectory()) {
        const manifest = JSON.parse(await readFile(path.join(file, 'manifest.json'), 'utf8'));
        if (!manifest.ok) continue;
        const names = Array.isArray(manifest.files) ? manifest.files : (await readdir(file)).filter(name => /\.jpg$/i.test(name)).sort();
        names.sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
        for (const [index, name] of names.entries()) {
          if (path.basename(name) !== name) continue;
          const time = manifest.times?.[index] ?? (manifest.step ? index * manifest.step : null);
          candidates.push({ file: path.join(file, name), time });
        }
      } else candidates.push({ file, time: null });
    } catch { /* Missing/incomplete outputs stay text-only; never claim they were seen. */ }
  }
  const unique = [...new Map(candidates.map(row => [row.file, row])).values()];
  // shortcut: at most 12 evenly spaced images per call; use frames + at to inspect omitted moments.
  const chosen = unique.length <= 12 ? unique : Array.from({ length: 12 }, (_, i) => unique[Math.round(i * (unique.length - 1) / 11)]);
  for (const row of chosen) {
    try {
      const file = await insideCache(row.file);
      if (!/\.(jpg|jpeg|png|webp)$/i.test(file) || (await stat(file)).size > MAX_IMAGE_BYTES) continue;
      const data = await sharp(file, { limitInputPixels: 100000000 }).rotate()
        .resize({ width: 1280, height: 1280, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 85 }).toBuffer();
      if (bytes + data.length > MAX_IMAGE_BYTES) break;
      bytes += data.length;
      images.push({ type: 'image', mediaType: 'image/jpeg', data: data.toString('base64') });
      files.push(file);
      labels.push(`随附图片${images.length}：${path.basename(file)}${row.time == null ? '，时间及格子顺序见工具索引' : `，第${row.time}秒`}`);
    } catch { /* Preserve usable frames and text when an individual image fails. */ }
  }
  const note = images.length
    ? `实际提供${images.length}张画面图（候选${unique.length}张），只看到这些抽样画面，不代表逐帧看完或听到声音。需要细看时用frames和at指定秒数/区间。`
    : '本次没有实际附上画面图片，不能声称看到视频画面；可检查失败原因或改用peek/frames。';
  return { ok: result.ok, text: `${text}\n\n${labels.join('\n')}\n[${note}]`, images: images.length ? await attachments.admitPromptContent(images) : [], files };
}

export function renderBiliOutput(args, value, renderText) {
  if (value.images?.length) return [{ type: 'text', text: `${value.ok === false ? '[本次文字处理未完全成功，以下画面仅代表实际附上的帧]\n' : ''}${value.text}` }, ...value.images];
  return [...renderText(args, value), ...(value.images || [])];
}
