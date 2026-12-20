const $ = id => document.getElementById(id);
const requestedTab = new URL(location.href).searchParams.get('tab');
const tab = ['overview', 'logs', 'schedules', 'memory', 'contacts', 'stickers', 'wake', 'topics', 'group-reply', 'bilibot'].includes(requestedTab) ? requestedTab : 'overview';
const fragment = location.hash.slice(1);
if (/^[0-9a-f]{64}$/.test(fragment)) {
  sessionStorage.setItem('harmonia-plugin-access', fragment);
  history.replaceState(null, '', location.pathname + location.search);
}
const token = sessionStorage.getItem('harmonia-plugin-access');
$(tab).hidden = false;
$(`nav-${tab}`).setAttribute('aria-current', 'page');

async function api(payload, suffix = '') {
  if (!token) throw new Error('请通过项目根目录的 manage-console.bat 打开。');
  const response = await fetch(`/plugins/api/${tab}${suffix}`, {
    headers: { Authorization: `Bearer ${token}`, ...(payload ? { 'Content-Type': 'application/json' } : {}) },
    ...(payload ? { method: 'POST', body: JSON.stringify(payload) } : {}),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || '请求失败。');
  return result;
}
function element(tag, text, parent, className) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  node.textContent = text;
  parent.append(node);
  return node;
}
function action(text, parent, callback, className = 'secondary') {
  const button = element('button', text, parent, className);
  button.type = 'button';
  button.addEventListener('click', () => void perform(button, callback));
}
function notice(text, error = false, target = $('notice')) {
  target.textContent = text;
  target.hidden = !text;
  target.toggleAttribute('data-error', error);
}
async function perform(button, callback, errorTarget) {
  if (button) button.disabled = true;
  notice('', false, errorTarget);
  try { await callback(); }
  catch (error) { notice(error.message, true, errorTarget); }
  finally { if (button) button.disabled = false; }
}
const date = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short', timeZone: 'Asia/Shanghai', hour12: false });
const time = value => value && Number.isFinite(new Date(value).getTime()) ? date.format(new Date(value)) : '—';
const today = () => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(new Date());
const runLabels = { processing: '推理中', sent: '已确认发送', silent: '本轮静默', blocked: '审核拦截', cancelled: '已取消', interrupted: '服务中断', 'failed-or-uncertain': '失败或投递未确认' };
const reasons = { WAKE_CANCELLED: '环境变化或已关闭', reset: '会话重置', 'rejected-or-invalid': '审核未通过', 'input/rejected-or-invalid': '群聊语境审核未通过', 'input/review-unavailable': '群聊语境审核服务不可用', 'prepare/Error': '准备阶段异常', 'send/Error': '发送阶段异常', 'review-unavailable': '审核服务不可用', 'prepare/WAKE_NO_GROUP_CONTEXT': '近期群聊上下文不足', 'moderation/WAKE_NO_GROUP_CONTEXT': '近期群聊上下文不足', 'no-receipt': '暂无执行回执' };

function renderWake({ settings, quota, boredom, lastTickAt, runs, notebooks }) {
  const counts = quota?.day === today() ? quota : { private: 0, group: 0 };
  const friendCounts = Object.values(counts.friends || {});
  const friendTotal = friendCounts.reduce((sum, count) => sum + count, 0);
  $('wake-summary').textContent = `${settings.enabled ? '已启用' : '已暂停'} · 今日主人 ${counts.private}/${settings.maxPrivatePerDay} · 好友 ${friendCounts.length} 人共 ${friendTotal} 次（每人最多 ${settings.maxPrivatePerDay} 次） · 群聊 ${counts.group}/${settings.maxGroupPerDay} · 无聊值 ${boredom ?? 0} · 最近检查 ${time(lastTickAt)}`;
  for (const input of $('settings').querySelectorAll('input')) {
    if (input.type === 'checkbox') input.checked = settings[input.name];
    else input.value = settings[input.name];
  }
  $('runs').replaceChildren();
  for (const run of runs || []) {
    const row = element('tr', '', $('runs'));
    for (const value of [time(run.at), ({ private: '主人私聊', friend: 'QQ 好友私聊', group: '白名单群' })[run.target] || '—', runLabels[run.state] || run.state, reasons[run.reason] || run.reason || '—']) element('td', value, row);
  }
  if (!runs?.length) element('td', '还没有醒来记录。', element('tr', '', $('runs'))).colSpan = 4;
  $('notebooks').replaceChildren();
  for (const [scope, book] of Object.entries(notebooks || {})) {
    const details = element('details', '', $('notebooks'));
    element('summary', scope === 'owner-private' ? '主人私聊' : scope.replace('qq-group-', '群 '), details);
    if (book.goal?.text) element('p', `${book.goal.date} · ${book.goal.text}`, details);
    for (const row of [...(book.diary || [])].reverse()) element('p', `${time(row.at)} · ${row.text}`, details);
  }
  if (!$('notebooks').children.length) element('p', '还没有目标或日记。', $('notebooks'));
}

