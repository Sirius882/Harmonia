import { createHash } from 'node:crypto';
import { mkdir, rename, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import sharp from 'sharp';
import { runAuxText } from '../brain/aux-llm.mjs';
import { parseUnderstanding, UNDERSTANDING_PROMPT } from '../plugins/sticker-manager/analysis.mjs';

export const MAX_STICKER_BYTES = 8 * 1024 * 1024;
const MAX_PIXELS = 40_000_000;
const MAX_AUTO_STICKERS = 2000;
const extensions = { jpeg: 'jpg', png: 'png', gif: 'gif', webp: 'webp' };
const minute = 60000;
export const STICKER_TTL_MS = 14 * 24 * 60 * minute;

export function isQQStickerUrl(value) {
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.port
      && /(^|\.)(qq\.com(?:\.cn)?|qpic\.cn)$/i.test(url.hostname);
  } catch { return false; }
}

export async function stickerFrames(bytes) {
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > MAX_STICKER_BYTES) throw Error('Invalid sticker size');
  const input = { limitInputPixels: MAX_PIXELS, failOn: 'error' };
  const { format, width, height, pageHeight, pages = 1 } = await sharp(bytes, input).metadata();
  const ext = extensions[format];
  if (!ext || pages > 256 || width * (pageHeight || height) * pages > MAX_PIXELS) throw Error('Unsupported sticker');
  const indices = [...new Set([0, Math.floor(pages / 2), pages - 1])];
  const frames = [];
  for (const page of indices) {
    const frame = await sharp(bytes, { ...input, page }).resize(384, 384, { fit: 'inside', withoutEnlargement: true })
      .flatten({ background: '#eeeeee' }).jpeg({ quality: 80 }).toBuffer();
    frames.push(frame);
  }
  return { ext, frames };
}

export async function classifySticker(config, frames, auxRunner = runAuxText) {
  const runner = typeof auxRunner === 'function' ? auxRunner : runAuxText;
  const raw = await runner({
    system: UNDERSTANDING_PROMPT,
    prompt: '请识别这张 QQ 表情。',
    imageBuffers: frames.map(bytes => ({ mimeType: 'image/jpeg', data: bytes })),
    json: true,
    maxTokens: 1400,
    signal: AbortSignal.timeout(38000),
  }, config);
  const sticker = parseUnderstanding(raw);
  if (sticker === null) return null;
  if (typeof sticker?.caption !== 'string' || !sticker.caption || sticker.caption.length > 220 || !Array.isArray(sticker.tags)
    || !sticker.tags.length || sticker.tags.length > 12 || sticker.tags.some(tag => typeof tag !== 'string' || !tag || tag.length > 22)) throw Error('Invalid sticker classification');
  return sticker;
}

const terms = text => [...new Set(text.toLowerCase().match(/[a-z0-9]{2,}|[\p{Script=Han}]{2,}/gu) || [])];
function score(query, row) {
  const tags = JSON.parse(row.tags);
  const label = `${row.caption} ${tags.join(' ')}`.toLowerCase();
  return query.reduce((total, term) => {
    if (label.includes(term)) return total + 4;
    if (!/^[\p{Script=Han}]+$/u.test(term)) return total;
    const characters = Array.from(term);
    return total + characters.slice(1).filter((character, i) => label.includes(characters[i] + character)).length;
  }, 0);
}

function normalizeCaption(caption) {
  if (typeof caption !== 'string') throw Error('Invalid sticker caption');
  const normalized = caption.replace(/\s+/g, ' ').trim();
  if (!normalized || normalized.length > 220) throw Error('Invalid sticker caption');
  return normalized;
}

function normalizeTags(tags) {
  if (!Array.isArray(tags)) throw Error('Invalid sticker tags');
  const normalized = [];
  const seen = new Set();
  for (const tag of tags) {
    if (typeof tag !== 'string') throw Error('Invalid sticker tags');
    const clean = tag.replace(/\s+/g, ' ').trim();
    if (!clean) continue;
    if (clean.length > 22) throw Error('Invalid sticker tags');
    if (!seen.has(clean)) {
      seen.add(clean);
      normalized.push(clean);
    }
  }
  if (normalized.length > 12) throw Error('Invalid sticker tags');
  return normalized;
}

function hasUnifiedPoolSchema(db) {
  const columns = db.prepare('PRAGMA table_info(stickers)').all();
  if (!columns.some(column => column.name === 'whitelist')) return false;
  const indexes = db.prepare('PRAGMA index_list(stickers)').all().filter(index => index.unique);
  return indexes.some(index => {
    const info = db.prepare(`PRAGMA index_info(${JSON.stringify(index.name)})`).all();
    return info.length === 1 && info[0].name === 'digest';
  });
}

