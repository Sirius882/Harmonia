import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { CACHE } from '../lib/config.mjs';
import { parseNewsReport, storeNewsReport, publishNewsReport, newsContext, newsExpiry, newsRoot, createNewsAccess } from '../lib/news-context.mjs';
import { contextFor, writeJson, readJson } from '../lib/store.mjs';
import { createRouter, buildPrompt } from '../brain/unified-router.mjs';
import { createQQ } from '../adapters/qq.mjs';
import { createScheduledDelivery } from '../lib/scheduled-delivery.mjs';

const owner = { channel: 'qq', kind: 'private', userId: '111111' };
async function fixture(t) {
  await mkdir(CACHE, { recursive: true });
  const root = await mkdtemp(path.join(CACHE, 'news-context-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const config = { root, ownerQQ: '111111', ownerWechat: 'wx-owner', botQQ: '222222', brain: 'agy',
    qqUsers: [], wechatUsers: [], groups: ['333333'], token: 'x'.repeat(64), port: 0 };
  let time = Date.parse('2026-11-12T00:00:00Z');
  const news = createNewsAccess(config, { now: () => time });
  const report = async (id = 'morning', content = 'BODY_ONLY_CANARY\n原文第二段', at = time) => {
    const file = path.join(newsRoot(config), 'docs', id, 'articles/source.json');
    await writeJson(file, { content });
    const archive = await storeNewsReport(config, id, parseNewsReport('Timely Search\n1. 黄金摘要。〔来源:a1〕\n2. AI摘要。〔来源:a1〕',
      [{ title: '黄金与AI标题', url: 'https://example.com/article', file }]), at);
    return { archive, report: archive.report };
  };
  return { config, news, report, now: () => time, time: value => { time = value; },
    call: args => news.request({ sessionId: 'live', args }) };
}

test('summary parser binds multiple sources, removes internal markers and rejects invented IDs', () => {
  const sources = [{ title: 'one', url: 'https://example.com/one', file: 'file1' }, { title: 'two', url: 'https://example.com/two', file: 'file2' }];
  const parsed = parseNewsReport('Timely Search\n1. 首条摘要。〔来源:a1,a2〕\n2. 补充摘要。〔来源:https://example.com/extra〕', sources);
  assert.deepEqual(parsed.items[0].sources, ['a1', 'a2']);
  assert.equal(parsed.sources[2].url, 'https://example.com/extra');
  assert.doesNotMatch(parsed.report, /〔来源/);
  for (const report of ['Timely Search\n1.无来源', 'Timely Search\n2.错号〔来源:a1〕', 'Timely Search\n1.假ID〔来源:a999〕',
    'Timely Search\n1.危险链接〔来源:file:///private〕', 'Timely Search\n1.重复标记〔来源:a1〕〔来源:a2〕']) assert.throws(() => parseNewsReport(report, sources));
});

test('unconfirmed reports stay hidden; only evicted bubbles are supplemented outside ordinary history', async t => {
  const f = await fixture(t), prepared = await f.report();
  assert.equal(await newsContext(f.config, [], f.now()), undefined);
  const parts = ['Timely Search\n1. 黄金摘要。', '2. AI摘要。'];
  await publishNewsReport(f.config, prepared, parts, ['101', '102'], f.now());
  const index = await newsContext(f.config, [{ role: 'assistant', text: parts[0] }], f.now());
  assert.deepEqual(index.reports[0].missingParts, [{ part: 1, text: parts[1] }]);
  assert.equal(index.reports[0].messages[0].messageId, '101');
  assert.doesNotMatch(JSON.stringify(index), /BODY_ONLY_CANARY|example\.com/);
  assert.equal((await newsContext(f.config, [], f.now())).reports[0].missingParts.length, 2);
  const context = { scope: 'owner-private', memory: {}, history: [], news: index };
  const payload = buildPrompt('', { text: '展开第二条' }, context, 'OWNER', 'agy');
  assert.match(payload, /2\. AI摘要/);
  assert.match(payload, /展开第二条/);
  assert.deepEqual(context.history, []);
});

test('evening and morning reports expire at Beijing noon even if cleanup never ran', async t => {
  const f = await fixture(t);
  const evening = Date.parse('2026-11-11T12:00:00Z');
  const last = await f.report('evening', '旧晚报原文', evening);
  await publishNewsReport(f.config, last, [last.report], ['100'], evening);
  const morning = await f.report();
  await publishNewsReport(f.config, morning, [morning.report], ['101'], f.now());
  assert.equal(newsExpiry(evening), Date.parse('2026-11-12T04:00:00Z'));
  assert.equal(newsExpiry(Date.parse('2026-11-12T04:00:00Z')), Date.parse('2026-11-13T04:00:00Z'));
  assert.equal((await newsContext(f.config, [], f.now())).reports.length, 2);
  const release = f.news.bind('live', owner);
  assert.equal((await f.call({ action: 'sources', item: 1 })).report, 'morning');
  release();
  f.news.bind('live', { ...owner, quotedMessageId: '100' });
  assert.equal((await f.call({ action: 'sources', item: 1 })).report, 'evening');
  f.time(Date.parse('2026-11-12T03:59:59Z'));
  assert.equal((await f.call({ action: 'list' })).reports.length, 2);
  f.time(Date.parse('2026-11-12T04:00:00Z'));
  assert.equal(await newsContext(f.config, [], f.now()), undefined);
  await assert.rejects(f.call({ action: 'read', report: 'evening', item: 1 }), /expired/);
});

test('article tool requires a live owner private turn; search, links, quoted report and current pointer are deterministic', async t => {
  const f = await fixture(t), prepared = await f.report();
  await publishNewsReport(f.config, prepared, [prepared.report], ['101'], f.now());
  for (const [message, options] of [[{ ...owner, userId: 'guest' }], [{ ...owner, kind: 'group', groupId: '333333' }], [owner, { automated: true }]]) {
    f.news.bind('live', message, options);
    await assert.rejects(f.call({ action: 'list' }), /live owner/);
  }
  const release = f.news.bind('live', { ...owner, quotedMessageId: '101' });
  assert.equal((await f.call({ action: 'search', query: '黄金' })).matches[0].report, 'morning');
  const links = await f.call({ action: 'sources', item: 2 });
  assert.equal(links.sources[0].url, 'https://example.com/article');
  const body = await f.call({ action: 'read' });
  assert.equal(body.paragraphs[0].text, 'BODY_ONLY_CANARY');
  assert.equal(body.complete, true);
  assert.deepEqual((await newsContext(f.config, [], f.now())).current.articles, ['a1']);
  assert.doesNotMatch(await readFile(path.join(newsRoot(f.config), '.cache/news-focus.json'), 'utf8'), /BODY_ONLY_CANARY/);
  release(); await assert.rejects(f.call({ action: 'read' }), /live owner/);
  f.news.bind('live', { ...owner, channel: 'wechat', userId: f.config.ownerWechat });
  assert.equal((await f.call({ action: 'read' })).complete, true);
});

test('pagination enforces per-call and per-turn budgets without silently truncating a paragraph', async t => {
  const f = await fixture(t), prepared = await f.report('large', 'X'.repeat(25000) + '\nEND');
  await publishNewsReport(f.config, prepared, [prepared.report], [], f.now());
  f.news.bind('live', owner);
  const first = await f.call({ action: 'read', item: 1 });
  assert.equal(first.paragraphs[0].text.length, 12000);
  assert.deepEqual(first.next, { start: 1, offset: 12000 });
  const second = await f.call({ action: 'read', ...first.next });
  assert.equal(second.remainingThisTurn, 0);
  await assert.rejects(f.call({ action: 'read', ...second.next }), /24000/);
  const release = f.news.bind('next', owner);
  const end = await f.news.request({ sessionId: 'next', args: { action: 'read', ...second.next } });
  assert.equal(end.next, null); assert.equal(end.complete, false);
  assert.deepEqual(end.from, { start: 1, offset: 24000 }); release();
});

test('supplemental links remain readable as links and never pretend to contain an archived original', async t => {
  const f = await fixture(t);
  const parsed = parseNewsReport('Timely Search\n1.补充消息。〔来源:https://example.com/new〕', []);
  const archive = await storeNewsReport(f.config, 'supplement', parsed, f.now());
  await publishNewsReport(f.config, { archive }, [parsed.report], [], f.now());
  f.news.bind('live', owner);
  const result = await f.call({ action: 'read', item: 1 });
  assert.equal(result.archived, false); assert.equal(result.url, 'https://example.com/new');
  assert.equal(result.paragraphs, undefined);
  assert.equal((await newsContext(f.config, [], f.now())).current.reportId, 'supplement');
});

test('deleted source, cleanup, traversal and malformed disposable index cannot expose stale or outside data', async t => {
  const f = await fixture(t), prepared = await f.report();
  await publishNewsReport(f.config, prepared, [prepared.report], [], f.now());
  f.news.bind('live', owner);
  const indexFile = path.join(newsRoot(f.config), '.cache/morning/report.json');
  const archive = await readJson(indexFile);
  const outside = path.join(f.config.root, 'outside.json'); await writeJson(outside, { content: 'SECRET' });
  archive.sources[0].file = outside; await writeJson(indexFile, archive);
  await assert.rejects(f.call({ action: 'read', item: 1 }), /outside/);
  await writeFile(indexFile, '{broken');
  assert.equal(await newsContext(f.config, [], f.now()), undefined);
  await rm(path.join(newsRoot(f.config), '.cache'), { recursive: true });
  await rm(path.join(newsRoot(f.config), 'docs'), { recursive: true });
  assert.deepEqual(await f.call({ action: 'list' }), { reports: [] });
  await assert.rejects(f.call({ action: 'read', item: 1 }), /expired/);
});

test('router supplies the index only to owner private turns and never writes article results into history', async t => {
  const f = await fixture(t), at = Date.now(), prepared = await f.report('current', 'BODY_ONLY_CANARY', at);
  f.time(at); await publishNewsReport(f.config, prepared, [prepared.report], [], at);
  await writeJson(path.join(f.config.root, 'config/PERSONA.md'), {});
  let reads = 0;
  const router = createRouter(f.config, { news: f.news, brain: async ({ prompt, onSession }) => {
    const release = onSession('live');
    try {
      if (reads++ === 0) {
        assert.match(prompt, /黄金摘要/); assert.doesNotMatch(prompt, /BODY_ONLY_CANARY/);
        assert.match(JSON.stringify(await f.call({ action: 'read', item: 1 })), /BODY_ONLY_CANARY/);
      } else { assert.doesNotMatch(prompt, /BODY_ONLY_CANARY/); }
      return { bubbles: ['按原文说明。'] };
    } finally { release(); }
  } });
  await router({ ...owner, id: 'one', text: '展开第一条', at });
  await router({ ...owner, id: 'two', text: '继续', at });
  assert.doesNotMatch(JSON.stringify(await readJson(path.join(f.config.root, 'runtime/sessions/owner-private.json'))), /BODY_ONLY_CANARY/);
  assert.equal((await contextFor({ ...owner, kind: 'group', groupId: '333333' }, f.config)).news, undefined);
  assert.equal((await contextFor({ ...owner, userId: 'guest' }, f.config)).news, undefined);
});

test('news HTTP endpoint shares token and Origin checks and respects live turn release', async t => {
  const f = await fixture(t), prepared = await f.report();
  await publishNewsReport(f.config, prepared, [prepared.report], [], f.now());
  const qq = createQQ(f.config, async () => {}, () => ({}), { news: f.news.request });
  const address = await qq.start(); t.after(() => qq.close());
  const url = `http://127.0.0.1:${address.port}/harmonia/news`;
  const call = headers => fetch(url, { method: 'POST', headers, body: JSON.stringify({ sessionId: 'live', args: { action: 'list' } }) });
  const headers = { Authorization: `Bearer ${f.config.token}`, 'Content-Type': 'application/json' };
  assert.equal((await call({})).status, 403);
  assert.equal((await call({ ...headers, Origin: 'http://localhost' })).status, 403);
  assert.equal((await call(headers)).status, 400);
  const release = f.news.bind('live', owner);
  assert.equal((await (await call(headers)).json()).reports.length, 1);
  release(); assert.equal((await call(headers)).status, 400);
});

test('scheduled delivery publishes only after a confirmed complete send and saves message IDs', async t => {
  const f = await fixture(t); f.time(Date.now());
  const prepared = await f.report();
  const task = { id: 'plan', origin: owner, skill: 'timely-search', title: '早报', prompt: 'news', trigger: { at: new Date().toISOString() } };
  let completed = false, ack = 0;
  const dispatch = createScheduledDelivery(f.config, {
    schedules: { isRunning: async () => true }, prepareNews: async () => prepared, completeNews: async () => { ack++; },
    qq: { sendScheduled: async () => ({ messageIds: ['qq-101'] }) },
    deliver: async (message, options) => {
      const response = await options.run({}); await options.send(response);
      assert.equal(await newsContext(f.config, [], f.now()), undefined);
      const key = `${message.channel}:${message.kind}:${message.userId}:${message.id}`;
      await writeJson(path.join(f.config.root, 'runtime/receipts.json'), { [key]: { state: completed ? 'completed' : 'failed-or-uncertain' } });
    },
  });
  assert.equal(await dispatch(task, 'failed'), 'failed-or-uncertain');
  assert.equal(ack, 0); assert.equal(await newsContext(f.config, [], Date.now()), undefined);
  completed = true; assert.equal(await dispatch(task, 'success'), 'sent');
  assert.equal(ack, 1);
  assert.equal((await newsContext(f.config, [], Date.now())).reports[0].messages[0].messageId, 'qq-101');
});