let memories, record, memoryForgetSettings, memoryForgetMeta = {};
const isBiliWatchRow = row => {
  const meta = memoryForgetMeta?.[String(row.id)];
  if (meta?.category === 'bili_watch') return true;
  const bili = row?.bili;
  if (bili && typeof bili === 'object') {
    const tid = String(bili.thread_id || '');
    if (bili.memory_type === 'video' || Boolean(bili.bvid) || ['proactive_watch', 'special_follow_watch'].includes(tid) || tid.startsWith('video:')) return true;
  }
  return row?.source?.channel === 'bilibili' && /^(?:proactive_watch_|special_follow_watch_|video:)/.test(String(row?.source?.messageId || ''));
};
function renderMemoryForget({ autoForget, forgetState, forgetMeta }) {
  memoryForgetSettings = autoForget || null;
  memoryForgetMeta = forgetMeta?.items || {};
  const form = $('memory-forget-form');
  if (!autoForget) {
    form.hidden = true;
    return;
  }
  form.hidden = false;
  for (const input of form.querySelectorAll('input')) {
    if (input.type === 'checkbox') input.checked = Boolean(autoForget[input.name]);
    else if (autoForget[input.name] !== undefined) input.value = autoForget[input.name];
  }
  const items = Object.values(memoryForgetMeta);
  const biliItems = items.filter(item => item.category === 'bili_watch');
  const ephemeralItems = items.filter(item => item.category === 'ephemeral');
  const expiredBili = autoForget.biliWatchEnabled
    ? biliItems.filter(item => item.ageDays > autoForget.biliWatchMaxAgeDays).length
    : 0;
  const expiredEphemeral = autoForget.ephemeralEnabled
    ? ephemeralItems.filter(item => item.ageDays > autoForget.ephemeralMaxAgeDays).length
    : 0;
  const summaryParts = [
    autoForget.enabled ? '自动遗忘已启用' : '自动遗忘已暂停',
    `日常小事 ${ephemeralItems.length} 条${expiredEphemeral ? `（其中 ${expiredEphemeral} 条已超过 ${autoForget.ephemeralMaxAgeDays} 天）` : ''}`,
    biliItems.length ? `旧 B 站看片 ${biliItems.length} 条${expiredBili ? `（其中 ${expiredBili} 条已超过 ${autoForget.biliWatchMaxAgeDays} 天）` : ''}` : '',
    `累计已自动遗忘 ${forgetState?.totalForgotten || 0} 条（日常小事 ${forgetState?.totalEphemeralForgotten || 0} 条）`,
    `上次清理 ${time(forgetState?.lastRunAt)}`,
  ].filter(Boolean);
  $('memory-forget-summary').textContent = summaryParts.join(' · ');
}
function renderMemories() {
  const list = $('memories');
  list.replaceChildren();
  const query = $('filter').value.trim().toLocaleLowerCase();
  const categoryFilter = $('memory-category').value;
  for (const [collection, rows] of Object.entries(memories || {})) {
    if (!Array.isArray(rows)) continue;
    for (const row of rows) {
      const biliWatch = collection === 'facts' && isBiliWatchRow(row);
      const tier = collection === 'facts' && !biliWatch ? (row.tier === 'ephemeral' ? 'ephemeral' : row.tier === 'core' ? 'core' : 'normal') : '';
      if (categoryFilter === 'bili_watch' && !biliWatch) continue;
      if (categoryFilter === 'ephemeral' && tier !== 'ephemeral') continue;
      if (categoryFilter === 'core' && tier !== 'core') continue;
      if (categoryFilter === 'facts' && (collection !== 'facts' || biliWatch || tier !== 'normal')) continue;
      if (categoryFilter === 'todos' && collection !== 'todos') continue;
      if (query && !`${row.id} ${row.text}`.toLocaleLowerCase().includes(query)) continue;
      const meta = memoryForgetMeta?.[String(row.id)];
      const kindLabel = biliWatch ? 'B 站看片' : collection === 'todos' ? (row.done ? '待办已完成' : '待办未完成') : tier === 'ephemeral' ? '日常小事' : tier === 'core' ? '核心记忆' : '事实';
      const impLabel = meta ? `重要度 ${Math.round(meta.importance * 100)}%${(biliWatch || tier === 'ephemeral') ? '（最易遗忘）' : tier === 'core' ? '（受保护）' : ''}` : '';
      const card = element('article', '', list);
      element('div', [`#${row.id}`, kindLabel, impLabel, time(row.at)].filter(Boolean).join(' · '), card, 'meta');
      element('p', row.text, card);
      const actions = element('div', '', card, 'actions');
      action('编辑', actions, () => edit(row, collection));
      action('遗忘', actions, async () => {
        if (!confirm(`确认遗忘记忆 #${row.id}？`)) return;
        await api({ action: 'forget', id: row.id, expected: row.text });
        await refresh();
        notice('已遗忘。');
      }, 'secondary danger');
    }
  }
  if (!list.children.length) element('p', '没有匹配的记忆。', list);
}
function statusCard(parent, title, label, tone, detail, link) {
  const card = element('div', '', parent, 'status-card');
  const heading = element('strong', '', card);
  if (link) element('a', title, heading).href = `?tab=${link}`;
  else heading.textContent = title;
  const badge = element('span', label, card, 'health-badge');
  badge.dataset.tone = tone;
  if (detail) element('small', detail, card);
}
const enabled = (status, hasService = true) => hasService && status === 'ready' ? ['正常', 'good'] : hasService && status === 'unavailable' ? ['不可用', 'warn'] : ['未启用', ''];
const wechatLabels = { polling: '轮询中', 'login-required': '需要登录', unavailable: '不可用', disabled: '已关闭' };
const startupLabels = { connected: '已接入 QQ', 'waiting-for-attachment': '等待接入 QQ', 'waiting-for-bot-QQ-login': '等待 QQ 登录',
  'attachment-started': '正在接入 QQ', 'attachment-failed': 'QQ 接入失败', 'attachment-needs-attention': 'QQ 接入需要处理' };
