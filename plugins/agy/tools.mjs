import { existsSync } from 'node:fs';
import path from 'node:path';
import { readdir, readFile } from 'node:fs/promises';
import { runLocalFiles } from '../../lib/local-files.mjs';
import { createWebTools } from '../../lib/web-tools.mjs';
import { BILI_WATCH_PARAMETERS, createBiliWatch } from '../../lib/bili-watch.mjs';

const text = { type: 'string' }, number = { type: 'number' };
const choices = (...values) => ({ ...text, enum: values });
const make = (name, description, properties, required, run) => ({
  spec: { name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false } }, run,
});

export const ALL_HARMONIA_TOOL_NAMES = [
  'web_search',
  'web_fetch',
  'bili_watch',
  'skill',
  'harmonia_schedule',
  'news_read',
  'autonomy',
  'local_files',
];

export async function createAgyTools(config, { schedules, news, wake, getBilibot } = {}) {
  const web = createWebTools(config);
  const { readBili, inspectBili } = createBiliWatch(config);
  const skillRoot = path.join(config.root, 'skills/chat');
  const skillNames = existsSync(skillRoot)
    ? (await readdir(skillRoot, { withFileTypes: true })).filter(entry => entry.isDirectory() && /^[a-z0-9-]+$/.test(entry.name)).map(entry => entry.name)
    : [];

  const readOnly = [
    make('web_search', '搜索公开网页，返回来源和摘要。', { query: text, maxResults: number }, ['query'], async ({ query, maxResults }, { signal }) => {
      return web.search({ query, maxResults }, signal);
    }),
    make('web_fetch', '读取指定公开网页正文。', { url: text }, ['url'], async ({ url }, { signal }) => {
      const result = await web.fetch({ url }, signal);
      return { url: result.url, text: result.body?.content, truncated: result.truncated };
    }),
    make('bili_watch', '只读 B 站。必填 command（view/peek/asr/frames/search/text/sub/comments/danmaku/hot/ocr/sheet/substrip/bangumi-*/watch-history 等）；读取视频传 bv（不是 bvid）；search 传 keyword；看最近 B 站记录用 command="watch-history"（可选 keyword、head）；无字幕或需全文时用 command="text" 或 "asr" 并传 full:true；frames 用 at 返回采样画面路径（返回画面文件路径时请调用 read_file 查看高清图片）。复杂选项先读 bili-watch 技能。', BILI_WATCH_PARAMETERS, ['command'], async (args, turn) => {
      if (args.command === 'watch-history') {
        const bilibot = getBilibot?.();
        if (!bilibot?.watchHistory) return [{ type: 'text', text: 'B站 AI Bot 观看记录当前不可用。' }];
        const items = await bilibot.watchHistory({ query: args.keyword || '', limit: args.head || 15 }).catch(() => null);
        if (!items) return [{ type: 'text', text: 'B站 AI Bot 观看记录读取失败。' }];
        if (!items.length) return [{ type: 'text', text: args.keyword ? `B站观看记录中没有匹配「${args.keyword}」的内容。` : '目前还没有 B 站插件观看记录。' }];
        const lines = items.map((item, idx) => {
          const bv = item?.bili?.bvid ? ` [${item.bili.bvid}]` : '';
          return `${idx + 1}.${bv} ${item.text || ''}`.trim();
        });
        return [{ type: 'text', text: `B站插件观看记录（共 ${items.length} 条）：\n${lines.join('\n')}` }];
      }
      const blocked = wake?.filterBiliWatch?.(turn?.sessionId, args);
      if (blocked?.blocked) return [{ type: 'text', text: blocked.text }];
      const result = await readBili(args, turn?.signal);
      const rawText = `${result.ok === false ? '读取未完全成功。\n' : ''}${result.text}`;
      const body = result.ok === false ? rawText : (wake?.observeBiliWatch?.(turn?.sessionId, args, rawText) ?? rawText);
      if (turn?.allowImage && Array.isArray(result.files) && result.files.length) {
        const registered = [];
        for (const file of result.files) {
          if (await turn.allowImage(file)) registered.push(file);
        }
        if (registered.length) {
          const pathsText = registered.map((file, idx) => `图片${idx + 1}：${file}`).join('\n');
          return [{
            type: 'text',
            text: `${body}\n\n待查看高清画面文件（请直接调用 read_file 读取以下路径以查看画面，可并行调用多个 read_file）：\n${pathsText}`,
          }];
        }
      }
      return [{ type: 'text', text: body },
        ...(result.images || []).map(block => ({ type: 'image', mimeType: block.mediaType, data: block.data }))];
    }),
  ];
  if (skillNames.length) {
    readOnly.push(make('skill', '按需读取本项目的聊天技能用法。', { name: choices(...skillNames) }, ['name'], async ({ name }) => {
      if (!skillNames.includes(name)) throw Error('Invalid skill');
      return readFile(path.join(skillRoot, name, 'SKILL.md'), 'utf8');
    }));
  }

  const schedule = schedules && make('harmonia_schedule', '管理当前聊天将来的提醒。创建或修改前用 skill 读 scheduled-care。', {
    action: choices('create', 'list', 'update', 'cancel'), id: text, title: text, prompt: text,
    trigger: { type: 'object' }, maxRuns: number, expiresAt: text, skill: choices('timely-search'),
  }, ['action'], (args, turn) => schedules.request({ sessionId: turn.sessionId, requestId: turn.requestId, args }));
  const report = news && make('news_read', '读取本周期已投递给主人私聊的资讯。先 list 或 search，再用 sources/read。', {
    action: choices('list', 'search', 'sources', 'read'), report: text, item: number, article: text, query: text, start: number, offset: number,
  }, ['action'], (args, turn) => news.request({ sessionId: turn.sessionId, args }));
  const autonomyNames = { remember: 'autonomy_remember', done: 'autonomy_done', goal: 'autonomy_set_goal', diary: 'autonomy_diary' };
  const autonomy = wake && make('autonomy', '维护统一待办或当前聊天本子。remember 记待办，done 用唯一关键词完成待办，goal 设小目标，diary 记真实感想。', {
    action: choices(...Object.keys(autonomyNames)), text,
  }, ['action', 'text'], ({ action, text }, turn) => {
    if (!Object.hasOwn(autonomyNames, action)) throw Error('Unknown autonomy action');
    return wake.request({ sessionId: turn.sessionId, requestId: turn.requestId, args: { tool: autonomyNames[action], text } });
  });
  const localFiles = make('local_files', '查看或查找主人电脑上的本地目录与文件，确认存在且非空后可在回复末尾 harmonia 块的 files 写入完整路径作为 QQ 文件发出。', {
    action: choices('roots', 'list', 'search', 'stat', 'read'),
    path: text,
    query: text,
    sort: choices('mtime', 'name'),
    limit: number,
    maxDepth: number,
    offset: number,
  }, ['action'], args => runLocalFiles(args, config));

  return {
    select({ owner, kind, automated, autonomous, browse }) {
      const selected = autonomous && !browse ? [] : [...readOnly];
      if (!automated) selected.push(schedule);
      if (!automated && owner && kind === 'private') selected.push(report);
      if (!automated && owner) selected.push(localFiles);
      if (owner && (!automated || autonomous)) selected.push(autonomy);
      return Object.fromEntries(selected.filter(Boolean).map(tool => [tool.spec.name, tool]));
    },
    web,
    readBili,
    inspectBili,
    close: () => web.close(),
  };
}
