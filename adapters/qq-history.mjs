import path from 'node:path';
import { HISTORY_MAX_AGE_MS, HISTORY_MAX_MESSAGES, recentHistory, messageTime } from '../lib/history.mjs';
import { identity, modeFor, ownerAccess, readJson, scopeFor } from '../lib/store.mjs';
import { selectHistoryImageRows } from '../lib/context-assembler.mjs';
import {
  applyHistoryImageDescriptions,
  createHistoryImageDescriber,
  formatSentStickerNote,
} from '../lib/history-image-captioner.mjs';

const maxPictures = 12;
const MAX_DESCRIBE_ROWS = 4;
const targetId = value => /^[1-9]\d*$/.test(String(value)) && Number.isSafeInteger(Number(value)) ? String(value) : '';
const idOf = value => /^-?\d+$/.test(String(value)) && Number.isSafeInteger(Number(value)) && Number(value) !== 0 ? String(value) : '';
const keyOf = source => `${source.kind}:${source.id}`;

async function inParallel(items, width, run) {
  let next = 0;
  const results = [];
  await Promise.all(Array.from({ length: Math.min(width, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await run(items[i]);
    }
  }));
  return results;
}

function imageCacheKeys(row) {
  const keys = [];
  for (const file of row.imageFiles || []) if (file) keys.push(`file:${file}`);
  for (const url of row.imageUrls || []) if (url) keys.push(`url:${url}`);
  return keys;
}