let overviewRequest = 0;
function overviewSwitch(name, onText, offText) {
  const input = $(`${name}-toggle`), state = $(`${name}-state`);
  let saved, saving = false, writable = false;
  const render = () => {
    input.checked = saved === true;
    input.disabled = !writable;
    state.textContent = saved === undefined ? '设置暂不可用' : `${saved ? onText : offText}${writable ? '' : ' · 无法修改'}`;
  };
  input.addEventListener('change', () => {
    if (saving || !writable) return;
    const enabled = input.checked;
    saving = true;
    input.disabled = true;
    state.textContent = '正在保存';
    void perform(null, async () => {
      try { saved = (await api({ enabled }, `/${name}`)).enabled; }
      finally {
        overviewRequest++;
        saving = false;
        render();
      }
    });
  });
  return setting => {
    if (saving) return;
    saved = setting?.enabled;
    writable = typeof saved === 'boolean' && setting.writable !== false;
    render();
  };
}
const renderModerationSwitch = overviewSwitch('group-moderation', '已开启 · GPT Terra Low', '已关闭 · 跳过 Terra 审核');
const renderMemoryForgetSwitch = overviewSwitch('memory-forget', '已开启 · 日常小事优先遗忘', '已关闭 · 仅手动或由模型遗忘');
const toPct = ratio => Number((Number(ratio || 0) * 100).toFixed(2));
const toRatio = pct => Number((Math.min(100, Math.max(0, Number(pct))) / 100).toFixed(4));
function renderOverview({ status, links, startup, groupModeration, memoryForget, groupReply }) {
  renderModerationSwitch(groupModeration);
  renderMemoryForgetSwitch(memoryForget);
  const warnings = !status.brainReady || status.qqEnabled && !status.qqConnected || ['unavailable', 'login-required'].includes(status.wechat);
  $('overview-updated').textContent = `更新于 ${time(Date.now())}`;
  $('bridge-status').textContent = 'Harmonia 桥接在线';
  $('bridge-details').textContent = `启动于 ${time(status.startedAt)}${startup.checkedAt ? ` · 自启检查 ${time(startup.checkedAt)}${startup.hasError ? '（有异常）' : ''}` : ''}`;
  const badge = $('bridge-badge');
  badge.hidden = false;
  badge.dataset.tone = warnings ? 'warn' : 'good';
  badge.textContent = warnings ? '部分通道待检查' : '运行正常';
  const channels = $('channel-cards');
  channels.replaceChildren();
  statusCard(channels, 'Antigravity 推理', status.brainReady ? '已配置' : '模型不可用', status.brainReady ? 'good' : 'warn', status.model);
  statusCard(channels, 'QQ', status.qqConnected ? '已连接' : status.qqEnabled ? '未连接' : '已关闭', status.qqConnected ? 'good' : status.qqEnabled ? 'warn' : '', status.qqConnected ? 'OneBot 反向连接' : startupLabels[startup.qq]);
  statusCard(channels, '微信', wechatLabels[status.wechat] || '初始化中', status.wechat === 'polling' ? 'good' : status.wechat === 'disabled' ? '' : 'warn', 'iLink');
  const delivered = $('delivery-counts');
  delivered.replaceChildren();
  for (const [label, value] of [['处理完成', status.completed], ['失败或未确认', status.failed], ['审核拦截', status.blocked]]) {
    const metric = element('div', '', delivered);
    element('strong', String(value ?? 0), metric);
    element('small', label, metric);
  }
  if (links.snowluma) {
    const link = $('snowluma-entry');
    link.href = links.snowluma;
    link.hidden = false;
  }
  const plugins = $('plugin-cards');
  plugins.replaceChildren();
  statusCard(plugins, '自主醒来', ...enabled(status.wake), '', 'wake');
  statusCard(plugins, '话题管理', ...enabled(status.topics), status.topics === 'ready' ? '群聊多线程 + 私聊时间分段' : '', 'topics');
  statusCard(plugins, '群聊接话',
    groupReply ? (groupReply.groupCount ? `${groupReply.groupCount} 个群` : '未设白名单群') : '未启用',
    groupReply?.groupCount ? 'good' : '',
    groupReply ? `普通 ${toPct(groupReply.defaultGuestProbability)}% / 主人 ${toPct(groupReply.defaultOwnerProbability)}%${groupReply.customCount ? ` · ${groupReply.customCount} 群自定义` : ''}` : '',
    'group-reply');
  const memory = status.memory;
  const memoryDetail = [
    memory?.records !== undefined ? `${memory.records} 条记忆` : '',
    memoryForget ? (memoryForget.enabled ? `自动遗忘（小事 ${memoryForget.ephemeralMaxAgeDays ?? 1} 天）` : '自动遗忘已关闭') : '',
  ].filter(Boolean).join(' · ');
  statusCard(plugins, 'LivingMemory', ...enabled(memory?.unavailable ? 'unavailable' : memory ? 'ready' : undefined),
    memoryDetail, 'memory');
  statusCard(plugins, '表情包', ...enabled(status.stickers), '', 'stickers');
  statusCard(plugins, '计划任务', ...enabled(status.schedule), '含早晚报', 'schedules');
  statusCard(plugins, 'B 站 AI Bot', ...enabled(status.bilibot), '', 'bilibot');
}

const deliveryStates = { completed: '处理完成', blocked: '审核拦截', processing: '处理中', cancelled: '已取消', 'failed-or-uncertain': '失败或未确认' };
const deliveryStages = { prepare: '资料准备', brain: '推理', send: '发送', moderation: '审核' };
let logs = [], logMissing = false, logRequest = 0;
function renderLogs() {
  const filter = $('log-filter').value.trim().toLowerCase();
  const source = $('log-source');
  const records = $('log-records');
  const scrollTop = records.scrollTop;
  records.replaceChildren();
  $('log-caption').textContent = source.selectedOptions[0].textContent;
  let visible = 0;
  for (const row of logs) {
    const message = row.text || [row.channel === 'qq' ? 'QQ' : '微信', deliveryStates[row.state], deliveryStages[row.stage] || row.stage, row.code].filter(Boolean).join(' · ');
    if (filter && !`${message} ${row.state || ''} ${row.stage || ''}`.toLowerCase().includes(filter)) continue;
    const line = element('div', '', records, 'log-row');
    if (row.at) element('time', time(row.at), line, 'log-time').dateTime = row.at;
    element('span', message, line);
    visible++;
  }
  $('log-count').textContent = `${visible} 条`;
  if (!visible) element('p', logMissing ? '当前没有这个日志文件。' : filter ? '没有符合筛选条件的记录。' : '暂时没有记录。', records, 'log-empty');
  records.scrollTop = scrollTop;
}
const scheduleStates = { ...deliveryStates, active: '等待触发', running: '执行中', installing: '安装中', completed: '已完成',
  expired: '已过期', failed: '失败', 'rate-limited': '达到限制' };
const triggerLabels = { at: '指定时间', daily: '每天', weekly: '每周', calendar: '日历', message: '聊天消息', inactivity: '聊天静默',
  idle: '本机空闲', logon: 'Windows 登录', eventlog: '系统事件', registration: '注册时' };
function renderSchedules({ tasks }) {
  const records = $('schedule-records');
  records.replaceChildren();
  for (const task of tasks) {
    const row = element('tr', '', records);
    const title = element('td', '', row);
    element('strong', task.title, title);
    if (task.skill) element('div', task.skill, title, 'meta');
    element('td', triggerLabels[task.trigger] || task.trigger || '—', row);
    element('td', scheduleStates[task.state] || task.state, row);
    element('td', task.maxRuns == null ? String(task.runCount) : `${task.runCount} / ${task.maxRuns}`, row);
    element('td', time(task.lastAt), row);
  }
  if (!tasks.length) element('td', '还没有计划任务。', element('tr', '', records)).colSpan = 5;
}

