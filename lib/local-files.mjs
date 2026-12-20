import { constants } from 'node:fs';
import { access, open, readdir, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const MAX_QQ_FILE_BYTES = 4 * 1024 * 1024 * 1024;
const DEFAULT_LIST_LIMIT = 50;
const MAX_LIST_LIMIT = 100;
const MAX_LIST_SCAN = 400;
const DEFAULT_SEARCH_LIMIT = 30;
const MAX_SEARCH_LIMIT = 50;
const DEFAULT_SEARCH_DEPTH = 4;
const MAX_SEARCH_DEPTH = 8;
const MAX_SEARCH_SCANNED = 15000;
const SEARCH_BUDGET_MS = 4000;
const DEFAULT_READ_CHARS = 8000;
const MAX_READ_CHARS = 16000;
const MAX_READ_BYTES = 65536;
const SKIP_SEARCH_DIRS = new Set([
  '$recycle.bin',
  'system volume information',
  'node_modules',
  '.git',
  'winsxs',
  'windows',
]);

const escapeRegex = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const fileError = message => Object.assign(new Error(message), { code: 'LOCAL_FILE_UNAVAILABLE' });

async function existsDir(target) {
  try {
    return (await stat(target)).isDirectory();
  } catch {
    return false;
  }
}

async function firstExistingDir(candidates) {
  for (const candidate of candidates) {
    if (candidate && await existsDir(candidate)) return candidate;
  }
  return candidates.find(Boolean);
}

export function normalizeHostPath(rawPath, config = {}, options = {}) {
  if (typeof rawPath !== 'string' || rawPath.includes('\0')) return null;
  const trimmed = rawPath.trim();
  if (!trimmed) return null;
  const platform = options.platform || process.platform;
  if (platform === 'win32') {
    let candidate = trimmed;
    if (/^[a-zA-Z]:$/.test(candidate)) {
      candidate = `${candidate}\\`;
    }
    if (candidate.startsWith('\\\\') || candidate.startsWith('//') || !/^[a-zA-Z]:[\\/]/.test(candidate)) return null;
    const resolved = path.win32.resolve(candidate);
    return resolved[0].toUpperCase() + resolved.slice(1);
  }
  if (!path.posix.isAbsolute(trimmed)) return null;
  return path.posix.resolve(trimmed);
}

async function buildAliasRoots(config = {}, options = {}) {
  if (options.roots) return options.roots;
  const platform = options.platform || process.platform;
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  const homeDir = options.homeDir || os.homedir();
  const workspace = config?.root || process.cwd();
  const lilyDefault = platform === 'win32' ? 'E:\\QQbot\\LilyImages' : pathMod.resolve(workspace, '../LilyImages');
  const lilyImages = await firstExistingDir([lilyDefault, pathMod.resolve(workspace, '../LilyImages')]);
  const [desktop, downloads, documents, pictures, music, videos] = await Promise.all([
    firstExistingDir([pathMod.join(homeDir, 'Desktop'), pathMod.join(homeDir, 'OneDrive', 'Desktop')]),
    firstExistingDir([pathMod.join(homeDir, 'Downloads')]),
    firstExistingDir([pathMod.join(homeDir, 'Documents'), pathMod.join(homeDir, 'OneDrive', 'Documents')]),
    firstExistingDir([pathMod.join(homeDir, 'Pictures'), pathMod.join(homeDir, 'OneDrive', 'Pictures')]),
    firstExistingDir([pathMod.join(homeDir, 'Music')]),
    firstExistingDir([pathMod.join(homeDir, 'Videos')]),
  ]);
  return {
    workspace,
    ...(lilyImages ? { lily_images: lilyImages } : {}),
    home: homeDir,
    desktop,
    downloads,
    documents,
    pictures,
    music,
    videos,
  };
}

async function resolveToolPath(rawPath, config = {}, options = {}) {
  const platform = options.platform || process.platform;
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  const roots = await buildAliasRoots(config, options);
  if (rawPath === undefined || rawPath === null || (typeof rawPath === 'string' && !rawPath.trim())) {
    return roots.workspace;
  }
  if (typeof rawPath !== 'string' || rawPath.includes('\0')) return null;
  const trimmed = rawPath.trim();
  if (trimmed === '~') return roots.home;
  const homeSub = /^~[\\/](.*)$/.exec(trimmed);
  if (homeSub) return pathMod.resolve(roots.home, homeSub[1]);
  const aliasMatch = /^([a-z_]+)(?:[\\/](.*))?$/i.exec(trimmed);
  if (aliasMatch) {
    const key = aliasMatch[1].toLowerCase();
    if (Object.hasOwn(roots, key) && roots[key]) {
      return aliasMatch[2] ? pathMod.resolve(roots[key], aliasMatch[2]) : roots[key];
    }
  }
  return normalizeHostPath(trimmed, config, options);
}

export async function validateSendableFile(rawPath, config = {}, options = {}) {
  const resolved = normalizeHostPath(rawPath, config, options);
  if (!resolved) throw fileError('Local file path must be an absolute local path');
  const info = await stat(resolved).catch(() => null);
  if (!info || !info.isFile()) throw fileError('Local file does not exist or is not a file');
  if (info.size <= 0 || info.size > MAX_QQ_FILE_BYTES) throw fileError('Local file is empty or exceeds QQ upload limit');
  await access(resolved, constants.R_OK).catch(() => { throw fileError('Local file is not readable'); });
  return resolved;
}

async function inspectEntry(fullPath, name) {
  try {
    const info = await stat(fullPath);
    const kind = info.isFile() ? 'file' : info.isDirectory() ? 'dir' : 'other';
    return {
      name,
      path: fullPath,
      kind,
      size: kind === 'file' ? info.size : undefined,
      modifiedAt: info.mtime.toISOString(),
      mtimeMs: info.mtimeMs,
    };
  } catch {
    return null;
  }
}

function buildMatcher(query) {
  const trimmed = query.trim();
  if (/[*?]/.test(trimmed)) {
    const pattern = trimmed.split(/(\*|\?)/).map(part => part === '*' ? '.*' : part === '?' ? '.' : escapeRegex(part)).join('');
    const regex = new RegExp(`^${pattern}$`, 'i');
    return name => regex.test(name);
  }
  const needle = trimmed.toLowerCase();
  return name => name.toLowerCase().includes(needle);
}

async function handleRoots(config, options) {
  const platform = options.platform || process.platform;
  const roots = await buildAliasRoots(config, options);
  const folders = [];
  for (const [alias, target] of Object.entries(roots)) {
    if (target && await existsDir(target)) folders.push({ alias, path: target });
  }
  let drives = [];
  if (options.drives) {
    drives = options.drives;
  } else if (platform === 'win32') {
    const letters = Array.from({ length: 26 }, (_, i) => `${String.fromCharCode(65 + i)}:\\`);
    const checks = await Promise.all(letters.map(async drive => (await existsDir(drive) ? drive : null)));
    drives = checks.filter(Boolean);
  } else {
    drives = ['/'];
  }
  return { ok: true, folders, drives };
}

async function handleList(args, config, options) {
  const dir = await resolveToolPath(args.path, config, options);
  if (!dir) return { ok: false, error: '路径无效，请提供完整路径或常用目录名（如 desktop、downloads、documents、workspace）。' };
  const info = await stat(dir).catch(() => null);
  if (!info) return { ok: false, error: `找不到目录：${dir}` };
  if (!info.isDirectory()) return { ok: false, error: `该路径是文件而不是目录：${dir}` };

  const pathMod = (options.platform || process.platform) === 'win32' ? path.win32 : path.posix;
  const limit = Number.isInteger(args.limit) ? Math.max(1, Math.min(args.limit, MAX_LIST_LIMIT)) : DEFAULT_LIST_LIMIT;
  const sort = args.sort === 'name' ? 'name' : 'mtime';
  const dirents = await readdir(dir, { withFileTypes: true });
  const capped = dirents.slice(0, MAX_LIST_SCAN);
  const inspected = [];
  for (let i = 0; i < capped.length; i += 16) {
    const batch = await Promise.all(capped.slice(i, i + 16).map(entry => inspectEntry(pathMod.join(dir, entry.name), entry.name)));
    for (const row of batch) if (row) inspected.push(row);
  }
  inspected.sort((a, b) => {
    if (sort === 'name') {
      if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1;
      return a.name.localeCompare(b.name, 'zh-CN', { sensitivity: 'base' });
    }
    return b.mtimeMs - a.mtimeMs;
  });
  const entries = inspected.slice(0, limit).map(({ mtimeMs: _mtimeMs, ...entry }) => entry);
  return {
    ok: true,
    directory: dir,
    total: dirents.length,
    truncated: dirents.length > entries.length,
    entries,
  };
}

async function handleSearch(args, config, options) {
  if (typeof args.query !== 'string' || !args.query.trim()) {
    return { ok: false, error: '请提供要搜索的文件名关键词 query。' };
  }
  const rootDir = await resolveToolPath(args.path, config, options);
  if (!rootDir) return { ok: false, error: '搜索起点路径无效。' };
  const info = await stat(rootDir).catch(() => null);
  if (!info || !info.isDirectory()) return { ok: false, error: `找不到搜索目录：${rootDir}` };

  const pathMod = (options.platform || process.platform) === 'win32' ? path.win32 : path.posix;
  const maxResults = Number.isInteger(args.maxResults) || Number.isInteger(args.limit)
    ? Math.max(1, Math.min(args.maxResults ?? args.limit, MAX_SEARCH_LIMIT))
    : DEFAULT_SEARCH_LIMIT;
  const maxDepth = Number.isInteger(args.maxDepth) ? Math.max(0, Math.min(args.maxDepth, MAX_SEARCH_DEPTH)) : DEFAULT_SEARCH_DEPTH;
  const matchesQuery = buildMatcher(args.query);
  const deadline = Date.now() + SEARCH_BUDGET_MS;
  const queue = [{ dir: rootDir, depth: 0 }];
  const matches = [];
  let scanned = 0;
  let truncated = false;

  while (queue.length) {
    if (Date.now() > deadline || scanned >= MAX_SEARCH_SCANNED) {
      truncated = true;
      break;
    }
    const { dir, depth } = queue.shift();
    let dirents;
    try {
      dirents = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of dirents) {
      if (Date.now() > deadline || scanned >= MAX_SEARCH_SCANNED) {
        truncated = true;
        break;
      }
      scanned++;
      const fullPath = pathMod.join(dir, entry.name);
      const isDir = entry.isDirectory();
      const lower = entry.name.toLowerCase();
      if (isDir && SKIP_SEARCH_DIRS.has(lower)) continue;
      if (matchesQuery(entry.name)) {
        const row = await inspectEntry(fullPath, entry.name);
        if (row) matches.push(row);
      }
      if (isDir && depth < maxDepth) queue.push({ dir: fullPath, depth: depth + 1 });
    }
  }

  matches.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'file' ? -1 : 1;
    return b.mtimeMs - a.mtimeMs;
  });
  if (matches.length > maxResults) truncated = true;
  return {
    ok: true,
    directory: rootDir,
    query: args.query.trim(),
    scanned,
    truncated,
    matches: matches.slice(0, maxResults).map(({ mtimeMs: _mtimeMs, ...row }) => row),
  };
}

