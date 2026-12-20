import { writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { readJson, memoryFile, EMPTY_MEMORY } from './store.mjs';
import { livingMemoryActive, exportLivingMemory } from './livingmemory.mjs';

const escape = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
export async function renderWakeNotebook(config, state) {
  const memory = livingMemoryActive(config.root) ? JSON.parse(exportLivingMemory(config.root)) : await readJson(memoryFile(config), EMPTY_MEMORY);
  const sections = Object.entries(state.notebooks).map(([scope, book]) => `<section><h2>${escape(scope === 'owner-private' ? '主人私聊' : scope.replace('qq-group-', '群 '))}</h2>
    <h3>今日目标</h3><p>${escape(book.goal?.date)}　${escape(book.goal?.text || '还没定')}</p>
    <h3>日记</h3>${book.diary?.length ? [...book.diary].reverse().map(row => `<article><time>${escape(new Date(row.at).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }))}</time><p>${escape(row.text)}</p></article>`).join('') : '<p class="muted">还没写</p>'}</section>`).join('');
  const file = path.join(config.root, 'runtime/wake-notebook.html');
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta http-equiv="refresh" content="30">
    <title>自主醒来 · 本子</title><style>body{max-width:850px;margin:32px auto;padding:0 20px;background:#f6f5f2;color:#292624;font:16px/1.7 "Microsoft YaHei",sans-serif}h1{font-size:26px}h2{font-size:20px}h3{font-size:15px;color:#75665e}section{background:white;padding:20px 26px;border-radius:14px;margin:20px 0}article{border-top:1px solid #eee}p{white-space:pre-wrap;overflow-wrap:anywhere}time,.muted{color:#857d75;font-size:13px}li{margin:8px 0}</style>
    <h1>自主醒来 · 本子</h1><p class="muted">仅保存在本机。北京时间 ${escape(new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }))} · 每30秒刷新<br>目标和日记不自动发送。统一待办仍以原有长期记忆为准。</p>
    <section><h2>统一未完成清单</h2><ul>${memory.todos.filter(row => !row.done).map(row => `<li>${escape(typeof row === 'string' ? row : row.text)}</li>`).join('') || '<li class="muted">空</li>'}</ul></section>
    ${sections || '<section><p class="muted">还没有目标或日记。</p></section>'}</html>`, 'utf8');
  return file;
}