let stickerRows = [], shown = 24, editingSticker, stickerEditRequest, stickerEditUrl;
const thumbnailUrls = new Set();
let thumbnailRequests;
async function stickerPreview(id, image, signal, urlStore = thumbnailUrls) {
  try {
    const response = await fetch(`/plugins/api/stickers/image/${id}`, { headers: { Authorization: `Bearer ${token}` }, signal });
    if (!response.ok) return;
    const bytes = await response.blob();
    if (signal.aborted) return;
    const url = URL.createObjectURL(bytes);
    urlStore.add(url);
    image.src = url;
    image.hidden = false;
    return url;
  } catch { /* The caption remains usable if the preview is unavailable. */ }
}
const stickerSourceLabel = row => (row.groupId && /^\d+$/.test(row.groupId) ? `来源群 ${row.groupId}` : '手动/私聊收藏');
function editSticker(row) {
  editingSticker = row;
  stickerEditRequest?.abort();
  if (stickerEditUrl) {
    URL.revokeObjectURL(stickerEditUrl);
    stickerEditUrl = null;
  }
  const preview = $('sticker-edit-preview');
  preview.removeAttribute('src');
  preview.hidden = true;
  stickerEditRequest = new AbortController();
  const editUrls = new Set();
  void stickerPreview(row.id, preview, stickerEditRequest.signal, editUrls).then(url => {
    if (url) stickerEditUrl = url;
  });
  $('sticker-edit-title').textContent = `编辑表情说明 #${row.id}`;
  $('sticker-edit-meta').textContent = `${stickerSourceLabel(row)} · 收录于 ${time(row.created)} · 已发送 ${row.used} 次${row.used > 0 && row.lastSent ? ` · 最近发送 ${time(row.lastSent)}` : ''}${row.whitelist ? ' · 14天免删白名单' : ''}`;
  const fields = $('sticker-form').elements;
  fields.caption.value = row.caption;
  fields.tags.value = row.tags.join('、');
  fields.whitelist.checked = Boolean(row.whitelist);
  notice('', false, $('sticker-error'));
  $('sticker-editor').showModal();
  fields.caption.focus();
}
function renderStickers() {
  const parent = $('sticker-records');
  thumbnailRequests?.abort();
  thumbnailRequests = new AbortController();
  for (const url of thumbnailUrls) URL.revokeObjectURL(url);
  thumbnailUrls.clear();
  parent.replaceChildren();
  const query = $('sticker-filter').value.trim().toLowerCase();
  const mode = $('sticker-state').value;
  const filtered = stickerRows.filter(row => (mode === 'whitelist' ? row.state === 'active' && row.whitelist : row.state === mode) &&
    `${row.id} ${row.groupId} ${row.caption} ${row.tags.join(' ')} ${row.whitelist ? '白名单' : ''}`.toLowerCase().includes(query));
  for (const row of filtered.slice(0, shown)) {
    const card = element('article', '', parent, 'sticker-card');
    if (row.state === 'active') {
      const image = element('img', '', card);
      image.alt = '';
      void stickerPreview(row.id, image, thumbnailRequests.signal);
    }
    const details = element('div', '', card);
    element('div', `#${row.id} · ${stickerSourceLabel(row)} · ${time(row.created)} · 已发送 ${row.used} 次${row.used > 0 && row.lastSent ? ` · 最近发送 ${time(row.lastSent)}` : ''}${row.whitelist ? ' · 白名单（免14天清理）' : ''}`, details, 'meta');
    element('p', row.caption, details);
    if (row.tags.length) element('p', row.tags.join(' · '), details, 'meta');
    if (row.state === 'active') {
      const actions = element('div', '', details, 'actions');
      action(row.whitelist ? '移出白名单' : '加入白名单', actions, async () => {
        await api({ action: 'whitelist', id: row.id, whitelist: !row.whitelist });
        await refresh();
        notice(row.whitelist ? '已移出 14 天免删白名单。' : '已加入 14 天免删白名单。');
      });
      action('编辑说明', actions, () => editSticker(row));
      action('删除并屏蔽', actions, async () => {
        if (!confirm(`删除并屏蔽 #${row.id}？今后群内发来同一张图片也不会再自动收录。`)) return;
        await api({ action: 'block', id: row.id });
        await refresh();
        notice('已删除并屏蔽。');
      }, 'secondary danger');
    }
  }
  if (!filtered.length) element('p', query ? '没有匹配的表情。' : mode === 'active' ? '还没有收录表情。' : mode === 'whitelist' ? '还没有白名单表情。' : '还没有屏蔽记录。', parent);
  $('more-stickers').hidden = filtered.length <= shown;
}
function renderTopicThreads(container, sessions, emptyText, isPrivate) {
  container.replaceChildren();
  for (const session of sessions || []) {
    const details = element('details', '', container);
    details.open = true;
    const title = isPrivate
      ? `${session.label || session.scope} · ${session.threads.length} 个时间话题段 · 索引 ${session.messageCount} 条消息`
      : `群 ${session.groupId} · ${session.threads.length} 个话题槽 · 索引 ${session.messageCount} 条消息`;
    element('summary', title, details);
    for (const thread of session.threads) {
      const card = element('article', '', details);
      element('div', `${thread.id} · ${thread.status === 'active' ? '当前活跃' : '已翻篇/暂挂'} · ${thread.messageCount} 条 · ${time(thread.lastActiveAt)}`, card, 'meta');
      element('strong', thread.title, card);
      if (thread.summary && thread.summary !== thread.title) element('p', thread.summary, card);
      if (thread.keywords?.length) element('div', `关键词：${thread.keywords.join('、')}`, card, 'meta');
    }
    if (!session.threads.length) element('p', '当前没有记录到话题段。', details, 'meta');
    const actions = element('div', '', details, 'actions');
    const label = isPrivate ? (session.label || session.scope) : `群 ${session.groupId}`;
    action(isPrivate ? '清空该私聊话题段' : '清空该群话题槽', actions, async () => {
      if (!confirm(`确认清空${label}的话题索引？（不影响 LivingMemory 长期记忆）`)) return;
      renderTopics(await api(isPrivate ? { action: 'clear', scope: session.scope } : { action: 'clear', groupId: session.groupId }));
      notice(`已清空${label}的话题索引。`);
    }, 'secondary danger');
  }
  if (!sessions?.length) element('p', emptyText, container, 'meta');
}
function renderTopics({ settings, groups, privates = [] }) {
  const totalGroupThreads = (groups || []).reduce((sum, group) => sum + (group.threads?.length || 0), 0);
  const totalPrivateThreads = (privates || []).reduce((sum, item) => sum + (item.threads?.length || 0), 0);
  $('topic-summary').textContent = `${settings.enabled ? '已启用' : '已关闭'} · 私聊间隔 ${settings.privateGapMinutes ?? 60} 分钟 · 群近景 ${settings.recencyMinutes} 分钟 / 最多 ${settings.recencyMessages} 条 · 焦点展开 ${settings.focusMessages} 条 · 私聊 ${privates.length} 个会话 ${totalPrivateThreads} 段 / 群聊 ${groups?.length || 0} 个群 ${totalGroupThreads} 槽`;
  for (const input of $('topic-settings').querySelectorAll('input')) {
    if (input.type === 'checkbox') input.checked = Boolean(settings[input.name]);
    else input.value = settings[input.name];
  }
  renderTopicThreads($('topic-privates'), privates, '当前还没有记录到私聊时间话题段。', true);
  renderTopicThreads($('topic-groups'), groups, '当前还没有记录到群聊话题槽。', false);
}

