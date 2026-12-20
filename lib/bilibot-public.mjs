import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { ROOT } from './config.mjs';

const run = promisify(execFile);
export const bangumiCommands = ['bangumi-search', 'bangumi-detail', 'bangumi-timeline', 'bangumi-rank'];
export async function publicBilibot(args, signal, python) {
  if (!bangumiCommands.includes(args.command)) return { ok: false, text: '仅支持公开番剧读取。' };
  const raw = String((args.command === 'bangumi-search' ? args.keyword : args.command === 'bangumi-detail' ? args.bv : '') ?? '').trim();
  if (raw.length > 200) return { ok: false, text: '番剧查询参数过长。' };
  const target = args.command === 'bangumi-detail' ? raw.match(/^(?:https?:\/\/www\.bilibili\.com\/bangumi\/play\/)?((?:ss|ep)[1-9]\d{0,9})(?:[/?#]|$)/i)?.[1]?.toLowerCase() || '' : raw;
  try {
    const { stdout } = await run(python, ['-B', path.join(ROOT, 'scripts/bilibili-ai-bot-read.py'), args.command, target],
      { signal, timeout: 26000, maxBuffer: 512 * 1024, windowsHide: true, encoding: 'utf8' });
    const result = JSON.parse(stdout);
    if (typeof result.ok !== 'boolean' || typeof result.text !== 'string') throw Error('Invalid public BiliBot response');
    return result;
  } catch { return { ok: false, text: 'B站公开番剧查询失败。' }; }
}