async function handleStat(args, config, options) {
  if (typeof args.path !== 'string' || !args.path.trim()) return { ok: false, error: '请提供要检查的文件路径 path。' };
  const resolved = await resolveToolPath(args.path, config, options);
  if (!resolved) return { ok: false, error: '路径格式无效，请提供本地绝对路径或常用目录别名。' };
  const pathMod = (options.platform || process.platform) === 'win32' ? path.win32 : path.posix;
  const info = await stat(resolved).catch(() => null);
  if (!info) return { ok: true, exists: false, path: resolved };
  const kind = info.isFile() ? 'file' : info.isDirectory() ? 'dir' : 'other';
  let readable = false;
  if (kind === 'file') {
    readable = await access(resolved, constants.R_OK).then(() => true, () => false);
  }
  const sendable = kind === 'file' && readable && info.size > 0 && info.size <= MAX_QQ_FILE_BYTES;
  let reason;
  if (!sendable) {
    if (kind !== 'file') reason = '目标不是普通文件（例如是文件夹），QQ 不能直接把文件夹作为单个文件发送。';
    else if (info.size === 0) reason = '文件大小为 0 字节，QQ 不支持发送空文件。';
    else if (info.size > MAX_QQ_FILE_BYTES) reason = '文件超过 4 GiB 上限，无法通过 QQ 发送。';
    else if (!readable) reason = '当前没有权限读取该文件。';
  }
  return {
    ok: true,
    exists: true,
    kind,
    path: resolved,
    name: pathMod.basename(resolved),
    size: kind === 'file' ? info.size : undefined,
    modifiedAt: info.mtime.toISOString(),
    sendable,
    ...(reason ? { reason } : {}),
  };
}