const GUEST_PRESETS = [[0, '0% 静默'], [5, '5%'], [10, '10%'], [20, '20%'], [50, '50%'], [100, '100%']];
const OWNER_PRESETS = [[0, '0% 静默'], [10, '10%'], [20, '20%'], [40, '40%'], [70, '70%'], [100, '100%']];
let groupReplyData = null;
const groupDrafts = new Map();

function syncProbRange(range, pct) {
  range.value = String(pct);
  range.style.setProperty('--pct', `${Math.min(100, Math.max(0, pct))}%`);
}
function parsePctValue(raw) {
  const value = Number(raw);
  if (String(raw).trim() === '' || !Number.isFinite(value) || value < 0 || value > 100) {
    throw new Error('接话概率必须在 0% 到 100% 之间。');
  }
  return toRatio(value);
}
function fillPresetButtons(container, presets, onSelect) {
  container.replaceChildren();
  const buttons = [];
  for (const [pct, label] of presets) {
    const button = element('button', label, container, 'prob-preset');
    button.type = 'button';
    button.dataset.pct = String(pct);
    button.addEventListener('click', () => onSelect(pct));
    buttons.push(button);
  }
  return buttons;
}
function bindDefaultProbability(prefix, presets) {
  const range = $(`${prefix}-range`), number = $(`${prefix}-number`), badge = $(`${prefix}-badge`);
  const buttons = fillPresetButtons($(`${prefix}-presets`), presets, pct => applyPct(pct, true));
  const updateVisual = pct => {
    syncProbRange(range, pct);
    badge.textContent = `${pct}%`;
    badge.dataset.mode = pct === 0 ? 'zero' : 'custom';
    for (const button of buttons) button.setAttribute('aria-pressed', String(Number(button.dataset.pct) === pct));
  };
  const applyPct = (pct, syncInput = true) => {
    if (syncInput) number.value = String(pct);
    updateVisual(pct);
  };
  range.addEventListener('input', () => applyPct(Number(range.value), true));
  number.addEventListener('input', () => {
    if (number.value.trim() === '') return;
    const value = Number(number.value);
    if (Number.isFinite(value) && value >= 0 && value <= 100) updateVisual(Number(value.toFixed(2)));
  });
  return {
    setRatio: ratio => applyPct(toPct(ratio), true),
    readRatio: () => parsePctValue(number.value),
  };
}
const defaultGuestControl = bindDefaultProbability('default-guest', GUEST_PRESETS);
const defaultOwnerControl = bindDefaultProbability('default-owner', OWNER_PRESETS);

