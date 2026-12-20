import { currentTime } from '../lib/clock.mjs';
import { guestGuidanceLines, resolveMemoryPrompt } from '../lib/prompt-helpers.mjs';

const label = role => ({ OWNER: '主人', GUEST: '访客', assistant: '莉莉', schedule: '计划提醒' })[role] || '群友';
const singleLine = value => String(value ?? '').replace(/[\r\n]+/g, ' ').trim();
const displayName = sender => singleLine(sender?.card || sender?.nickname);
const beijing = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const body = value => String(value ?? '').split(/\r?\n/).map(line => `  ${line}`).join('\n');

export function chatRecords(rows) {
  return rows.map(row => {
    const name = displayName(row.sender || row);
    const at = row.at === undefined ? NaN : new Date(row.at).getTime();
    const source = row.kind === 'group' ? `QQ 群 ${row.groupId}${row.sourceName ? ` · ${singleLine(row.sourceName)}` : ''}`
      : row.kind === 'private' ? `QQ 私聊 · QQ ${row.peerId}${row.sourceName ? ` · ${singleLine(row.sourceName)}` : ''}`
      : row.channel === 'wechat' ? '当前微信私聊' : '';
    const where = source ? `来源：${source}${row.same === false ? '（其他会话）' : ''}\n` : '';
    const thread = row.threadId ? `所属话题：${row.threadId}${row.threadTitle ? ` · ${singleLine(row.threadTitle)}` : ''}\n` : '';
    const pictures = row.pictureNumbers?.length ? `\n附图编号：${row.pictureNumbers.join('、')}` : '';
    const omitted = row.pictureCaveat ? '\n部分或全部原图未随附，以实际编号为准。' : '';
    return `${where}${thread}角色：${label(row.role)}${name ? ` · ${name}` : ''}${row.userId && row.channel !== 'wechat' ? ` · QQ ${row.userId}` : ''}${Number.isFinite(at) ? ` · ${beijing.format(at)}` : ''}\n文本：\n${body(row.text)}${pictures}${omitted}`;
  }).join('\n\n');
}

function topicHistorySections(topicContext) {
  const { focusThread, focusMessages = [], recencyMessages = [], recencyMinutes = 3, otherThreads = [] } = topicContext;
  if (topicContext.mode === 'private') {
    if (focusThread) {
      const header = `当前时段话题（本轮私聊连续对话；话题 ${focusThread.id}：${singleLine(focusThread.title)}）`;
      return [`${header}\n\n${focusMessages.length ? chatRecords(focusMessages) : '（当前时段刚开启话题，暂无更早原话）'}`];
    }
    if (topicContext.hasPriorThreads) {
      return ['当前时段话题\n\n距上一段私聊已有较长间隔，本轮为新开话题，请直接围绕末尾触发消息自然回应，勿主动延续之前已结束时段的旧话题。'];
    }
    return [];
  }
  const sections = [];
  if (focusThread) {
    const header = `当前焦点话题（本轮回应主线，优先围绕此话题回答；话题 ${focusThread.id}：${singleLine(focusThread.title)}）`;
    sections.push(`${header}\n\n${focusMessages.length ? chatRecords(focusMessages) : '（当前轮次刚进入或切回该话题，暂无更早原话）'}`);
  } else {
    sections.push('当前焦点话题\n\n本轮未命中历史话题线程（可能是新开话题或独立提问），请直接围绕末尾触发消息自然回应。');
  }
  if (recencyMessages.length) {
    sections.push(`紧邻近景（最近 ${recencyMinutes} 分钟内群里其他话题的旁观消息，仅作现场氛围参考，勿把其中内容或图片当成当前焦点）\n\n${chatRecords(recencyMessages)}`);
  }
  if (otherThreads.length) {
    const lines = otherThreads.map(thread =>
      `- [${thread.id} · ${thread.status === 'active' ? '活跃' : '暂挂'} · ${beijing.format(thread.lastActiveAt)}] ${singleLine(thread.title)}：${singleLine(thread.summary)}`);
    sections.push(`本群其余活跃/挂起话题槽（仅作目录，勿主动串题）\n\n${lines.join('\n')}`);
  }
  return sections;
}