async function handleRead(args, config, options) {
  if (typeof args.path !== 'string' || !args.path.trim()) return { ok: false, error: '请提供要读取的文件路径 path。' };
  const resolved = await resolveToolPath(args.path, config, options);
  if (!resolved) return { ok: false, error: '路径格式无效。' };
  const info = await stat(resolved).catch(() => null);
  if (!info) return { ok: false, error: `找不到文件：${resolved}` };
  if (!info.isFile()) return { ok: false, error: `目标不是文件：${resolved}` };
  const offset = Number.isInteger(args.offset) && args.offset >= 0 ? args.offset : 0;
  const limit = Number.isInteger(args.limit) ? Math.max(1, Math.min(args.limit, MAX_READ_CHARS)) : DEFAULT_READ_CHARS;
  const byteLength = Math.min(MAX_READ_BYTES, Math.max(limit * 4, 1024));
  const handle = await open(resolved, 'r').catch(() => null);
  if (!handle) return { ok: false, error: `无法打开文件：${resolved}` };
  try {
    const buffer = Buffer.allocUnsafe(byteLength);
    const { bytesRead } = await handle.read(buffer, 0, byteLength, offset);
    const slice = buffer.subarray(0, bytesRead);
    if (slice.includes(0)) {
      return { ok: false, error: '该文件是二进制文件，无法按纯文本读取；可以直接将路径写入 files 发送。' };
    }
    const decoded = slice.toString('utf8');
    const text = decoded.slice(0, limit);
    return {
      ok: true,
      path: resolved,
      size: info.size,
      offset,
      text,
      truncated: decoded.length > text.length || offset + bytesRead < info.size,
    };
  } finally {
    await handle.close();
  }
}