function updateGroupReplySaveAll() {
  const button = $('group-reply-save-all');
  button.disabled = groupDrafts.size === 0;
  button.textContent = groupDrafts.size ? `保存全部修改 (${groupDrafts.size})` : '保存全部修改';
}
function renderGroupReplyList() {
  if (!groupReplyData) return;
  const { settings, groups } = groupReplyData;
  const list = $('group-reply-list');
  list.replaceChildren();
  updateGroupReplySaveAll();
  if (!groups.length) {
    element('p', '当前未配置白名单 QQ 群（config/.env 中的 QQ_GROUP_ALLOWLIST 为空）。配置后重启桥接即可在此单独调整。', list, 'meta');
    return;
  }
  const query = $('group-reply-filter').value.trim().toLowerCase();
  const mode = $('group-reply-mode').value;
  const filtered = groups.filter(group => {
    const draft = groupDrafts.get(group.groupId);
    const guestOverride = draft ? draft.guestProbability : group.guestProbability;
    const ownerOverride = draft ? draft.ownerProbability : group.ownerProbability;
    const customized = guestOverride !== null || ownerOverride !== null;
    const effGuest = guestOverride ?? settings.defaultGuestProbability;
    const effOwner = ownerOverride ?? settings.defaultOwnerProbability;
    if (mode === 'custom' && !customized) return false;
    if (mode === 'inherited' && customized) return false;
    if (mode === 'silent' && (effGuest > 0 || effOwner > 0)) return false;
    if (!query) return true;
    return `${group.groupId} ${group.name || ''} ${group.remark || ''}`.toLowerCase().includes(query);
  });
  if (!filtered.length) {
    element('p', '没有符合筛选条件的群聊。', list, 'meta');
    return;
  }
  for (const group of filtered) {
    const saved = { guestProbability: group.guestProbability, ownerProbability: group.ownerProbability };
    const draft = groupDrafts.has(group.groupId) ? { ...groupDrafts.get(group.groupId) } : { ...saved };
    const card = element('article', '', list, 'group-reply-card');
    const head = element('div', '', card, 'group-reply-head');
    const titleWrap = element('div', '', head);
    element('strong', group.name || group.remark || `群 ${group.groupId}`, titleWrap);
    const subParts = [`群号 ${group.groupId}`];
    if (group.remark && group.remark !== group.name) subParts.push(`备注：${group.remark}`);
    if (group.memberCount !== undefined) subParts.push(`${group.memberCount} 人`);
    element('div', subParts.join(' · '), titleWrap, 'meta');
    const badge = element('span', '', head, 'health-badge');
    const fieldValidators = [];
    const fieldSyncs = [];
    let saveButton, resetButton;
    const syncCardState = () => {
      const dirty = draft.guestProbability !== saved.guestProbability || draft.ownerProbability !== saved.ownerProbability;
      if (dirty) groupDrafts.set(group.groupId, { ...draft });
      else groupDrafts.delete(group.groupId);
      const customized = draft.guestProbability !== null || draft.ownerProbability !== null;
      card.dataset.dirty = String(dirty);
      badge.textContent = dirty ? '未保存更改' : customized ? '已自定义' : '跟随全局默认';
      badge.dataset.tone = dirty ? 'warn' : customized ? 'accent' : '';
      saveButton.className = dirty ? '' : 'secondary';
      saveButton.textContent = dirty ? '保存修改' : '保存此群';
      resetButton.disabled = !customized && !dirty;
      for (const sync of fieldSyncs) sync();
      updateGroupReplySaveAll();
    };
    const buildField = (key, title, fallbackRatio, presets) => {
      const box = element('div', '', card, 'prob-control');
      const rowHead = element('div', '', box, 'prob-head');
      const label = element('span', title, rowHead, 'prob-label');
      const meta = element('div', '', rowHead, 'prob-head-meta');
      const pill = element('span', '', meta, 'prob-value-pill');
      const inlineReset = element('button', '改回默认', meta, 'prob-inline-reset');
      inlineReset.type = 'button';
      const sliderRow = element('div', '', box, 'prob-slider-row');
      const range = element('input', '', sliderRow, 'prob-range');
      range.type = 'range'; range.min = '0'; range.max = '100'; range.step = '1';
      range.setAttribute('aria-label', `${group.groupId} ${title}滑块`);
      const numWrap = element('div', '', sliderRow, 'prob-number-wrap');
      const num = element('input', '', numWrap, 'prob-number');
      num.type = 'number'; num.min = '0'; num.max = '100'; num.step = '0.01';
      num.setAttribute('aria-label', `${group.groupId} ${title}百分比`);
      element('span', '%', numWrap);
      label.title = title;
      const presetButtons = fillPresetButtons(element('div', '', box, 'prob-presets'), presets, pct => {
        draft[key] = toRatio(pct);
        num.value = String(pct);
        syncCardState();
      });
      const syncField = (updateNumber = true) => {
        const isCustom = draft[key] !== null;
        const pct = toPct(isCustom ? draft[key] : fallbackRatio);
        syncProbRange(range, pct);
        if (updateNumber && document.activeElement !== num) num.value = String(pct);
        pill.textContent = `${pct}% · ${isCustom ? '自定义' : '默认'}`;
        pill.dataset.mode = pct === 0 ? 'zero' : isCustom ? 'custom' : 'inherited';
        inlineReset.hidden = !isCustom;
        for (const button of presetButtons) button.setAttribute('aria-pressed', String(Number(button.dataset.pct) === pct));
      };
      range.addEventListener('input', () => {
        const pct = Number(range.value);
        draft[key] = toRatio(pct);
        num.value = String(pct);
        syncCardState();
      });
      num.addEventListener('input', () => {
        if (num.value.trim() === '') return;
        const value = Number(num.value);
        if (Number.isFinite(value) && value >= 0 && value <= 100) {
          draft[key] = toRatio(value);
          syncCardState();
        }
      });
      inlineReset.addEventListener('click', () => {
        draft[key] = null;
        num.value = String(toPct(fallbackRatio));
        syncCardState();
      });
      fieldValidators.push(() => {
        draft[key] = num.value.trim() !== '' && draft[key] === null && Number(num.value) === toPct(fallbackRatio)
          ? null : parsePctValue(num.value);
      });
      fieldSyncs.push(syncField);
    };
    buildField('guestProbability', '普通群员发言接话概率', settings.defaultGuestProbability, GUEST_PRESETS);
    buildField('ownerProbability', '主人发言接话概率', settings.defaultOwnerProbability, OWNER_PRESETS);
    const actions = element('div', '', card, 'actions group-reply-actions');
    saveButton = element('button', '保存此群', actions, 'secondary');
    saveButton.type = 'button';
    saveButton.addEventListener('click', () => void perform(saveButton, async () => {
      for (const validate of fieldValidators) validate();
      const updated = await api({ action: 'group', groupId: group.groupId, ...draft });
      groupDrafts.delete(group.groupId);
      renderGroupReply(updated);
      notice(`已保存群 ${group.name || group.groupId} 的接话概率。`);
    }));
    resetButton = element('button', '全部恢复默认', actions, 'secondary');
    resetButton.type = 'button';
    resetButton.addEventListener('click', () => void perform(resetButton, async () => {
      const updated = await api({ action: 'group', groupId: group.groupId, guestProbability: null, ownerProbability: null });
      groupDrafts.delete(group.groupId);
      renderGroupReply(updated);
      notice(`群 ${group.name || group.groupId} 已恢复跟随全局默认。`);
    }));
    syncCardState();
  }
}
function renderGroupReply(data) {
  groupReplyData = data;
  const validIds = new Set((data.groups || []).map(group => group.groupId));
  for (const id of [...groupDrafts.keys()]) if (!validIds.has(id)) groupDrafts.delete(id);
  const { settings, groups, qqOnline } = data;
  $('group-reply-roster-status').hidden = Boolean(qqOnline);
  const customCount = (groups || []).filter(group => group.customized).length;
  $('group-reply-summary').textContent = `白名单 ${groups.length} 个群 · 已单独设置 ${customCount} 个 · 全局默认 普通 ${toPct(settings.defaultGuestProbability)}% / 主人 ${toPct(settings.defaultOwnerProbability)}% · 群冷却 ${Math.round(settings.cooldownMs / 1000)} 秒 · 直接互动冷却 ${Math.round(settings.directCooldownMs / 1000)} 秒`;
  defaultGuestControl.setRatio(settings.defaultGuestProbability);
  defaultOwnerControl.setRatio(settings.defaultOwnerProbability);
  $('default-cooldown-sec').value = String(Math.round(settings.cooldownMs / 1000));
  $('default-direct-cooldown-sec').value = String(Math.round(settings.directCooldownMs / 1000));
  renderGroupReplyList();
}

function updateStickerSettings({ settings, counts, pending, rows }) {
  stickerRows = rows;
  const activeCount = rows.filter(row => row.state === 'active').length;
  const whitelistCount = rows.filter(row => row.state === 'active' && row.whitelist).length;
  $('sticker-summary').textContent = `已收录 ${activeCount} 张（白名单 ${whitelistCount} 张） · 待识别 ${pending} 张 · 本次运行跳过 ${counts.rejected} 张 · 过期自动删除 ${counts.expired || 0} 张 · 识别或下载失败 ${counts.failed} 张`;
  $('sticker-settings').elements.collect.checked = settings.collect;
  $('sticker-settings').elements.send.checked = settings.send;
  renderStickers();
}
let editingContact;
const contactAccounts = row => Object.entries(row.accounts).map(([channel, account]) =>
  `${channel === 'qq' ? 'QQ' : '微信 iLink'} ${account.id}${account.nickname ? ` · ${account.nickname}` : ''}`);