export function buildAgyPrompt(message, context, role, imageCount = 0) {
  const memory = resolveMemoryPrompt(context);
  const factLabel = row => row.tier === 'ephemeral' ? '记忆(今日小事)' : row.tier === 'core' ? '记忆(核心)' : '记忆';
  const memoryLines = [...memory.facts.map(row => [factLabel(row), row]), ...memory.todos.map(row => [row.done ? '已完成待办' : '未完成待办', row])]
    .map(([kind, row]) => `${kind} ${row.id}${row.date ? ` · ${row.date}` : ''}\n${body(row.text)}`);
  const notebook = message.autonomyNotebook;
  const contact = message.privateContact;
  const stickers = message.stickerCandidates || [];
  const reports = context.news?.reports || [];
  const speaker = displayName(message.sender);
  const historySections = context.topicContext
    ? topicHistorySections(context.topicContext)
    : (context.history.length ? [`近期聊天背景（当前会话，供理解本轮，回复目标见末尾）\n\n${chatRecords(context.history)}`] : []);
  const guestLines = guestGuidanceLines(role, message.kind, context.autonomous);
  return [
    `场合：${message.kind === 'group' ? 'QQ 群聊' : `${message.channel === 'qq' ? 'QQ' : '微信'}私聊`}`,
    contact ? ['私聊对象档案', `称呼：${singleLine(contact.name)}`, contact.relationship && `关系：${singleLine(contact.relationship)}`, contact.note && `补充：\n${body(contact.note)}`].filter(Boolean).join('\n') : '',
    ...guestLines,
    memoryLines.length ? `本轮召回的长期记忆\n\n${memoryLines.join('\n\n')}` : '',
    context.compacts?.length ? `其他会话近期动态（仅 compact 摘要，非当前会话；勿把其他会话的图片或话题混入当前会话）\n\n${context.compacts.map(item => {
      const at = Number.isFinite(item.at) ? ` · ${beijing.format(item.at)}` : '';
      return `${singleLine(item.label || item.scope)}${at}\n  ${singleLine(item.compact)}`;
    }).join('\n\n')}` : '',
    ...historySections,
    context.nativeUnavailable ? `有 ${context.nativeUnavailable} 个 QQ 会话暂时未取到历史。` : '',
    reports.length ? `已投递的近期资讯\n\n${reports.map(report => [
      `报告编号：${report.id} · ${report.itemCount} 条${context.news.current?.reportId === report.id ? ' · 当前话题' : ''}`,
      ...report.missingParts.map(part => `此前发出的摘要第 ${part.part + 1} 段：\n${body(part.text)}`),
    ].join('\n')).join('\n\n')}` : '',
    notebook?.goal?.text || notebook?.diary?.length ? ['当前会话本子', notebook.goal?.text && `目标：${notebook.goal.text}`,
      ...(notebook.diary || []).map(item => `日记：\n${body(item.text)}`)].filter(Boolean).join('\n') : '',
    stickers.length ? `表情包候选。合适时可在末尾内部块选一个 stickerId。\n${stickers.map(sticker => `${sticker.id} · ${sticker.caption}${sticker.tags?.length ? ` · ${sticker.tags.join('、')}` : ''}`).join('\n')}` : '',
    message.kind === 'group' && !context.autonomous ? '群聊没有必要接话时可以静默。' : '',
    currentTime(),
    [context.automated ? '本轮触发（当前轮次的回应目标）' : '本轮触发消息（需要回应的这一条）', `角色：${context.autonomous ? '自主醒来' : context.automated ? '计划提醒' : label(role)}`,
      speaker && `发言人：${speaker}`, message.channel === 'qq' && message.userId && `QQ 号：${message.userId}`, imageCount && `附图：${imageCount} 张`,
      `文本：\n${body(message.text)}`].filter(Boolean).join('\n'),
  ].filter(Boolean).join('\n\n');
}
