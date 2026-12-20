import { mkdir, open } from 'node:fs/promises';
import path from 'node:path';
import { readJson, writeJson } from './store.mjs';
import { recentHistory } from './history.mjs';

export function messageParts(text) {
  if (typeof text !== 'string' || !text.startsWith('Timely Search') || text.length > 28000) throw Object.assign(new Error('Invalid Timely Search report'), { code: 'NEWS_REPORT_INVALID' });
  const parts = []; let part = '';
  for (const line of text.split('\n')) {
    if (line.length > 3800) throw Object.assign(new Error('Report contains an oversized item'), { code: 'NEWS_REPORT_ITEM_TOO_LONG' });
    if (part.length + line.length + 1 > 3800) { parts.push(part.trim()); part = ''; }
    part += line + '\n';
  }
  if (part.trim()) parts.push(part.trim());
  if (!parts.length || parts.length > 8) throw Object.assign(new Error('Report outside delivery limits'), { code: 'NEWS_REPORT_LIMIT' });
  return parts;
}

export async function sendOwnerReport(config, requestId, report, request = fetch) {
  if (!/^[\w-]{1,100}$/.test(requestId) || !config.ownerQQ || config.qqEnabled === false) throw new Error('Invalid owner report request');
  const parts = messageParts(report), file = path.join(config.root, 'runtime/manual-deliveries', `${requestId}.json`);
  await mkdir(path.dirname(file), { recursive: true });
  let handle;
  try { handle = await open(file, 'wx'); }
  catch (error) { if (error.code !== 'EEXIST') throw error; return { ...await readJson(file, {}), repeated: true }; }
  const receipt = { state: 'reserved', at: new Date().toISOString(), deliveries: [] };
  try { await handle.writeFile(JSON.stringify(receipt)); } finally { await handle.close(); }
  const base = 'http://127.0.0.1:5099'; let login;
  const json = async (url, options) => {
    const response = await request(url, { ...options, signal: AbortSignal.timeout(20000) });
    if (!response.ok) throw new Error(`Bot control HTTP ${response.status}`);
    return response.json();
  };
  try {
    login = await json(`${base}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: config.env.SNOWLUMA_WEBUI_PASSWORD }) });
    if (!login.success) throw new Error('Bot control authentication failed');
    const invoke = async (action, params) => {
      const result = await json(`${base}/api/debug/invoke`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Snowluma-Token': login.token }, body: JSON.stringify({ uin: config.botQQ, action, params }) });
      if (result.status !== 'ok' || result.retcode !== 0) throw new Error('Bot action failed');
      return result.data;
    };
    if (String((await invoke('get_login_info', {})).user_id) !== config.botQQ) throw new Error('Bot account mismatch');
    receipt.state = 'processing'; await writeJson(file, receipt);
    for (const text of parts) {
      const sent = await invoke('send_private_msg', { user_id: Number(config.ownerQQ), message: [{ type: 'text', data: { text } }] });
      receipt.deliveries.push({ messageId: sent.message_id, acknowledgedAt: new Date().toISOString() });
      await writeJson(file, receipt);
    }
    receipt.state = 'completed'; await writeJson(file, receipt);
    const historyFile = path.join(config.root, 'runtime/sessions/owner-private.json');
    await writeJson(historyFile, recentHistory([...(await readJson(historyFile, [])), ...parts.map(text => ({ role: 'assistant', text, at: Date.now() }))], Date.now(), 0));
    receipt.historyUpdated = true; await writeJson(file, receipt);
  } catch {
    if (receipt.state !== 'completed') receipt.state = receipt.state === 'processing' ? 'failed-or-uncertain' : 'failed-before-send';
    await writeJson(file, receipt);
  } finally {
    if (login?.token) await request(`${base}/api/logout`, { method: 'POST', headers: { 'X-Snowluma-Token': login.token }, signal: AbortSignal.timeout(3000) }).catch(() => {});
  }
  return receipt;
}