function renderContacts(rows) {
  const body = $('contact-records');
  body.replaceChildren();
  for (const row of [...rows].sort((a, b) => Number(b.owner) - Number(a.owner) || a.displayName.localeCompare(b.displayName, 'zh-CN'))) {
    const tr = element('tr', '', body);
    const name = element('td', row.displayName || '待填写称呼', tr);
    if (row.owner && row.displayName !== '主人') element('div', '主人', name, 'meta');
    const accounts = element('td', '', tr);
    for (const account of contactAccounts(row)) element('div', account, accounts, 'contact-account');
    element('td', row.relationship || '—', tr);
    action('编辑', element('td', '', tr), () => {
      editingContact = row;
      $('contact-accounts').textContent = contactAccounts(row).join(' / ');
      const fields = $('contact-form').elements;
      for (const key of ['name', 'relationship', 'note']) fields.namedItem(key).value = row[key];
      notice('', false, $('contact-error'));
      $('contact-editor').showModal();
    });
  }
  if (!rows.length) element('td', '暂无私聊档案。', element('tr', '', body)).colSpan = 4;
}
async function refresh() {
  if (tab === 'logs') {
    const request = ++logRequest;
    const data = await api(undefined, `?source=${encodeURIComponent($('log-source').value)}`);
    if (request !== logRequest) return;
    logs = data.entries;
    logMissing = data.missing;
    renderLogs();
    return;
  }
  if (tab === 'overview') {
    const request = ++overviewRequest;
    const overview = await api();
    if (request === overviewRequest) renderOverview(overview);
    return;
  }
  const data = await api();
  if (tab === 'bilibot') {
    const state = data.data;
    $('bilibot-form').elements.enabled.checked = state.enabled;
    $('bilibot-state').textContent = state.running ? '后台活动运行中' : state.enabled ? state.configured ? '已启用 · 等待自主醒来进入活动时段' : '已启用 · 等待连接 B 站账号' : '后台活动已关闭';
    const panel = $('bilibot-frame');
    if (!panel.hasAttribute('src')) panel.src = '/plugins/bilibot/';
    panel.hidden = false;
  }
  else if (tab === 'schedules') renderSchedules(data);
  else if (tab === 'wake') renderWake(data);
  else if (tab === 'topics') renderTopics(data);
  else if (tab === 'group-reply') renderGroupReply(data);
  else if (tab === 'contacts') {
    $('contact-roster-status').hidden = data.qqOnline;
    renderContacts(data.contacts);
  }
  else if (tab === 'stickers') updateStickerSettings(data);
  else {
    memories = data.memories;
    $('memory-summary').textContent = `${data.status.backend} · ${memories.facts.length} 条事实 · ${memories.todos.length} 条待办 · ${data.status.vectors} 条文档向量`;
    renderMemoryForget(data);
    renderMemories();
  }
}
function edit(row, collection) {
  record = row;
  const fields = $('edit-form').elements;
  $('edit-title').textContent = row ? `编辑记忆 #${row.id}` : '新增记忆';
  $('collection-label').hidden = Boolean(row);
  fields.collection.value = collection;
  const updateTierVisibility = () => {
    $('tier-label').hidden = fields.collection.value !== 'facts' || Boolean(row && isBiliWatchRow(row));
  };
  fields.collection.onchange = updateTierVisibility;
  fields.tier.value = row?.tier === 'ephemeral' || row?.tier === 'core' ? row.tier : 'normal';
  updateTierVisibility();
  $('done-label').hidden = !row || collection !== 'todos';
  fields.text.value = row?.text || '';
  fields.done.checked = Boolean(row?.done);
  notice('', false, $('edit-error'));
  $('editor').showModal();
  fields.text.focus();
}