function migratePoolSchema(db) {
  const columns = new Set(db.prepare('PRAGMA table_info(stickers)').all().map(column => column.name));
  const legacyRows = db.prepare('SELECT id, group_id, digest, ext FROM stickers').all();
  const whitelistExpr = columns.has('whitelist') ? 'COALESCE(whitelist, 0)' : '0';
  db.exec('BEGIN');
  try {
    db.exec(`DROP TABLE IF EXISTS stickers_migrated;
      CREATE TABLE stickers_migrated (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        group_id TEXT NOT NULL DEFAULT '',
        digest TEXT NOT NULL,
        ext TEXT NOT NULL,
        caption TEXT NOT NULL,
        tags TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'active',
        whitelist INTEGER NOT NULL DEFAULT 0,
        created INTEGER NOT NULL,
        used INTEGER NOT NULL DEFAULT 0,
        last_sent INTEGER NOT NULL DEFAULT 0,
        UNIQUE(digest)
      );
      INSERT OR IGNORE INTO stickers_migrated (id, group_id, digest, ext, caption, tags, state, whitelist, created, used, last_sent)
      SELECT id, group_id, digest, ext, caption, tags, state, ${whitelistExpr}, created, used, last_sent
      FROM stickers
      ORDER BY CASE WHEN state = 'active' THEN 0 ELSE 1 END, used DESC, id ASC;
      DROP TABLE stickers;
      ALTER TABLE stickers_migrated RENAME TO stickers;
      CREATE INDEX IF NOT EXISTS stickers_pool ON stickers (state, last_sent);`);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return legacyRows;
}

export async function createStickerManager(config, { classify = frames => classifySticker(config, frames), now = Date.now,
  recognitionInterval = 15000, pruneInterval = 60 * minute, sleep = delay } = {}) {
  const dir = path.join(config.root, 'runtime/stickers');
  const assets = path.join(dir, 'assets');
  await mkdir(assets, { recursive: true });
  const db = new DatabaseSync(path.join(dir, 'manager.sqlite'));
  db.exec(`PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value INTEGER NOT NULL);
    INSERT OR IGNORE INTO settings VALUES ('collect', 1), ('send', 1);
    CREATE TABLE IF NOT EXISTS stickers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      group_id TEXT NOT NULL DEFAULT '',
      digest TEXT NOT NULL,
      ext TEXT NOT NULL,
      caption TEXT NOT NULL,
      tags TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'active',
      whitelist INTEGER NOT NULL DEFAULT 0,
      created INTEGER NOT NULL,
      used INTEGER NOT NULL DEFAULT 0,
      last_sent INTEGER NOT NULL DEFAULT 0,
      UNIQUE(digest)
    );
    CREATE INDEX IF NOT EXISTS stickers_pool ON stickers (state, last_sent);`);
  let migratedFrom = [];
  if (!hasUnifiedPoolSchema(db)) migratedFrom = migratePoolSchema(db);
  const fileFor = row => path.join(assets, `${row.digest}.${row.ext}`);
  const legacyFileFor = row => path.join(assets, `${row.group_id}-${row.digest}.${row.ext}`);
  if (migratedFrom.length) {
    const keptIds = new Set(db.prepare('SELECT id FROM stickers').all().map(row => row.id));
    for (const row of migratedFrom) {
      if (!row.group_id) continue;
      const legacy = legacyFileFor(row);
      const unified = fileFor(row);
      if (keptIds.has(row.id)) {
        const hasUnified = await stat(unified).then(info => info.isFile(), () => false);
        if (!hasUnified) await rename(legacy, unified).catch(error => { if (error.code !== 'ENOENT') throw error; });
        else await unlink(legacy).catch(error => { if (error.code !== 'ENOENT') throw error; });
      } else {
        await unlink(legacy).catch(error => { if (error.code !== 'ENOENT') throw error; });
      }
    }
  }
  const settings = Object.fromEntries(db.prepare('SELECT key, value FROM settings').all().map(row => [row.key, Boolean(row.value)]));
  const queue = [], recent = new Map(), lastTargetSent = new Map();
  const lookup = db.prepare('SELECT * FROM stickers WHERE digest = ?');
  const byId = db.prepare('SELECT * FROM stickers WHERE id = ?');
  const count = db.prepare("SELECT count(*) AS total FROM stickers WHERE state = 'active'");
  const staleQuery = db.prepare(
    `SELECT id, group_id, digest, ext FROM stickers
     WHERE state = 'active' AND whitelist = 0 AND (last_sent = 0 OR last_sent < ?)
       AND ((used > 0 AND last_sent > 0 AND last_sent < ?)
         OR ((used = 0 OR last_sent = 0) AND created < ?))`,
  );
  const removeById = db.prepare('DELETE FROM stickers WHERE id = ?');
  const activeGroup = groupId => /^\d{1,20}$/.test(groupId) && config.groups.includes(groupId);
  const counts = { seen: 0, rejected: 0, failed: 0, duplicates: 0, expired: 0 };
  const pruneCheckInterval = Math.min(pruneInterval, minute);
  let working = false, closed = false, nextRecognition = 0, lastPruneAt = -Infinity;
  let pruneQueue = Promise.resolve();
  const abort = new AbortController();
  function pruneSync() {
    if (closed) return [];
    const current = now();
    lastPruneAt = current;
    const cutoff = current - STICKER_TTL_MS;
    const inFlightCutoff = current - 5 * minute;
    const stale = staleQuery.all(inFlightCutoff, cutoff, cutoff);
    if (!stale.length) return [];
    db.exec('BEGIN');
    try {
      for (const row of stale) {
        removeById.run(row.id);
        recent.delete(row.digest);
      }
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
    counts.expired += stale.length;
    return stale;
  }
  function prune() {
    const stale = pruneSync();
    if (!stale.length) return pruneQueue.then(() => 0);
    const work = pruneQueue.then(async () => {
      for (const row of stale) {
        await unlink(fileFor(row)).catch(error => { if (error.code !== 'ENOENT') throw error; });
        if (row.group_id) await unlink(legacyFileFor(row)).catch(error => { if (error.code !== 'ENOENT') throw error; });
      }
      return stale.length;
    });
    pruneQueue = work.catch(() => 0);
    return work;
  }
  function maybePrune() {
    if (!closed && now() - lastPruneAt >= pruneCheckInterval) void prune().catch(() => {});
  }
  await prune();
  const pruneTimer = setInterval(() => { void prune().catch(() => {}); }, pruneInterval);
  pruneTimer.unref();
  async function drain() {
    if (working || closed) return;
    working = true;
    try {
      while (queue.length && settings.collect && !closed) {
        const { groupId, load } = queue.shift();
        try {
          maybePrune();
          if (count.get().total >= MAX_AUTO_STICKERS) continue;
          const bytes = await load();
          if (closed || !settings.collect) break;
          const digest = createHash('sha256').update(bytes).digest('hex');
          if (lookup.get(digest)) { counts.duplicates++; continue; }
          if ((recent.get(digest) || 0) > now()) continue;
          if (recent.size >= 1024) recent.delete(recent.keys().next().value);
          recent.set(digest, now() + 10 * minute);
          const { ext, frames } = await stickerFrames(bytes);
          if (nextRecognition > now()) await sleep(nextRecognition - now(), undefined, { signal: abort.signal });
          if (closed || !settings.collect) break;
          nextRecognition = now() + recognitionInterval;
          const description = await classify(frames);
          if (closed || !settings.collect) break;
          if (!description) { counts.rejected++; continue; }
          const file = fileFor({ digest, ext });
          await pruneQueue;
          if (closed || !settings.collect) break;
          await writeFile(file, bytes);
          if (closed || !settings.collect) { await unlink(file); break; }
          try {
            db.prepare('INSERT INTO stickers (group_id, digest, ext, caption, tags, whitelist, created) VALUES (?, ?, ?, ?, ?, 0, ?)')
              .run(groupId, digest, ext, description.caption, JSON.stringify(description.tags), now());
          } catch (error) { await unlink(file).catch(() => {}); throw error; }
        } catch { if (!closed) counts.failed++; }
      }
    } finally { working = false; }
  }
  const listed = row => ({ id: row.id, groupId: row.group_id, caption: row.caption, tags: JSON.parse(row.tags),
    state: row.state, whitelist: Boolean(row.whitelist), created: row.created, used: row.used, lastSent: row.last_sent });
  const canSend = (target = 'global') => !closed && settings.send && now() - (lastTargetSent.get(target) || 0) >= 5 * minute;
  const resolveExistingFile = async row => {
    const unified = fileFor(row);
    if (await stat(unified).then(info => info.isFile(), () => false)) return unified;
    if (row.group_id) {
      const legacy = legacyFileFor(row);
      if (await stat(legacy).then(info => info.isFile(), () => false)) return legacy;
    }
    return unified;
  };
  return {
    observe(groupId, sources) {
      if (closed || !settings.collect || !activeGroup(groupId)) return;
      maybePrune();
      for (const load of sources.slice(0, 2)) {
        counts.seen++;
        if (queue.length >= 24) continue;
        queue.push({ groupId, load });
      }
      void drain();
    },
    async add(bytes, { caption, tags, whitelist = false, source = 'manual', autoClassify = true } = {}) {
      if (closed) throw Error('Sticker manager closed');
      if (typeof whitelist !== 'boolean') throw Error('Invalid sticker whitelist');
      const hasExplicitCaption = caption !== undefined;
      const explicitCaption = hasExplicitCaption ? normalizeCaption(caption) : undefined;
      const explicitTags = tags !== undefined ? normalizeTags(tags) : undefined;
      const { ext, frames } = await stickerFrames(bytes);
      const digest = createHash('sha256').update(bytes).digest('hex');
      const existing = lookup.get(digest);
      if (existing) {
        const targetFile = fileFor({ digest, ext });
        await pruneQueue;
        const hasFile = await stat(targetFile).then(info => info.isFile(), () => false);
        if (!hasFile) await writeFile(targetFile, bytes);
        if (existing.state === 'blocked') {
          let nextCaption = explicitCaption ?? existing.caption;
          let nextTags = explicitTags ?? JSON.parse(existing.tags);
          if (!hasExplicitCaption && autoClassify && !nextCaption) {
            const description = await classify(frames);
            if (!description) throw Object.assign(Error('Sticker rejected by classifier'), { code: 'STICKER_REJECTED' });
            nextCaption = normalizeCaption(description.caption);
            nextTags = normalizeTags(description.tags);
          }
          db.prepare("UPDATE stickers SET ext = ?, caption = ?, tags = ?, state = 'active', whitelist = ?, created = ? WHERE id = ?")
            .run(ext, nextCaption, JSON.stringify(nextTags), Number(whitelist || Boolean(existing.whitelist)), now(), existing.id);
          return { row: listed(byId.get(existing.id)), duplicate: false, reactivated: true };
        }
        const nextWhitelist = whitelist ? 1 : existing.whitelist;
        const nextCaption = explicitCaption ?? existing.caption;
        const nextTags = explicitTags ? JSON.stringify(explicitTags) : existing.tags;
        if (nextWhitelist !== existing.whitelist || nextCaption !== existing.caption || nextTags !== existing.tags) {
          db.prepare('UPDATE stickers SET caption = ?, tags = ?, whitelist = ? WHERE id = ?')
            .run(nextCaption, nextTags, nextWhitelist, existing.id);
        }
        return { row: listed(byId.get(existing.id)), duplicate: true };
      }
      let nextCaption = explicitCaption;
      let nextTags = explicitTags ?? [];
      if (!hasExplicitCaption) {
        if (!autoClassify) throw Error('Invalid sticker caption');
        const description = await classify(frames);
        if (!description) throw Object.assign(Error('Sticker rejected by classifier'), { code: 'STICKER_REJECTED' });
        nextCaption = normalizeCaption(description.caption);
        nextTags = normalizeTags(description.tags);
      }
      const origin = String(source || 'manual').trim().slice(0, 64) || 'manual';
      const file = fileFor({ digest, ext });
      await pruneQueue;
      await writeFile(file, bytes);
      try {
        const result = db.prepare('INSERT INTO stickers (group_id, digest, ext, caption, tags, whitelist, created) VALUES (?, ?, ?, ?, ?, ?, ?)')
          .run(origin, digest, ext, nextCaption, JSON.stringify(nextTags), Number(whitelist), now());
        return { row: listed(byId.get(Number(result.lastInsertRowid))), duplicate: false };
      } catch (error) {
        await unlink(file).catch(() => {});
        throw error;
      }
    },
    candidates(targetOrText, maybeText) {
      maybePrune();
      const target = maybeText !== undefined ? String(targetOrText || 'global') : 'global';
      const text = String(maybeText !== undefined ? maybeText : targetOrText || '');
      if (!canSend(target)) return [];
      const rows = db.prepare("SELECT id, caption, tags, used FROM stickers WHERE state = 'active' AND last_sent <= ? ORDER BY used, id DESC")
        .all(now() - 60 * minute);
      const query = terms(text.slice(0, 1200));
      return rows.map(row => ({ row, relevance: score(query, row) })).sort((a, b) => b.relevance - a.relevance).slice(0, 8)
        .map(({ row }) => ({ id: row.id, caption: row.caption, tags: JSON.parse(row.tags) }));
    },
    reserve(targetOrId, maybeId) {
      maybePrune();
      const target = maybeId !== undefined ? String(targetOrId || 'global') : 'global';
      const id = maybeId !== undefined ? maybeId : targetOrId;
      if (!Number.isSafeInteger(id) || !canSend(target)) return null;
      const row = byId.get(id);
      const current = now();
      if (row?.state !== 'active' || current - row.last_sent < 60 * minute) return null;
      lastTargetSent.set(target, current);
      db.prepare('UPDATE stickers SET last_sent = ? WHERE id = ?').run(current, id);
      return fileFor(row);
    },
    sent(id) { if (!closed) db.prepare('UPDATE stickers SET used = used + 1 WHERE id = ?').run(id); },
    get(id) {
      if (closed || !Number.isSafeInteger(id) || id <= 0) return null;
      const row = byId.get(id);
      return row?.state === 'active' ? listed(row) : null;
    },
    byDigest(bytes) {
      if (closed || !Buffer.isBuffer(bytes) || !bytes.length) return null;
      const digest = createHash('sha256').update(bytes).digest('hex');
      const row = lookup.get(digest);
      return row?.state === 'active' ? listed(row) : null;
    },
    list() {
      maybePrune();
      const rows = db.prepare('SELECT * FROM stickers ORDER BY id DESC').all();
      return { settings: { ...settings }, counts: { ...counts }, rows: rows.map(listed), pending: queue.length + Number(working) };
    },
    update(id, { caption, tags, whitelist } = {}) {
      if (closed) throw Error('Sticker manager closed');
      if (!Number.isSafeInteger(id) || id <= 0) throw Error('Invalid sticker id');
      const nextCaption = normalizeCaption(caption);
      const nextTags = tags === undefined ? undefined : normalizeTags(tags);
      if (whitelist !== undefined && typeof whitelist !== 'boolean') throw Error('Invalid sticker whitelist');
      const row = byId.get(id);
      if (row?.state !== 'active') return null;
      const serializedTags = nextTags === undefined ? row.tags : JSON.stringify(nextTags);
      const nextWhitelist = whitelist === undefined ? row.whitelist : Number(whitelist);
      db.prepare('UPDATE stickers SET caption = ?, tags = ?, whitelist = ? WHERE id = ?').run(nextCaption, serializedTags, nextWhitelist, id);
      return listed(byId.get(id));
    },
    whitelist(id, enabled = true) {
      if (closed) throw Error('Sticker manager closed');
      if (!Number.isSafeInteger(id) || id <= 0) throw Error('Invalid sticker id');
      if (typeof enabled !== 'boolean') throw Error('Invalid sticker whitelist');
      const row = byId.get(id);
      if (row?.state !== 'active') return null;
      db.prepare('UPDATE stickers SET whitelist = ? WHERE id = ?').run(Number(enabled), id);
      return listed(byId.get(id));
    },
    configure(changes) {
      const keys = Object.keys(changes);
      if (!keys.length || keys.some(key => !Object.hasOwn(settings, key) || typeof changes[key] !== 'boolean')) throw Error('Invalid sticker settings');
      db.exec('BEGIN');
      try {
        for (const key of keys) db.prepare('UPDATE settings SET value = ? WHERE key = ?').run(Number(changes[key]), key);
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
      Object.assign(settings, changes);
      if (!settings.collect) queue.length = 0;
    },
    async block(id) {
      const row = byId.get(id);
      if (row?.state !== 'active') return false;
      db.prepare("UPDATE stickers SET state = 'blocked', whitelist = 0 WHERE id = ?").run(id);
      await unlink(fileFor(row)).catch(error => { if (error.code !== 'ENOENT') throw error; });
      if (row.group_id) await unlink(legacyFileFor(row)).catch(error => { if (error.code !== 'ENOENT') throw error; });
      return true;
    },
    async preview(id) {
      const row = byId.get(id);
      if (row?.state !== 'active') return null;
      return sharp(await resolveExistingFile(row), { limitInputPixels: MAX_PIXELS }).resize(128, 128, { fit: 'inside', withoutEnlargement: true }).png().toBuffer();
    },
    prune,
    close() { if (closed) return; closed = true; clearInterval(pruneTimer); abort.abort(); queue.length = 0; db.close(); },
  };
}