export async function runLocalFiles(args = {}, config = {}, options = {}) {
  switch (args.action) {
    case 'roots': return handleRoots(config, options);
    case 'list': return handleList(args, config, options);
    case 'search': return handleSearch(args, config, options);
    case 'stat': return handleStat(args, config, options);
    case 'read': return handleRead(args, config, options);
    default: return { ok: false, error: '未知 local_files 操作。' };
  }
}

export function createWorkFiles(config = {}) {
  let active = null;
  return {
    begin(scope, message = null) {
      active = { scope, message, files: [] };
    },
    active() {
      return active ? { scope: active.scope, message: active.message } : null;
    },
    async add(rawPaths) {
      const target = active;
      if (!target) return { ok: false, error: '当前没有进行中的工作轮次。' };
      const list = Array.isArray(rawPaths) ? rawPaths : rawPaths !== undefined ? [rawPaths] : [];
      if (!list.length) return { ok: false, error: '请提供至少一个文件路径。' };
      const added = [];
      for (const item of list) {
        if (target.files.length >= 10) {
          return { ok: false, error: '单轮最多发送 10 个文件。', files: [...target.files] };
        }
        let resolved;
        try {
          resolved = await validateSendableFile(item, config);
        } catch (error) {
          return { ok: false, error: error.message || '文件不可用。' };
        }
        if (active !== target) return { ok: false, error: '当前工作轮次已结束。' };
        if (!target.files.some(existing => existing.toLowerCase() === resolved.toLowerCase())) {
          target.files.push(resolved);
        }
        added.push(resolved);
      }
      return { ok: true, scope: target.scope, files: added, total: target.files.length };
    },
    consume(scope) {
      if (!active || active.scope !== scope) return [];
      const files = active.files;
      active = null;
      return files;
    },
    clear(scope) {
      if (active && (!scope || active.scope === scope)) active = null;
    },
    async request(body) {
      return this.add(body?.files ?? body?.file);
    },
  };
}