for (const button of $(tab).querySelectorAll('.refresh')) button.addEventListener('click', () => {
  if (tab === 'group-reply') groupDrafts.clear();
  void perform(button, refresh);
});
$('close-contact').addEventListener('click', () => $('contact-editor').close());
$('contact-form').addEventListener('submit', event => {
  event.preventDefault();
  const { id, revision } = editingContact;
  const fields = Object.fromEntries(new FormData(event.currentTarget));
  void perform(event.submitter, async () => {
    const { contacts } = await api({ id, revision, ...fields });
    renderContacts(contacts);
    $('contact-editor').close();
    notice('身份档案已保存。');
  }, $('contact-error'));
});
$('settings').addEventListener('submit', event => {
  event.preventDefault();
  void perform(event.submitter, async () => {
    const patch = Object.fromEntries([...$('settings').querySelectorAll('input')].map(input =>
      [input.name, input.type === 'checkbox' ? input.checked : input.valueAsNumber]));
    await api(patch);
    await refresh();
    notice('设置已保存。');
  });
});
$('topic-settings').addEventListener('submit', event => {
  event.preventDefault();
  void perform(event.submitter, async () => {
    const patch = Object.fromEntries([...$('topic-settings').querySelectorAll('input')].map(input =>
      [input.name, input.type === 'checkbox' ? input.checked : input.valueAsNumber]));
    await api(patch);
    await refresh();
    notice('话题设置已保存。');
  });
});
$('group-reply-defaults').addEventListener('submit', event => {
  event.preventDefault();
  void perform(event.submitter, async () => {
    const cooldownSec = $('default-cooldown-sec').valueAsNumber;
    const directCooldownSec = $('default-direct-cooldown-sec').valueAsNumber;
    if (!Number.isInteger(cooldownSec) || cooldownSec < 0 || cooldownSec > 3600) throw new Error('群聊随机接话冷却需为 0–3600 的整数秒。');
    if (!Number.isInteger(directCooldownSec) || directCooldownSec < 0 || directCooldownSec > 600) throw new Error('直接互动冷却需为 0–600 的整数秒。');
    const updated = await api({
      action: 'defaults',
      defaultGuestProbability: defaultGuestControl.readRatio(),
      defaultOwnerProbability: defaultOwnerControl.readRatio(),
      cooldownMs: cooldownSec * 1000,
      directCooldownMs: directCooldownSec * 1000,
    });
    renderGroupReply(updated);
    notice('全局默认接话设置已保存。');
  });
});
$('group-reply-reset-defaults').addEventListener('click', () => void perform($('group-reply-reset-defaults'), async () => {
  const updated = await api({
    action: 'defaults',
    defaultGuestProbability: 0.05,
    defaultOwnerProbability: 0.2,
    cooldownMs: 90000,
    directCooldownMs: 8000,
  });
  renderGroupReply(updated);
  notice('已恢复初始全局默认（普通 5% / 主人 20% / 冷却 90 秒 / 直接互动 8 秒）。');
}));
$('group-reply-save-all').addEventListener('click', () => void perform($('group-reply-save-all'), async () => {
  if (!groupDrafts.size) return;
  for (const input of $('group-reply-list').querySelectorAll('input.prob-number')) parsePctValue(input.value);
  const updated = await api({ action: 'groups', groups: Object.fromEntries(groupDrafts) });
  groupDrafts.clear();
  renderGroupReply(updated);
  notice('已保存全部群聊接话修改。');
}));
for (const id of ['group-reply-filter', 'group-reply-mode']) $(id).addEventListener('input', renderGroupReplyList);
$('sticker-settings').addEventListener('submit', event => {
  event.preventDefault();
  void perform(event.submitter, async () => {
    const { collect, send } = event.currentTarget.elements;
    await api({ action: 'configure', collect: collect.checked, send: send.checked });
    await refresh();
    notice('设置已保存。');
  });
});
for (const id of ['sticker-filter', 'sticker-state']) $(id).addEventListener('input', () => { shown = 24; renderStickers(); });
$('more-stickers').addEventListener('click', () => { shown += 24; renderStickers(); });
$('close-sticker-editor').addEventListener('click', () => $('sticker-editor').close());
$('sticker-editor').addEventListener('close', () => {
  stickerEditRequest?.abort();
  if (stickerEditUrl) {
    URL.revokeObjectURL(stickerEditUrl);
    stickerEditUrl = null;
  }
  $('sticker-edit-preview').removeAttribute('src');
  $('sticker-edit-preview').hidden = true;
});
$('sticker-form').addEventListener('submit', event => {
  event.preventDefault();
  void perform(event.submitter, async () => {
    const fields = event.currentTarget.elements;
    const caption = fields.caption.value.replace(/\s+/g, ' ').trim();
    if (!caption || caption.length > 220) throw new Error(`内容说明需为 1–220 个字符（当前 ${caption.length} 字）。`);
    const tags = [...new Set(fields.tags.value.split(/[,，、·]+/).map(tag => tag.replace(/\s+/g, ' ').trim()).filter(Boolean))];
    if (tags.length > 12) throw new Error('标签最多 12 个。');
    if (tags.some(tag => tag.length > 22)) throw new Error('单个标签最多 22 个字符。');
    await api({ action: 'update', id: editingSticker.id, caption, tags, whitelist: fields.whitelist.checked });
    $('sticker-editor').close();
    await refresh();
    notice('表情说明已保存。');
  }, $('sticker-error'));
});
$('add-sticker').addEventListener('click', () => {
  $('sticker-add-form').reset();
  $('sticker-add-form').elements.whitelist.checked = true;
  notice('', false, $('sticker-add-error'));
  $('sticker-adder').showModal();
});
$('close-sticker-adder').addEventListener('click', () => $('sticker-adder').close());
$('sticker-add-form').addEventListener('submit', event => {
  event.preventDefault();
  void perform(event.submitter, async () => {
    const fields = event.currentTarget.elements;
    const file = fields.file.files?.[0];
    if (!file) throw new Error('请选择图片文件。');
    if (file.size > 8 * 1024 * 1024) throw new Error('图片体积不能超过 8 MiB。');
    const caption = fields.caption.value.replace(/\s+/g, ' ').trim();
    if (caption.length > 220) throw new Error(`内容说明需为 1–220 个字符（当前 ${caption.length} 字）。`);
    const tags = [...new Set(fields.tags.value.split(/[,，、·]+/).map(tag => tag.replace(/\s+/g, ' ').trim()).filter(Boolean))];
    if (tags.length > 12) throw new Error('标签最多 12 个。');
    if (tags.some(tag => tag.length > 22)) throw new Error('单个标签最多 22 个字符。');
    const dataUrl = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error('读取图片失败。'));
      reader.readAsDataURL(file);
    });
    const result = await api({
      action: 'add',
      dataBase64: dataUrl,
      ...(caption ? { caption } : {}),
      ...(tags.length ? { tags } : {}),
      whitelist: fields.whitelist.checked,
      source: 'manual',
    });
    $('sticker-adder').close();
    await refresh();
    notice(result.duplicate ? '表情已存在，已同步更新白名单设置。' : '表情已收藏。');
  }, $('sticker-add-error'));
});
$('filter').addEventListener('input', renderMemories);
$('memory-category').addEventListener('change', renderMemories);
$('memory-forget-form').addEventListener('submit', event => {
  event.preventDefault();
  void perform(event.submitter, async () => {
    const settings = Object.fromEntries([...$('memory-forget-form').querySelectorAll('input')].map(input =>
      [input.name, input.type === 'checkbox' ? input.checked : input.valueAsNumber]));
    await api({ action: 'configure-forget', settings });
    await refresh();
    notice('自动遗忘设置已保存。');
  });
});
$('run-auto-forget').addEventListener('click', () => void perform($('run-auto-forget'), async () => {
  const { result } = await api({ action: 'run-forget' });
  await refresh();
  notice(`清理完成：共遗忘 ${result?.deleted || 0} 条记忆（日常小事 ${result?.ephemeralDeleted || 0} 条，旧看片 ${result?.biliDeleted || 0} 条，普通记忆 ${result?.generalDeleted || 0} 条，衰减更新 ${result?.decayed || 0} 条）。`);
}));
$('new').addEventListener('click', () => { if (memories) edit(null, 'facts'); });
$('close-editor').addEventListener('click', () => $('editor').close());
$('edit-form').addEventListener('submit', event => {
  event.preventDefault();
  void perform(event.submitter, async () => {
    const { text, collection, done, tier } = $('edit-form').elements;
    const payload = record ? { action: 'edit', id: record.id, expected: record.text, text: text.value,
      ...(collection.value === 'facts' && !isBiliWatchRow(record) ? { tier: tier.value } : {}),
      ...(collection.value === 'todos' ? { done: done.checked } : {}) }
      : { action: 'add', collection: collection.value, text: text.value, ...(collection.value === 'facts' ? { tier: tier.value } : {}) };
    await api(payload);
    $('editor').close();
    await refresh();
    notice('记忆已保存。');
  }, $('edit-error'));
});
$('export').addEventListener('click', () => void perform($('export'), async () => {
  const data = await api();
  const url = URL.createObjectURL(new Blob([JSON.stringify(data.memories, null, 2)], { type: 'application/json' }));
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = `livingmemory-${today()}.json`;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}));
$('bilibot-form').addEventListener('submit', event => {
  event.preventDefault();
  void perform(event.submitter, async () => {
    await api({ enabled: $('bilibot-form').elements.enabled.checked });
    await refresh();
    notice('B 站后台活动设置已保存。');
  });
});
$('log-source').addEventListener('change', () => {
  logs = [];
  logMissing = false;
  $('log-records').scrollTop = 0;
  renderLogs();
  void perform(null, refresh);
});
$('log-filter').addEventListener('input', renderLogs);
if (token && ['overview', 'logs'].includes(tab)) setInterval(() => {
  if (document.visibilityState === 'visible' && (tab === 'overview' || $('auto-refresh').checked)) void perform(null, refresh);
}, 10000);
void perform(null, refresh);
