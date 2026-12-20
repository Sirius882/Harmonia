import { randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { readJson } from './store.mjs';
import { bilibotAsset } from './bilibili-ai-bot.mjs';
import { consoleLogs, consoleOverview, consoleSchedules } from './console-data.mjs';
import { MAX_STICKER_BYTES } from './stickers.mjs';
import { normalizeHostPath } from './local-files.mjs';

const assets = new Map([
  ['/console', ['index.html', 'text/html; charset=utf-8']],
  ['/plugins', ['index.html', 'text/html; charset=utf-8']],
  ['/plugins/style.css', ['style.css', 'text/css; charset=utf-8']],
  ['/plugins/index.js', ['index.js', 'text/javascript; charset=utf-8']],
]);

export async function createPluginAdmin(config, { wake, livingMemory, memoryForget, stickers, bilibot, privateContacts, qqFriends, qqGroups, moderationSettings, groupReplySettings, topicSettings, topicManager, runtimeStatus = () => ({}) }) {
  let cachedGroups = new Map(), lastQQOnline = false;
  const readGroupRoster = async () => {
    const roster = await qqGroups?.().catch(() => null);
    if (roster) cachedGroups = roster;
    lastQQOnline = Boolean(roster);
    return { roster: roster || cachedGroups, qqOnline: lastQQOnline };
  };
  const tokenFile = path.join(config.root, 'runtime/plugin-admin.token');
  await mkdir(path.dirname(tokenFile), { recursive: true });
  await writeFile(tokenFile, randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 }).catch(error => {
    if (error.code !== 'EEXIST') throw error;
  });
  const token = (await readFile(tokenFile, 'utf8')).trim();
  if (!/^[0-9a-f]{64}$/.test(token)) throw new Error('Invalid plugin management token');
  const expected = Buffer.from(`Bearer ${token}`);
  const host = `127.0.0.1:${config.port}`;
  return async (req, res) => {
    const pathname = req.url?.split('?')[0];
    const nativeBili = pathname?.startsWith('/plugins/bilibot/');
    if (!assets.has(pathname) && !nativeBili && !pathname?.startsWith('/plugins/api/')) return false;
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob:; connect-src 'self'; frame-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const send = (status, value) => { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(value)); return true; };
    if (req.headers.host !== host || req.headers.origin && req.headers.origin !== `http://${host}`) return send(403, { error: '请从本机打开管理入口。' });
    const asset = assets.get(pathname);
    if (asset && req.method === 'GET') {
      try {
        const bytes = await readFile(path.join(config.root, 'admin', asset[0]));
        res.writeHead(200, { 'Content-Type': asset[1] }); res.end(bytes); return true;
      } catch { return send(503, { error: '管理页面文件不可用。' }); }
    }
    if (nativeBili && req.method === 'GET' && bilibot) {
      const asset = await bilibotAsset(config.root, bilibot.vendor, pathname).catch(() => null);
      if (!asset) return send(404, { error: '入口不存在。' });
      res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https://*.hdslb.com; connect-src 'self'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'");
      res.writeHead(200, { 'Content-Type': asset.type }); res.end(asset.bytes); return true;
    }
    const actual = Buffer.from(req.headers.authorization || '');
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return send(401, { error: '请用项目中的管理启动文件打开。' });
    try {
      const route = pathname.match(/^\/plugins\/api\/bilibot(?:\/([a-z/-]+))?$/);
      if (route) {
        if (route[1] === 'harmonia/tick' || route[1]?.startsWith('memory/') && route[1] !== 'memory/stats') {
          return send(404, { status: 'error', message: '请在 LivingMemory 面板管理长期记忆。' });
        }
        if (!bilibot) return send(503, { status: 'error', message: 'B站 AI Bot 未安装或暂不可用。' });
        if (!['GET', 'POST'].includes(req.method)) return send(405, { status: 'error', message: '请求方式不支持。' });
        if (req.method === 'POST' && req.headers.origin !== `http://${host}`) return send(403, { status: 'error', message: '请在本机控制台设置。' });
        const query = Object.fromEntries(new URL(req.url, `http://${host}`).searchParams);
        const chunks = [];
        let size = 0;
        if (req.method === 'POST') for await (const chunk of req) {
          size += chunk.length;
          if (size > 262144) return send(413, { status: 'error', message: '设置内容过长。' });
          chunks.push(chunk);
        }
        const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
        const result = await bilibot.call(route[1] || 'harmonia/status', req.method, { query, body });
        return send(result.status, result.body);
      }
      if (req.method === 'GET' && pathname === '/plugins/api/overview') {
        const overview = await consoleOverview(config, runtimeStatus());
        return send(200, { ...overview,
          groupModeration: { enabled: moderationSettings?.enabled ?? (config.groupModerationEnabled !== false), writable: Boolean(moderationSettings) },
          ...(memoryForget ? { memoryForget: { ...memoryForget.summary(), writable: true } } : {}),
          ...(groupReplySettings ? { groupReply: { ...groupReplySettings.summary(), writable: true } } : {}) });
      }
      if (req.method === 'GET' && pathname === '/plugins/api/logs') {
        const source = new URL(req.url, `http://${host}`).searchParams.get('source') || 'deliveries';
        const logs = await consoleLogs(config, source);
        return logs ? send(200, logs) : send(400, { error: '未知日志来源。' });
      }
      if (req.method === 'GET' && pathname === '/plugins/api/schedules') return send(200, await consoleSchedules(config));
      if (req.method === 'GET' && pathname === '/plugins/api/wake') {
        if (!wake) return send(503, { error: '自主醒来服务不可用。' });
        const [settings, state, receipts] = await Promise.all([wake.options(),
          readJson(path.join(config.root, 'runtime/wake-state.json'), {}), readJson(path.join(config.root, 'runtime/receipts.json'), {})]);
        const runs = state.runs?.slice(-40).reverse().map(run => {
          const { at, origin, state, reason, reserved } = run;
          const receipt = receipts[`qq:${origin.kind}:${origin.groupId || origin.userId}:schedule-${run.runId}`];
          const historicReason = state === 'blocked' ? receipt?.review : [receipt?.failedStage, receipt?.errorCode].filter(Boolean).join('/');
          const target = origin.kind === 'private' && String(origin.userId) !== config.ownerQQ ? 'friend' : origin.kind;
          return { at, target, state, reason: reason || historicReason, reserved };
        });
        return send(200, { settings, boredom: state.boredom, lastTickAt: state.lastTickAt, quota: state.quota, notebooks: state.notebooks, runs });
      }
      if (req.method === 'GET' && pathname === '/plugins/api/contacts') {
        if (!privateContacts) return send(503, { error: '私聊身份档案暂不可用。' });
        const roster = await qqFriends?.().catch(() => null);
        if (roster) await privateContacts.syncQQ(roster);
        return send(200, { contacts: await privateContacts.list(), qqOnline: Boolean(roster) });
      }
      if (req.method === 'GET' && pathname === '/plugins/api/memory') {
        if (!livingMemory) return send(503, { error: 'LivingMemory 服务不可用。' });
        const [status, memories, forgetInfo] = await Promise.all([
          livingMemory.status(),
          livingMemory.list(),
          memoryForget ? memoryForget.inspect() : Promise.resolve(null),
        ]);
        return send(200, {
          status,
          memories,
          ...(forgetInfo ? {
            autoForget: forgetInfo.settings,
            forgetState: forgetInfo.state,
            forgetMeta: forgetInfo.meta,
          } : {}),
        });
      }
      if (req.method === 'GET' && pathname === '/plugins/api/stickers') {
        if (!stickers) return send(503, { error: '表情包管理器不可用。' });
        return send(200, stickers.list());
      }
      if (req.method === 'GET' && pathname === '/plugins/api/topics') {
        if (!topicSettings && !topicManager) return send(503, { error: '话题管理服务不可用。' });
        const inspected = topicManager ? await topicManager.inspect() : { groups: [], privates: [] };
        return send(200, { settings: topicSettings?.get() || inspected.settings, groups: inspected.groups, privates: inspected.privates || [] });
      }
      if (req.method === 'GET' && pathname === '/plugins/api/group-reply') {
        if (!groupReplySettings) return send(503, { error: '群聊接话概率设置暂不可用。' });
        const { roster, qqOnline } = await readGroupRoster();
        return send(200, { ...groupReplySettings.inspect(roster), qqOnline });
      }
      const preview = pathname.match(/^\/plugins\/api\/stickers\/image\/([1-9]\d{0,14})$/);
      if (req.method === 'GET' && preview && stickers) {
        const bytes = await stickers.preview(Number(preview[1]));
        if (!bytes) return send(404, { error: '表情包已移除。' });
        res.writeHead(200, { 'Content-Type': 'image/png' }); res.end(bytes); return true;
      }
      if (req.method !== 'POST') return send(404, { error: '入口不存在。' });
      const isMemory = pathname === '/plugins/api/memory' && Boolean(livingMemory);
      const isStickers = pathname === '/plugins/api/stickers' && Boolean(stickers);
      const maxBody = isMemory ? Infinity : isStickers ? 12 * 1024 * 1024 : 65536;
      let size = 0;
      const chunks = [];
      for await (const chunk of req) {
        size += chunk.length;
        if (size > maxBody) return send(413, { error: '内容过长。' });
        chunks.push(chunk);
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (!body || typeof body !== 'object' || Array.isArray(body)) return send(400, { error: '内容无效。' });
      if (pathname === '/plugins/api/overview/group-moderation') {
        if (req.headers.origin !== `http://${host}`) return send(403, { error: '请在本机控制台切换群聊内容审核。' });
        if (!moderationSettings) return send(503, { error: '群聊审核设置暂不可用。' });
        if (typeof body.enabled !== 'boolean') return send(400, { error: '群聊审核开关状态无效。' });
        return send(200, await moderationSettings.configure(body.enabled));
      }
      if (pathname === '/plugins/api/overview/memory-forget') {
        if (req.headers.origin !== `http://${host}`) return send(403, { error: '请在本机控制台切换记忆自动遗忘。' });
        if (!memoryForget) return send(503, { error: '记忆自动遗忘设置暂不可用。' });
        if (typeof body.enabled !== 'boolean') return send(400, { error: '记忆自动遗忘开关状态无效。' });
        await memoryForget.configure({ enabled: body.enabled });
        return send(200, { ...memoryForget.summary(), writable: true });
      }
      if (pathname === '/plugins/api/contacts') {
        if (req.headers.origin !== `http://${host}`) return send(403, { error: '请在本机控制台编辑私聊身份。' });
        if (!privateContacts) return send(503, { error: '私聊身份档案暂不可用。' });
        const result = await privateContacts.update(body);
        if (result === 'saved') return send(200, { contacts: await privateContacts.list() });
        if (result === 'changed') return send(409, { error: '这份身份档案已修改，请关闭编辑并刷新后再试。' });
        if (result === 'missing') return send(404, { error: '找不到该私聊。' });
        return send(400, { error: '身份档案内容无效。' });
      }
      if (pathname === '/plugins/api/wake' && wake) return send(200, { settings: await wake.configure(body) });
      if (pathname === '/plugins/api/topics') {
        if (req.headers.origin !== `http://${host}`) return send(403, { error: '请在本机控制台设置话题管理。' });
        if (body.action === 'clear') {
          if (!topicManager) return send(503, { error: '话题管理服务不可用。' });
          let scope = '';
          if (body.scope !== undefined) {
            const candidate = String(body.scope || '');
            if (!/^(?:owner-private|(?:qq|wechat)-private-[0-9a-f]+|qq-group-\d{5,12})$/.test(candidate)) {
              return send(400, { error: '会话范围无效。' });
            }
            scope = candidate;
          } else {
            if (!/^\d{5,12}$/.test(String(body.groupId || ''))) return send(400, { error: '群号格式无效。' });
            scope = `qq-group-${body.groupId}`;
          }
          await topicManager.clear(scope);
          const inspected = await topicManager.inspect();
          return send(200, { settings: topicSettings?.get() || inspected.settings, groups: inspected.groups, privates: inspected.privates || [] });
        }
        if (!topicSettings) return send(503, { error: '话题设置暂不可用。' });
        return send(200, { settings: await topicSettings.configure(body) });
      }
      if (pathname === '/plugins/api/group-reply') {
        if (req.headers.origin !== `http://${host}`) return send(403, { error: '请在本机控制台设置群聊接话概率。' });
        if (!groupReplySettings) return send(503, { error: '群聊接话概率设置暂不可用。' });
        if (body.action === 'defaults') {
          const patch = { ...body };
          delete patch.action;
          await groupReplySettings.configureDefaults(patch);
        } else if (body.action === 'group') {
          const { groupId, ...patch } = body;
          delete patch.action;
          await groupReplySettings.configureGroup(String(groupId || ''), patch);
        } else if (body.action === 'groups') {
          await groupReplySettings.configureGroups(body.groups);
        } else {
          return send(400, { error: '群聊接话设置操作无效。' });
        }
        return send(200, { ...groupReplySettings.inspect(cachedGroups), qqOnline: lastQQOnline });
      }
      if (pathname === '/plugins/api/stickers' && stickers) {
        if (body.action === 'configure' && typeof body.collect === 'boolean' && typeof body.send === 'boolean') {
          stickers.configure({ collect: body.collect, send: body.send });
          return send(200, { ok: true });
        }
        if (body.action === 'update' && Number.isSafeInteger(body.id) && body.id > 0) {
          const updated = stickers.update(body.id, { caption: body.caption, tags: body.tags, whitelist: body.whitelist });
          return updated ? send(200, { ok: true, row: updated }) : send(404, { error: '未找到这张表情。' });
        }
        if (body.action === 'whitelist' && Number.isSafeInteger(body.id) && body.id > 0 && typeof body.whitelist === 'boolean') {
          const updated = stickers.whitelist(body.id, body.whitelist);
          return updated ? send(200, { ok: true, row: updated }) : send(404, { error: '未找到这张表情。' });
        }
        if (body.action === 'add') {
          let bytes;
          if (typeof body.dataBase64 === 'string' && body.dataBase64.trim()) {
            const cleanB64 = body.dataBase64.trim().replace(/^data:[^;]+;base64,/, '');
            bytes = Buffer.from(cleanB64, 'base64');
            if (!bytes.length || bytes.length > MAX_STICKER_BYTES) throw Error('Invalid sticker size');
          } else if (typeof body.filePath === 'string' && body.filePath.trim()) {
            const resolved = normalizeHostPath(body.filePath, config);
            if (!resolved) return send(400, { error: '表情文件路径无效。' });
            const info = await stat(resolved).catch(() => null);
            if (!info?.isFile() || !info.size || info.size > MAX_STICKER_BYTES) throw Error('Invalid sticker size');
            bytes = await readFile(resolved);
          } else {
            return send(400, { error: '请提供图片文件或数据。' });
          }
          const result = await stickers.add(bytes, {
            caption: body.caption,
            tags: body.tags,
            whitelist: body.whitelist === true,
            source: typeof body.source === 'string' ? body.source : 'manual',
            autoClassify: body.autoClassify !== false,
          });
          return send(200, { ok: true, ...result });
        }
        if (body.action === 'block' && Number.isSafeInteger(body.id) && body.id > 0) {
          return await stickers.block(body.id) ? send(200, { ok: true }) : send(404, { error: '未找到这张表情。' });
        }
        return send(400, { error: '表情包操作无效。' });
      }
      if (isMemory) {
        const { action, id, text, expected, done, tier, collection, settings } = body;
        if (action === 'configure-forget') {
          if (req.headers.origin !== `http://${host}`) return send(403, { error: '请在本机控制台设置记忆自动遗忘。' });
          if (!memoryForget) return send(503, { error: '记忆自动遗忘设置暂不可用。' });
          if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return send(400, { error: '自动遗忘配置无效。' });
          const updated = await memoryForget.configure(settings);
          return send(200, { ok: true, autoForget: updated });
        }
        if (action === 'run-forget') {
          if (req.headers.origin !== `http://${host}`) return send(403, { error: '请在本机控制台执行记忆清理。' });
          if (!memoryForget) return send(503, { error: '记忆自动遗忘设置暂不可用。' });
          const result = await memoryForget.run({ force: true, trigger: 'manual' });
          return send(200, { ok: true, result });
        }
        const at = new Date().toISOString(), source = { channel: 'local-admin', kind: 'manual' };
        const validText = value => typeof value === 'string' && value.trim().length > 0;
        const validTier = tier === undefined || ['ephemeral', 'normal', 'core'].includes(tier);
        if (!validTier) return send(400, { error: '记忆分层设置无效。' });
        const changes = { source, at };
        if (action === 'add' && validText(text) && ['facts', 'todos'].includes(collection)) {
          changes[collection] = [{ text: text.trim(), source, at,
            ...(collection === 'facts' && tier && tier !== 'normal' ? { tier } : {}),
            ...(collection === 'todos' ? { done: false } : {}) }];
        } else if (['edit', 'forget'].includes(action) && Number.isSafeInteger(id) && id > 0 && typeof expected === 'string'
          && (action === 'forget' || validText(text) && (done === undefined || typeof done === 'boolean'))) {
          changes.edits = [{ id, expected, text: action === 'forget' ? '' : text.trim(),
            ...(action === 'edit' && tier !== undefined ? { tier } : {}),
            ...(action === 'edit' && done !== undefined ? { done } : {}) }];
        } else return send(400, { error: '记忆编号或正文无效。' });
        if (!await livingMemory.apply(changes)) return send(409, { error: '这条记忆已变更。请刷新后再处理。' });
        return send(200, { ok: true });
      }
      return send(404, { error: '入口不存在或插件未启用。' });
    } catch (error) {
      if (error.code === 'STICKER_REJECTED') return send(422, { error: '图片未通过表情包自动筛选，请填写说明后重试。' });
      if (error.message === 'Invalid group reply allowlist') return send(400, { error: '该群不在白名单中。' });
      if (error.message === 'Invalid sticker caption') return send(400, { error: '表情说明不能为空，且最多 220 个字符。' });
      if (error.message === 'Invalid sticker tags') return send(400, { error: '表情标签最多 12 个，且每个不超过 22 个字符。' });
      if (error.message === 'Invalid sticker size' || error.message === 'Unsupported sticker') return send(400, { error: '表情图片格式不支持或体积超过 8 MiB。' });
      if (error instanceof SyntaxError || /^Invalid (?:wake|group topic|group reply|sticker|memory forget) /.test(error.message)) return send(400, { error: '配置参数无效。' });
      return send(503, { error: '插件数据暂时不可用。请稍后刷新。' });
    }
  };
}
