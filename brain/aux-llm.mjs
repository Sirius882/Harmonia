import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runAgyText } from './agy.mjs';
import { MAX_IMAGE_BYTES } from '../lib/images.mjs';

const MIME_EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };

function detectMimeType(bytes) {
  return bytes[0] === 0x89 ? 'image/png' : bytes[0] === 0xff ? 'image/jpeg' : bytes[0] === 0x47 ? 'image/gif' : 'image/webp';
}

export function resolveAuxBackend(config) {
  const configured = (config?.auxBackend || 'auto').trim().toLowerCase();
  if (configured === 'api') return config?.geminiApiKey ? 'api' : 'agy';
  if (configured === 'agy') return 'agy';
  if (config?.geminiApiKey) return 'api';
  return 'agy';
}

export async function callGeminiApi({ system = '', prompt = '', imageFiles = [], imageBuffers = [], json = false, maxTokens = 1024, signal }, config, fetchImpl = fetch) {
  if (!config?.geminiApiKey) throw new Error('GEMINI_API_KEY is not configured');
  const base = (config.geminiApiBase || 'https://generativelanguage.googleapis.com/v1beta').replace(/\/+$/, '');
  const model = config.auxModel || 'gemini-2.5-flash-lite';
  const parts = [];
  if (prompt) parts.push({ text: prompt });
  let totalBytes = 0;
  for (const file of imageFiles) {
    const bytes = await readFile(file);
    totalBytes += bytes.length;
    if (totalBytes > MAX_IMAGE_BYTES) throw new Error('Image exceeds auxiliary input limit');
    parts.push({ inlineData: { mimeType: detectMimeType(bytes), data: bytes.toString('base64') } });
  }
  for (const item of imageBuffers) {
    const buffer = Buffer.isBuffer(item.data) ? item.data : Buffer.from(item.data, 'base64');
    totalBytes += buffer.length;
    if (totalBytes > MAX_IMAGE_BYTES) throw new Error('Image exceeds auxiliary input limit');
    parts.push({ inlineData: { mimeType: item.mimeType || 'image/jpeg', data: buffer.toString('base64') } });
  }
  const body = {
    ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
    contents: [{ role: 'user', parts }],
    generationConfig: {
      maxOutputTokens: maxTokens,
      ...(json ? { responseMimeType: 'application/json' } : {}),
    },
  };
  const response = await fetchImpl(`${base}/models/${encodeURIComponent(model)}:generateContent`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': config.geminiApiKey,
    },
    body: JSON.stringify(body),
    signal,
  });
  if (!response.ok) throw new Error(`Gemini API request failed (${response.status})`);
  const data = await response.json();
  const text = (data?.candidates?.[0]?.content?.parts || [])
    .map(part => typeof part?.text === 'string' ? part.text : '')
    .join('')
    .trim();
  if (!text) throw new Error('Gemini API returned empty response');
  return text;
}

export async function runAuxText({ system = '', prompt = '', imageFiles = [], imageBuffers = [], json = false, maxTokens = 1024, signal }, config, { runAgy = runAgyText, fetchImpl = fetch } = {}) {
  const backend = resolveAuxBackend(config);
  if (backend === 'api') {
    return callGeminiApi({ system, prompt, imageFiles, imageBuffers, json, maxTokens, signal }, config, fetchImpl);
  }

  let tempDir;
  try {
    const images = [...imageFiles];
    if (imageBuffers.length) {
      await mkdir(config.cache, { recursive: true });
      tempDir = await mkdtemp(path.join(config.cache, 'aux-img-'));
      for (const [index, item] of imageBuffers.entries()) {
        const mimeType = item.mimeType || 'image/jpeg';
        const ext = MIME_EXT[mimeType] || 'jpg';
        const buffer = Buffer.isBuffer(item.data) ? item.data : Buffer.from(item.data, 'base64');
        const file = path.join(tempDir, `img-${index}.${ext}`);
        await writeFile(file, buffer);
        images.push(file);
      }
    }
    const instructions = json
      ? `${system}\n\n只输出合法 JSON，不要包含 Markdown 代码块或额外解释。`.trim()
      : system;
    return await runAgy({ instructions, prompt, images, tools: {}, signal }, { ...config, maxTurnMs: Math.min(config.maxTurnMs ?? 45000, 45000) });
  } finally {
    if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}