export function createQQHistory(config, { call, normalize, preparePictures, prepareRawPictures, describeImage, stickers } = {}) {
  const describer = createHistoryImageDescriber(config, { stickers });
  const describe = describeImage || ((files, row, signal) => describer.describeFiles(files, { keys: imageCacheKeys(row), signal }));

  return async (message, { signal, currentImages = [] } = {}) => {
    const cutoff = messageTime(message.at ?? Date.now());
    if (!Number.isFinite(cutoff)) return;
    const target = scopeFor(message, config);
    const [resets, receipts] = await Promise.all([
      readJson(path.join(config.root, 'runtime/context-resets.json'), {}),
      readJson(path.join(config.root, 'runtime/receipts.json'), {}),
    ]);
    signal?.throwIfAborted();
    const current = message.channel === 'qq'
      ? { kind: message.kind, id: targetId(message.groupId || message.userId) }
      : target === 'owner-private' && targetId(config.ownerQQ)
        ? { kind: 'private', id: targetId(config.ownerQQ) }
        : null;
    const ordered = current?.id && current.id !== config.botQQ ? [current] : [];
    const excluded = new Set(), voiceReplies = new Map(), stickerReplies = new Map();
    for (const [key, receipt] of Object.entries(receipts)) {
      if (!key.startsWith('qq:') || messageTime(receipt.at) < cutoff - HISTORY_MAX_AGE_MS) continue;
      const [, kind, source, trigger] = key.split(':');
      receipt.excludeFromHistory?.forEach(id => excluded.add(`${kind}:${source}:${id}`));
      receipt.voiceReplies?.forEach(({ id, index }) => voiceReplies.set(`${kind}:${source}:${id}`, `${trigger}:${index}`));
      receipt.stickerReplies?.forEach(item => {
        if (item?.id) stickerReplies.set(`${kind}:${source}:${item.id}`, item);
      });
    }
    const readPages = await inParallel(ordered, 1, async source => {
      if (signal?.aborted) return null;
      const same = true;
      const triggerId = message.channel === 'qq' && idOf(message.id);
      const anchor = message.channel === 'qq' && source.kind === 'group' && triggerId;
      const group = source.kind === 'group';
      const origin = { channel: 'qq', kind: source.kind, userId: group ? config.botQQ : source.id, groupId: group ? source.id : '' };
      const scope = scopeFor(origin, config);
      const from = Math.max(resets[target] || 0, resets[scope] || 0);
      if (from >= cutoff) return { same, rows: [] };
      const params = group ? { group_id: Number(source.id) } : { user_id: Number(source.id) };
      const action = group ? 'get_group_msg_history' : 'get_friend_msg_history';
      const fetchPage = async anchorId => {
        const result = await call(action, { ...params, count: HISTORY_MAX_MESSAGES, ...(anchorId ? { message_id: Number(anchorId), reverse_order: true } : {}) }, 3500);
        if (!Array.isArray(result?.messages)) throw Error('Invalid QQ history response');
        return result.messages;
      };
      try {
        let entries = await fetchPage(anchor);
        if (anchor && !entries.length && !signal?.aborted) entries = await fetchPage();
        const triggerRow = triggerId && entries.find(row => String(row?.message_id) === triggerId);
        const triggerSeq = Number(triggerRow?.message_seq);
        const triggerAuthor = String(triggerRow?.user_id ?? triggerRow?.sender?.user_id);
        const ids = new Set();
        let transcripts;
        const rows = [];
        let excludedLegacyReply = false;
        for (const raw of [...entries].sort((a, b) => Number(a?.time) - Number(b?.time) || Number(a?.message_seq || 0) - Number(b?.message_seq || 0))) {
          if (!raw || raw.message_type !== source.kind) continue;
          const id = idOf(raw.message_id), userId = targetId(raw.user_id ?? raw.sender?.user_id);
          const self = userId === config.botQQ;
          if (!id || !userId || ids.has(id) || id === triggerId) continue;
          if (group ? String(raw.group_id) !== source.id : self ? String(raw.target_id) !== source.id : userId !== source.id) continue;
          const at = Number(raw.time) * 1000;
          if (!(at > from && at <= cutoff)) continue;
          // Private sequence numbers only order messages from the same sender.
          if (at === cutoff && !(triggerRow && (group || userId === triggerAuthor) && Number(raw.message_seq) < triggerSeq)) continue;
          const parsed = normalize(raw, config, maxPictures);
          if (!parsed) continue;
          ids.add(id);
          const receipt = receipts[`qq:${source.kind}:${source.id}:${id}`];
          if (!self) {
            const work = modeFor(parsed, config) === 'work';
            excludedLegacyReply = work && Boolean(receipt) && (!Object.hasOwn(receipt, 'excludeFromHistory')
              || receipt.state === 'failed-or-uncertain' || receipt.state === 'processing');
            if (work || /^\/model(?:\s|$)/i.test(parsed.commandText.trim()) || /^\/reset$/i.test(parsed.commandText.trim()) && ownerAccess(parsed, config)) continue;
          } else if (excluded.has(`${keyOf(source)}:${id}`) || excludedLegacyReply) continue;
          const stickerReply = self && stickerReplies.get(`${keyOf(source)}:${id}`);
          const mediaCount = stickerReply ? 0 : parsed.imageUrls.length;
          const voice = self && !stickerReply && voiceReplies.get(`${keyOf(source)}:${id}`);
          if (voice && !transcripts) {
            const local = await readJson(path.join(config.root, 'runtime/sessions', `${scope}.json`), []).catch(() => []);
            transcripts = new Map(local.filter(row => row.channel === 'qq' && row.role === 'assistant' && row.replyTo)
              .map(row => [`${row.replyTo}:${row.replyPart}`, row.text]));
          }
          let text = stickerReply
            ? formatSentStickerNote(stickerReply)
            : (parsed.text.trim() || (voice && transcripts.get(voice)) || (mediaCount ? '图片消息' : parsed.forwards.length ? '合并转发' :
              parsed.otherMedia.length ? '音频或视频消息' : '其他非文本消息'));
          let pictureDescribed = Boolean(stickerReply);
          if (!stickerReply && mediaCount) {
            const cached = await describer.getCached(imageCacheKeys(parsed));
            if (cached) {
              text = applyHistoryImageDescriptions(text, [cached], { isAssistant: self });
              pictureDescribed = true;
            }
          }
          rows.push({ ...origin, id, seq: Number(raw.message_seq) || 0, userId, peerId: group ? undefined : source.id, at, role: self ? 'assistant' : identity({ channel: 'qq', userId }, config),
            sender: parsed.sender, text: text.slice(0, 12000), sourceName: source.name, same: Boolean(same || scope === target),
            ...(parsed.replyToId ? { replyToId: parsed.replyToId } : {}),
            ...(parsed.atIds?.length ? { atIds: parsed.atIds } : {}),
            ...(stickerReply ? { stickerReply: true } : {}),
            ...(pictureDescribed ? { pictureDescribed: true } : {}),
            imageUrls: stickerReply ? [] : parsed.imageUrls, imageFiles: stickerReply ? [] : parsed.imageFiles, pictureCount: mediaCount });
        }
        return { same: Boolean((same || scope === target) && entries.length), rows };
      } catch { return null; }
    });
    signal?.throwIfAborted();
    const rows = readPages.flatMap(page => page?.rows || []);
    return { resetAt: resets[target] || 0, unavailable: readPages.filter(page => page === null).length, nativeRows: rows,
      merge: local => mergeQQHistory(local, { rows, cutoff, from: resets[target] || 0, sameSourceAvailable: readPages.some(page => page?.same) }),
      async attach(selected, options = {}) {
        const loader = prepareRawPictures || preparePictures;
        const saved = (options?.topicContext
          ? selectHistoryImageRows(selected, options.topicContext, options.trigger || message, options.settings)
          : selected.filter(row => row.pictureCount && !row.stickerReply && !(row.same && row.id === message.quotedMessageId))
            .sort((a, b) => Number(b.same) - Number(a.same) || b.at - a.at || (b.seq || 0) - (a.seq || 0)))
          .filter(row => !row.pictureDescribed)
          .slice(0, MAX_DESCRIBE_ROWS);
        if (loader && saved.length) {
          const pictureDeadline = AbortSignal.timeout(8000);
          const pictureSignal = signal ? AbortSignal.any([signal, pictureDeadline]) : pictureDeadline;
          await inParallel(saved, 2, async row => {
            if (pictureSignal.aborted) return;
            const scratch = { text: '', imageUrls: row.imageUrls.slice(0, 3), imageFiles: row.imageFiles.slice(0, 3), cleanup: [] };
            try {
              const files = await loader(scratch, pictureSignal);
              if (!files?.length || pictureSignal.aborted) return;
              const desc = await describe(files, row, pictureSignal);
              if (desc) {
                row.text = applyHistoryImageDescriptions(row.text, [desc], { isAssistant: row.role === 'assistant' });
                row.pictureDescribed = true;
              }
            } catch { /* Keep non-raw fallback text when history image description is unavailable. */ }
            finally {
              (message.cleanup ||= []).push(...scratch.cleanup, ...(scratch.images || []));
            }
          });
          signal?.throwIfAborted();
        }
        // Only direct input/quote images on the current turn remain as raw image inputs.
        return [...currentImages];
      } };
  };
}

export function mergeQQHistory(local, native) {
  const usable = local.filter(row => {
    const at = messageTime(row.at);
    return at > native.from && at < native.cutoff && (!native.sameSourceAvailable || row.channel === 'wechat');
  }).map(row => ({ ...row, same: true }));
  return recentHistory([...native.rows, ...usable], native.cutoff);
}
