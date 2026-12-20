import { mkdir, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

const KEY = /^[\w-]{1,100}$/;
export const newsRoot = config => path.join(config.root, 'skills/timely-search');
export function newsExpiry(now) {
  const local = new Date(now + 8 * 3600000);
  let noon = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate(), 4);
  if (noon <= now) noon += 86400000;
  return noon;
}
async function json(file, fallback = null) {
  try { return JSON.parse(await readFile(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT' || error instanceof SyntaxError) return fallback; throw error; }
}
async function save(config, file, value) {
  const cache = path.join(newsRoot(config), '.cache');
  await mkdir(cache, { recursive: true }); await mkdir(path.dirname(file), { recursive: true });
  const temporary = path.join(cache, `${randomUUID()}.tmp`);
  try { await writeFile(temporary, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 }); await rename(temporary, file); }
  finally { await rm(temporary, { force: true }); }
}
function reportFile(config, id) {
  if (!KEY.test(id)) throw new Error('Invalid news report ID');
  return path.join(newsRoot(config), '.cache', id, 'report.json');
}
function sourceUrl(value) {
  const url = new URL(value);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || value.length > 4096) throw new Error('Invalid news source URL');
  return value;
}

const coded = (code, message) => Object.assign(new Error(message), { code });

// Source IDs are supplied to the existing summary call; no second model call guesses the mapping.
export function parseNewsReport(raw, articles) {
  if (typeof raw !== 'string' || !raw.startsWith('Timely Search')) throw coded('NEWS_REPORT_HEADER', 'Invalid news report');
  const sources = articles.map((item, i) => ({ id: `a${i + 1}`, title: item.title, url: sourceUrl(item.url), file: item.file }));
  const blocks = [...raw.matchAll(/^(\d+)[.、．]\s*([\s\S]*?)(?=^\d+[.、．]\s*|$(?![\s\S]))/gm)];
  const items = blocks.map((match, i) => {
    if (Number(match[1]) !== i + 1) throw coded('NEWS_REPORT_NUMBERING', 'News items must be consecutively numbered');
    const markers = [...match[2].matchAll(/〔来源[:：]([^〕]+)〕/g)];
    if (markers.length !== 1) throw coded('NEWS_REPORT_SOURCE_MARKER', 'Every news item requires exactly one source marker');
    const refs = [...new Set(markers[0][1].split(',').map(x => x.trim()))];
    if (!refs.length || refs.length > 20) throw coded('NEWS_REPORT_SOURCE_REFS', 'Invalid news source references');
    const ids = refs.map(ref => {
      const existing = sources.find(source => source.id === ref || source.url === ref);
      if (existing) return existing.id;
      sourceUrl(ref);
      const source = { id: `link${sources.length + 1}`, title: '补充检索来源（仅保存链接，未归档全文）', url: ref };
      sources.push(source); return source.id;
    });
    const summary = match[2].replace(markers[0][0], '').trim();
    if (!summary) throw coded('NEWS_REPORT_EMPTY_SUMMARY', 'Empty news summary');
    return { number: i + 1, summary, sources: ids };
  });
  const report = raw.replace(/〔来源[:：][^〕]+〕/g, '').trim();
  if (report.includes('〔来源') || [...raw.matchAll(/〔来源[:：][^〕]+〕/g)].length !== items.length || !items.length && sources.length) throw coded('NEWS_REPORT_MAPPING', 'Missing news item mapping');
  return { report, items, sources };
}

export async function storeNewsReport(config, id, parsed, now = Date.now()) {
  const archive = { id, createdAt: now, expiresAt: newsExpiry(now), ...parsed };
  await save(config, path.join(newsRoot(config), 'docs', id, 'report.json'), { text: parsed.report });
  await save(config, reportFile(config, id), archive);
  return archive;
}
export async function publishNewsReport(config, prepared, parts, messageIds = [], now = Date.now()) {
  if (!prepared.archive) return; // Test fixtures and reports predating this feature have no archive.
  const archive = await json(reportFile(config, prepared.archive.id));
  if (!archive || archive.expiresAt <= now) throw new Error('News report expired before delivery was indexed');
  archive.deliveredAt = now;
  archive.parts = parts.map((text, index) => ({ index, text, ...(messageIds[index] !== undefined ? { messageId: String(messageIds[index]) } : {}) }));
  await save(config, reportFile(config, archive.id), archive);
}
async function activeReports(config, now) {
  const docs = path.join(newsRoot(config), '.cache');
  const dirs = await readdir(docs, { withFileTypes: true }).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
  const reports = [];
  for (const dir of dirs) {
    if (!dir.isDirectory() || !KEY.test(dir.name)) continue;
    const archive = await json(reportFile(config, dir.name));
    if (archive?.id === dir.name && archive.deliveredAt <= now && archive.expiresAt === newsExpiry(archive.createdAt)
      && archive.createdAt <= archive.deliveredAt && archive.expiresAt > now && Array.isArray(archive.parts) && Array.isArray(archive.items) && Array.isArray(archive.sources)) reports.push(archive);
  }
  return reports.sort((a, b) => a.deliveredAt - b.deliveredAt).slice(-2);
}
const metadata = source => ({ id: source.id, title: source.title, url: source.url, archived: Boolean(source.file) });

export async function newsContext(config, history, now = Date.now()) {
  const reports = await activeReports(config, now);
  if (!reports.length) return undefined;
  const focus = await json(path.join(newsRoot(config), '.cache/news-focus.json'));
  return {
    reports: reports.map(report => ({ id: report.id, sentAt: new Date(report.deliveredAt).toISOString(), expiresAt: new Date(report.expiresAt).toISOString(),
      itemCount: report.items.length,
      messages: report.parts.map(({ index, messageId }) => ({ part: index, messageId })),
      missingParts: report.parts.filter(part => !history.some(row => row.role === 'assistant' && row.text === part.text
        && (!row.news || row.news.reportId === report.id && row.news.part === part.index))).map(part => ({ part: part.index, text: part.text })),
    })),
    ...(focus && reports.some(report => report.id === focus.reportId && report.expiresAt === focus.expiresAt) ? { current: focus } : {}),
  };
}

export function createNewsAccess(config, { now = Date.now } = {}) {
  const grants = new Map();
  return {
    bind(sessionId, message, { automated = false, signal } = {}) {
      if (automated || !['qq', 'wechat'].includes(message.channel) || message.kind !== 'private' || String(message.userId) !== (message.channel === 'qq' ? config.ownerQQ : config.ownerWechat)) return () => {};
      if (grants.has(sessionId)) throw new Error('News turn already bound');
      const grant = { signal, remaining: 24000, quotedMessageId: message.quotedMessageId };
      grants.set(sessionId, grant);
      return () => { if (grants.get(sessionId) === grant) grants.delete(sessionId); };
    },
    async request({ sessionId, args }) {
      const grant = grants.get(sessionId);
      if (!grant || grant.signal?.aborted) throw new Error('News access requires a live owner private turn');
      if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).some(key => !['action', 'report', 'item', 'article', 'query', 'start', 'offset'].includes(key))
        || !['list', 'search', 'sources', 'read'].includes(args.action)) throw new Error('Invalid news request');
      const reports = await activeReports(config, now());
      if (grants.get(sessionId) !== grant) throw new Error('News turn has ended');
      grant.signal?.throwIfAborted();
      if (args.action === 'list') return { reports: reports.map(report => ({ id: report.id, sentAt: report.deliveredAt, expiresAt: report.expiresAt, items: report.items })) };
      if (args.action === 'search') {
        if (typeof args.query !== 'string' || !args.query.trim() || args.query.length > 200) throw new Error('Invalid news query');
        const query = args.query.trim().toLocaleLowerCase();
        return { matches: reports.flatMap(report => report.items.filter(item => [item.summary, ...item.sources.map(id => report.sources.find(source => source.id === id)?.title || '')]
          .some(text => text.toLocaleLowerCase().includes(query))).map(item => ({ report: report.id, ...item }))).slice(0, 20) };
      }
      const focusFile = path.join(newsRoot(config), '.cache/news-focus.json');
      const focus = await json(focusFile);
      const quotedReport = grant.quotedMessageId && reports.find(report => report.parts.some(part => part.messageId === grant.quotedMessageId));
      const report = reports.find(report => report.id === (args.report || quotedReport?.id || focus?.reportId)) || (!args.report ? reports.at(-1) : undefined);
      if (!report) throw new Error('News report unavailable or expired; use web search if needed');
      const item = args.item === undefined ? undefined : report.items.find(item => item.number === args.item);
      if (args.item !== undefined && !item) throw new Error('Unknown news item');
      const sources = item ? report.sources.filter(source => item.sources.includes(source.id)) : report.sources;
      const remember = async ids => {
        if (grants.get(sessionId) !== grant) throw new Error('News turn has ended');
        grant.signal?.throwIfAborted();
        if (now() >= report.expiresAt) throw new Error('News expired while reading');
        await save(config, focusFile, { reportId: report.id, articles: ids, expiresAt: report.expiresAt });
      };
      if (args.action === 'sources') {
        await remember(sources.map(source => source.id));
        return { report: report.id, ...(item ? { item } : {}), sources: sources.map(metadata) };
      }
      const articleId = args.article || (item?.sources.length === 1 ? item.sources[0] : !item && focus?.reportId === report.id && focus.articles.length === 1 ? focus.articles[0] : undefined);
      const source = sources.find(source => source.id === articleId);
      if (!source) throw new Error('Select an article ID from sources first');
      if (!source.file) {
        await remember([source.id]);
        return { report: report.id, ...metadata(source), note: 'Only the source link was saved; fetch the page before discussing details.' };
      }
      const directory = await realpath(path.join(newsRoot(config), 'docs', report.id));
      const file = await realpath(source.file);
      if (!file.startsWith(directory + path.sep) || !(await stat(file)).isFile()) throw new Error('News article outside its report directory');
      const article = await json(file);
      if (typeof article?.content !== 'string') throw new Error('News body unavailable');
      const paragraphs = article.content.split(/\r?\n+/).filter(text => text.trim());
      let start = args.start ?? 1, offset = args.offset ?? 0;
      const from = { start, offset };
      if (!Number.isInteger(start) || start < 1 || start > paragraphs.length || !Number.isInteger(offset) || offset < 0 || offset >= paragraphs[start - 1].length) throw new Error('Invalid paragraph position');
      if (grant.remaining <= 0) throw new Error('This turn has read 24000 characters; continue next turn');
      let budget = Math.min(12000, grant.remaining), used = 0;
      const output = [];
      while (start <= paragraphs.length && budget > 0) {
        const content = paragraphs[start - 1].slice(offset, offset + budget);
        output.push({ number: start, offset, text: content }); used += content.length; budget -= content.length; offset += content.length;
        if (offset === paragraphs[start - 1].length) { start++; offset = 0; }
      }
      grant.remaining -= used;
      await remember([source.id]);
      return { report: report.id, ...metadata(source), totalParagraphs: paragraphs.length, paragraphs: output,
        from, complete: from.start === 1 && from.offset === 0 && start > paragraphs.length,
        next: start <= paragraphs.length ? { start, offset } : null, remainingThisTurn: grant.remaining };
    },
  };
}
