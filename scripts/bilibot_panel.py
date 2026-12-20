"""Keep the pinned BiliBot panel focused on Bilibili-specific controls."""
import re


def between(source, start, end, replacement):
    first = source.index(start)
    last = source.index(end, first + len(start))
    return source[:first] + replacement + source[last:]



def merge_private_tool_aliases(source):
    source = source.replace('function effectiveConfig(config) {', '''// The private-reply runtime accepts both spellings for each of these capabilities.
const PRIVATE_TOOL_ALIASES = { get_up_info: "bili_up_info", search_bilibili: "bili_video_search" };
const privateToolName = (name) => Object.hasOwn(PRIVATE_TOOL_ALIASES, name) ? PRIVATE_TOOL_ALIASES[name] : name;
const privateToolNames = (names) => [...new Set(names.map(privateToolName))].sort();

function privateToolCatalog(entries) {
  const byName = new Map();
  for (const tool of entries) {
    const name = privateToolName(tool.name);
    const existing = byName.get(name);
    if (!existing || (existing.active === false && tool.active !== false)) byName.set(name, { ...tool, name });
  }
  return [...byName.values()];
}

function effectiveConfig(config) {''')
    source = source.replace('  const out = { ...config };', '''  const out = { ...config };
  if (Array.isArray(out.BILI_TOOL_ALLOWLIST)) out.BILI_TOOL_ALLOWLIST = privateToolNames(out.BILI_TOOL_ALLOWLIST);''', 1)
    source = source.replace('  state.draft[key] = value;', '''  if (key === "BILI_TOOL_ALLOWLIST" && Array.isArray(value)) value = privateToolNames(value);
  state.draft[key] = value;''', 1)
    return source.replace('state.availableTools = Array.isArray(availableTools) ? availableTools : [];',
                          'state.availableTools = Array.isArray(availableTools) ? privateToolCatalog(availableTools) : [];')


def adapt_panel(source):
    source = between(source, 'async function loadBase()', 'async function refreshPageData(', '''async function loadBase() {
  await bridge?.ready?.();
  const [schema, config] = await Promise.all([apiGet("config/schema"), apiGet("config")]);
  state.schema = schema || {};
  state.config = effectiveConfig(config || {});
  state.draft = structuredClone(state.config);
  await refreshPageData("overview");
  renderSidebar();
}

''')
    source = between(source, 'async function refreshPageData(page) {', '  } else if (page === "autonomy") {', '''async function refreshPageData(page) {
  if (page === "overview") {
    const [stats, account, scheduleStats, security] = await Promise.all([
      apiGet("stats"), apiGet("account/info"), apiGet("schedule/stats"), apiGet("security/stats"),
    ]);
    Object.assign(state, { stats: stats || {}, account: account || {}, scheduleStats: scheduleStats || {}, security: security || {} });
''')
    source = between(source, '  } else if (page === "memory") {', '  } else if (page === "security") {', '')
    source = source.replace('    memory: renderMemory,\n', '')
    source = re.sub(r'(?m)^  \["memory",[^\n]+\n', '', source)
    source = source.replace('["autonomy", "clock", "主动与作息", "看视频、番剧、动态和每天的日程"]',
                            '["autonomy", "clock", "站内活动", "主动看视频、追番、动态及执行时段"]')
    source = source.replace('["basics", "settings", "基础设置", "人设、模型与长期配置"]',
                            '["basics", "settings", "站点设置", "缓存和网络"]')
    source = source.replace('${renderModeEntry(modeExtensions)}', '').replace('${renderGuideEntry()}', '')
    source = source.replace('    if (state.mode === "host" && shouldAutoOpenGuide()) openGuide();\n', '')
    source = source.replace('`${renderGuideCard()}\n    ${renderBotCard(s)}', '`${renderBotCard(s)}')
    source = re.sub(r'(?m)^\s*\$\{monitorRow\("记忆",[^\n]+\n', '\n', source)
    source = source.replace('看今天的日程', '看站内活动').replace('"今天的日程", schedulerHealthy ? "正常" : "要检查", "", schedulerHealthy, "schedule"',
                                                                '"站内时段", schedulerHealthy ? "正常" : "待运行", "", schedulerHealthy, "autonomy"')
    source = between(source, 'function renderBotCard(s)', 'function quotaCard(', '''function renderBotCard(s) {
  const account = state.account || {};
  const name = account.name || "B 站 AI Bot";
  const avatar = account.avatar ? `<img src="${esc(account.avatar)}" alt="" referrerpolicy="no-referrer" />` : `<span>${esc(name.slice(0, 1))}</span>`;
  return `<section class="bot-card"><div class="bot-avatar">${avatar}</div><div class="bot-copy">
    <div class="bot-name"><h1>${esc(name)}</h1>${s.running ? statusPill("后台运行中", "green") : statusPill("后台未运行", "neutral")}</div>
    <p class="bot-meta">今天看了 ${fmt(s.videos_today)} 个视频${num(s.bangumi_today) ? `、${fmt(s.bangumi_today)} 集番剧` : ""}，回了 ${fmt(s.comment_replies_today)} 条评论</p>
  </div></section>`;
}

''')
    source = source.replace('B站评论和私信怎么回、回谁、多久回一次，以及 QQ 里的视频分享解析。', '设置 B 站评论和私信的回复对象与频率。')
    source = source.replace('能用哪些查询工具在「工具与安全」页设置。/bili测试查询 BV号 可以试一次（不发评论），/bili日志 查询 看记录', '查询工具在「工具与安全」页设置。')
    source = re.sub(r'(?m)^\s*\$\{renderConfigSection\("QQ 视频分享解析",[^\n]+$', ' `;', source)
    source = source.replace('。在 QQ 里叫 Bot 去看、让别人也能叫，在「工具与安全」页最上面。', '。')
    source = source.replace('Bot 自己排日程时按每天次数，固定计划时按设定的时刻。', '可指定每天检查次数或固定时刻。')
    source = re.sub(r'(?m)^  \{ id: "(?:owner-share|plan-generation)",[^\n]+\n', '', source)
    source = source.replace('  const plan = state.schedule.autonomous_plan || {};\n  const autonomous = Boolean(currentValue("ENABLE_AUTONOMOUS_DAILY_PLAN"));\n  const phases', '  const phases')
    source = source.replace('"主动与作息", "Bot 自己会做的事（看视频、追番、发动态等）和每天的日程。活跃度决定日程里排多少件事。", `${button("重新生成今日计划", "regenerate-schedule", "refresh", "primary")}`',
                            '"站内活动", "设置 B 站浏览、追番和动态等活动。启停与静默时段由自主醒来管理。"')
    source = source.replace('    ${renderActivityControl()}\n', '')
    source = source.replace('${sectionHead("24 小时时刻事件环", "", "clock", statusPill(autonomous ? "Bot 自主" : "固定计划", autonomous ? "violet" : "neutral"))}',
                            '${sectionHead("B 站活动时段", "", "clock")}')
    source = source.replace('${renderSelectedEvent(events)}${renderEventList(events)}${renderBeginnerGuide()}', '${renderSelectedEvent(events)}${renderEventList(events)}')
    source = source.replace('${renderPlanModeCard(plan, autonomous, events)}', '''${renderConfigSection("站内执行时刻", "只影响已开启的 B 站活动", ["FIXED_PROACTIVE_WINDOWS", "FIXED_DYNAMIC_TIMES", "FIXED_DYNAMIC_WATCH_TIMES", "FIXED_BANGUMI_TIMES", "FIXED_SPECIAL_FOLLOW_TIMES", "AUTONOMOUS_MIN_ACTION_GAP_MINUTES"], "calendar")}
    ${renderAdminRanges()}''')
    source = source.replace('关闭总开关、低活跃度或范围上限为 0 时，这是正常状态。', '站内功能关闭或当日限额为 0 时，不安排相关活动。')
    source = source.replace('  const memoryMode = currentValue("MEMORY_ISOLATION_MODE") || "isolated";\n', '')
    source = re.sub(r'(?m)^\s*\$\{renderConfigSection\("QQ 里叫 Bot 做事",[^\n]+\n', '\n', source)
    source = re.sub(r'(?m)^\s*\$\{metricCard\("记忆策略",[^\n]+\n', '\n', source)
    source = source.replace('Bot 能调用哪些工具，B站内容和 QQ 之间的权限隔离、风控，以及所有对外动作的总限流。', '管理 B 站回复时可用的查询工具、账号风控和站内操作限流。')
    source = source.replace('B站评论和私信不能触发 AstrBot/QQ 命令、文件、Shell 或写操作。', 'B 站评论和私信的查询工具已限定在本站业务范围。')
    source = source.replace('"恶意告警与自动拉黑", "有人恶意骚扰时通知主人，达到条件自动拉黑", ["ABUSE_ALERT_MODE", "ABUSE_ALERT_QQ_UMO", "ABUSE_ALERT_SCORE_THRESHOLD",',
                            '"自动拉黑", "达到设定条件后自动拉黑", [')
    source = re.sub(r'\$\{metricCard\("(?:记忆|好感度总量)",[^}]+\}', '', source)
    source = source.replace('用于私信推荐、@主人和安全的跨平台记忆共享校验', '填写 B 站上的主人账号，用于识别站内互动身份')
    source = between(source, 'const BASIC_GROUP_ORDER =', '// 基础设置页', '''const BASIC_GROUP_ORDER = ["联网搜索", "账号与主人", "系统"];

''')
    source = source.replace('"基础设置", "人设和模型、记忆向量、视觉模型、联网搜索、日报周报等平时不常改的设置。功能相关的设置在各自的页面里。"',
                            '"站点设置", "缓存、连接和 B 站回复是否使用 DSH 联网搜索。"')
    source = source.replace('aria-label="搜索基础设置"', 'aria-label="搜索站点设置"')
    source = source.replace('return hasKey(key) && !state.schema[key]?.deprecated && !UI_HIDDEN.has(key);', '''return hasKey(key) && !state.schema[key]?.deprecated && !state.schema[key]?.invisible && !UI_HIDDEN.has(key)
    && !RETIRED_PANEL_KEYS.has(key) && !RETIRED_PANEL_PREFIXES.some((prefix) => key.startsWith(prefix));''')
    source = source.replace('function isShownKey(key) {', '''// These options belong to shared Harmonia services or superseded host integrations.
const RETIRED_PANEL_PREFIXES = [
  "ASTRBOT_", "QQ_", "EMBED_", "EMBEDDING_", "IMAGE_VISION_", "VIDEO_VISION_", "VIDEO_VISUAL_ANALYSIS_", "IMAGE_GEN_",
  "BILI_SHARE_PARSE_", "MEMO_", "MEMORY_", "CROSS_PLATFORM_MEMORY_", "TELL_OWNER_", "RECOMMEND_OWNER_",
  "AFFECTION_", "FAVORITE_PROFILE_", "PROFILE_AFFECTION_", "DAILY_SUMMARY_", "WEEKLY_SUMMARY_", "CUSTOM_DAILY_", "CUSTOM_WEEKLY_",
  "EVOLVE_", "AUTONOMOUS_PLAN_", "SECURITY_ALLOW_NON_ADMIN_", "SECURITY_ENABLE_", "SECURITY_WRITE_",
  "ABUSE_ALERT_", "WEB_SEARCH_", "LIVE_DANMAKU_", "LLM_CIRCUIT_", "AUTONOMOUS_REPLY_DAILY_MIN", "AUTONOMOUS_PRIVATE_DAILY_MIN",
];
const RETIRED_PANEL_KEYS = new Set([
  "USE_ASTRBOT_PERSONA", "CUSTOM_SYSTEM_PROMPT", "OWNER_QQ_UMO", "SLEEP_START", "SLEEP_END", "SCHEDULE_PLAN_PROVIDER_ID",
  "AUTONOMOUS_ACTIVITY_LEVEL", "AUTONOMOUS_PROACTIVE_WINDOW_MINUTES", "SELF_MEMORY_OWNER_ONLY", "ASK_OWNER_FEEDBACK_CHANCE",
  "CUSTOM_RECOMMEND_INSTRUCTION", "SUMMARY_CJK_FONT_PATH", "VIDEO_MEMORY_DETAIL_DAYS", "VIDEO_MEMORY_FADE_DAYS",
  "VIDEO_LOW_SCORE_FORGET_BELOW", "VIDEO_LOW_SCORE_FORGET_DAYS", "ENABLE_AUTONOMOUS_DAILY_PLAN", "ENABLE_BILI_SHARE_PARSE",
  "ENABLE_SELF_MEMORY", "ENABLE_MEMO", "ENABLE_TELL_OWNER", "ENABLE_OWNER_RECOMMEND", "ENABLE_CROSS_PLATFORM_ACTIVITY_STATUS",
  "ENABLE_AFFECTION", "ENABLE_MOOD", "ENABLE_FAVORITE_PROFILE", "ENABLE_DAILY_SUMMARY", "ENABLE_WEEKLY_SUMMARY",
  "ENABLE_PERSONALITY_EVOLUTION", "ENABLE_MEME_LEARNING", "ENABLE_LLM_TOOLS", "ENABLE_SAFE_CROSS_PLATFORM_MEMORY",
  "ENABLE_VIDEO_LONG_TERM_MEMORY", "ENABLE_LIVE_DANMAKU_REPLY", "CUSTOM_LIVE_DANMAKU_INSTRUCTION",
]);

function isShownKey(key) {''')
    source = source.replace('const available = keys.filter(hasKey);', 'const available = keys.filter(isShownKey);')
    source = source.replace('B站内容和 QQ 之间', 'B 站账号内').replace('关闭总开关、低活跃度', '关闭站内功能')
    source = source.replace('  const warning = (s.warnings || [])[0]',
                            '  const warning = (s.warnings || []).find((item) => item.title !== "后台任务未运行")')
    source = source.replace('${esc(warning.detail)}', '${esc(String(warning.detail || "").replace("AstrBot 日志", "Harmonia 日志"))}')
    source = nest_comment_reply_settings(shared_web_controls(merge_private_tool_aliases(source)))
    return adapt_video_pool_picker(source)


def adapt_video_pool_picker(source):
    source = 'import { renderVideoPools, bindVideoPools } from "./assets/video-pool-picker.js";\n' + source
    source = source.replace('function renderControl(key, field = {}, compact = false) {\n  const value = currentValue(key);',
                            'function renderControl(key, field = {}, compact = false) {\n  const value = currentValue(key);\n'
                            '  if (key === "PROACTIVE_VIDEO_POOLS") return renderVideoPools(value, esc);')
    source = source.replace('function bindConfigControls(root = content) {', '''function bindConfigControls(root = content) {
  bindVideoPools(root, {
    read: () => currentValue("PROACTIVE_VIDEO_POOLS"),
    original: () => state.config.PROACTIVE_VIDEO_POOLS,
    change: (pools) => setDraft("PROACTIVE_VIDEO_POOLS", pools),
  });''')
    return source.replace('const hint = copy.hint || field.hint || options.hint;',
                          'const hint = key === "PROACTIVE_VIDEO_POOLS" ? "勾选主分区会选中该分区的排行榜和全部子分区。展开可单独勾选。不选时默认取热门。" : copy.hint || field.hint || options.hint;')


def adapt_panel_styles(source):
    source = source.replace('.settings-group summary', '.settings-group > summary')
    source = source.replace('.settings-group[open] summary', '.settings-group[open] > summary')
    source = source.replace('.settings-group[open] .settings-group-body', '.settings-group[open] > .settings-group-body')
    return source + """
.comment-reply-child { margin-top: 12px; border: 1px solid var(--line); border-radius: 12px; }
.comment-reply-child > summary { min-height: 56px; padding-block: 8px; }
[data-comment-reply-options] { margin: 0; padding: 0; border: 0; min-inline-size: 0; }
[data-comment-reply-hint] { margin-top: 12px; color: var(--muted); }
.video-pool-picker { display: grid; gap: 12px; }
.video-pool-tree { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 210px), 1fr)); align-items: start; gap: 6px 10px; }
.video-pool-branch, .video-pool-leaf { border: 1px solid var(--line); border-radius: 8px; min-width: 0; }
.video-pool-branch:has(details[open]) { grid-column: 1 / -1; }
.video-pool-branch { display: grid; grid-template-columns: auto minmax(0, 1fr); align-items: start; }
.video-pool-branch > input { margin: 13px 10px; width: 16px; height: 16px; accent-color: var(--accent); cursor: pointer; }
.video-pool-branch summary { min-height: 42px; padding: 9px 8px 9px 0; cursor: pointer; }
.video-pool-branch summary span { color: var(--muted); font-size: 12px; margin-inline-start: 6px; }
.video-pool-branch details > .list-choices { padding: 0 10px 10px 0; }
.video-pool-leaf .list-choice { border: 0; width: 100%; background: transparent; }

"""


def nest_comment_reply_settings(source):
    source = source.replace('"评论回复", "回复筛选", "回复时查资料与记事", "私信"', '"评论回复", "私信"')
    source = source.replace(', "回复筛选": "star", "回复时查资料与记事": "search"', '')
    source = source.replace('function allConfigGroupOf(field = {}) {', '''const COMMENT_REPLY_GROUPS = [
  { schemaGroup: "回复筛选", title: "回复筛选", icon: "star" },
  { schemaGroup: "回复时查资料与记事", title: "回复时查资料", icon: "search" },
];

function configSchemaGroup(field) {
  return String(descriptionMeta(field).group).split("·")[0].trim();
}

function allConfigGroupOf(key, field) {
  if (key === "INTEREST_APPLY_TO_PRIVATE") return "私信";
  const base = configSchemaGroup(field);
  if (COMMENT_REPLY_GROUPS.some(group => group.schemaGroup === base)) return "评论回复";''')
    source = source.replace('  const base = String(descriptionMeta(field).group).split("·")[0].trim();\n', '', 1)
    source = source.replace('const group = allConfigGroupOf(field);', 'const group = allConfigGroupOf(key, field);')
    source = source.replace('${renderFields(keys)}</div></div></details>`;',
                            '${name === "评论回复" ? renderCommentReplySettings(keys, Boolean(query || state.allConfigExpanded)) : renderFields(keys)}</div></div></details>`;', 1)
    source = source.replace('function renderInterestConfigSection() {', '''function renderCommentReplyGroup(group, fields, expanded = false) {
  if (!fields) return "";
  return `<details class="settings-group comment-reply-child" ${expanded ? "open" : ""}>
    <summary><span class="section-icon">${icon(group.icon)}</span><strong>${esc(group.title)}</strong>${icon("arrow-right")}</summary>
    <div class="settings-group-body"><div class="settings-group-inner">
      <fieldset data-comment-reply-options ${currentValue("ENABLE_REPLY") ? "" : "disabled"}>
        ${fields}
      </fieldset>
    </div></div>
  </details>`;
}

function renderCommentReplyOptions(groups) {
  if (!groups.some(Boolean)) return "";
  return `<p data-comment-reply-hint ${currentValue("ENABLE_REPLY") ? "hidden" : ""}>开启评论回复后可调整以下设置。</p>${groups.join("")}`;
}

function renderCommentReplySettings(keys, expanded) {
  const childKeys = new Set();
  const children = COMMENT_REPLY_GROUPS.map(group => {
    const fields = keys.filter(key => configSchemaGroup(state.schema[key]) === group.schemaGroup);
    if (!fields.length) return "";
    fields.forEach(key => childKeys.add(key));
    return renderCommentReplyGroup(group, renderFields(fields), expanded);
  });
  const parentKeys = keys.filter(key => !childKeys.has(key));
  if (childKeys.size && !parentKeys.includes("ENABLE_REPLY")) parentKeys.unshift("ENABLE_REPLY");
  return renderFields(parentKeys) + renderCommentReplyOptions(children);
}

function renderInterestConfigSection() {''')
    source = source.replace('"FILTER_AD_MESSAGES", "INTEREST_APPLY_TO_PRIVATE", "INTEREST_SELECTION_PROMPT"].filter(hasKey);',
                            '"FILTER_AD_MESSAGES", "INTEREST_SELECTION_PROMPT"].filter(hasKey);')
    source = source.replace('  return `<section class="card section-card interest-config-card">\n    ${sectionHead("回复筛选", "决定哪些评论和私信值得回；没通过筛选的不回复", "star")}\n    <div class="interest-config-layout">',
                            '  return `<div class="interest-config-layout">')
    source = source.replace('      <div class="interest-config-observation">${renderInterestSnapshot()}</div>\n    </div>\n  </section>`;',
                            '      <div class="interest-config-observation">${renderInterestSnapshot()}</div>\n    </div>`;')
    source = source.replace('className = "") {\n  const available = keys.filter(isShownKey);',
                            'className = "", children = "") {\n  const available = keys.filter(isShownKey);')
    source = source.replace('${sectionHead(title, subtitle, iconName, extra)}${renderFields(available)}</section>`;',
                            '${sectionHead(title, subtitle, iconName, extra)}${renderFields(available)}${children}</section>`;')
    source = source.replace('function renderInteraction() {', '''function renderInteraction() {
  const [filterGroup, contextGroup] = COMMENT_REPLY_GROUPS;
  const options = renderCommentReplyOptions([
    renderCommentReplyGroup(filterGroup, renderInterestConfigSection()),
    renderCommentReplyGroup(contextGroup, renderFields(["COMMENT_CONTEXT_ENABLED", "COMMENT_CONTEXT_MAX_CALLS", "COMMENT_WATCH_VIDEO_DAILY_LIMIT"])),
  ]);''')
    source = between(source, '"CUSTOM_REPLY_INSTRUCTION"], "controller")}', '    <div class="two-column">\n      ${renderConfigSection("私信回复"',
                     '"CUSTOM_REPLY_INSTRUCTION"], "controller", "", "", options)}\n')
    source = source.replace('"PRIVATE_MESSAGE_AUTO_REPLY", "ENABLE_PRIVATE_PSEUDO_STREAM", "CUSTOM_PRIVATE_MESSAGE_INSTRUCTION"], "user")}',
                            '"PRIVATE_MESSAGE_AUTO_REPLY", "ENABLE_PRIVATE_PSEUDO_STREAM", "CUSTOM_PRIVATE_MESSAGE_INSTRUCTION", "INTEREST_APPLY_TO_PRIVATE"], "user")}')
    source = source.replace('${renderFields(["COMMENT_CONTEXT_ENABLED", "COMMENT_CONTEXT_MAX_CALLS", "BILI_ALLOW_SEARCH_TOOLS"])}',
                            '${renderFields(["BILI_ALLOW_SEARCH_TOOLS"])}')
    return source.replace('function applyFieldConditions() {\n  [content, modalRoot].forEach((root) => {', '''function applyFieldConditions() {
  const commentReplyEnabled = Boolean(currentValue("ENABLE_REPLY"));
  content.querySelectorAll("[data-comment-reply-options]").forEach(group => { group.disabled = !commentReplyEnabled; });
  content.querySelectorAll("[data-comment-reply-hint]").forEach(hint => { hint.hidden = commentReplyEnabled; });
  [content, modalRoot].forEach((root) => {''')


def shared_web_controls(source):
    source = source.replace('const BASIC_GROUP_ORDER = ["联网搜索", "账号与主人", "系统"];',
                            'const BASIC_GROUP_ORDER = ["账号与主人", "系统"];')
    source = source.replace('站点设置", "缓存、连接和 B 站回复是否使用 DSH 联网搜索。',
                            '站点设置", "管理 B 站的连接和临时文件。')
    source = source.replace('Object.entries(state.schema).filter(([key]) => isShownKey(key));',
                            'Object.entries(state.schema).filter(([key]) => key !== "ENABLE_WEB_SEARCH" && isShownKey(key));')
    source = source.replace('const UI_COPY = {', '''const UI_COPY = {
  ENABLE_WEB_SEARCH: {
    label: "允许 B 站活动使用联网搜索",
    hint: "与 QQ、微信共用宿主内置搜索服务。此开关只影响 B 站评论、私信、动态和内容分析等场景。",
  },''')
    source = source.replace('    <section class="card section-card tool-access-card">', '''    ${renderConfigSection("B 站外部资料查询", "", ["ENABLE_WEB_SEARCH"], "search")}
    <section class="card section-card tool-access-card">''')
    source = source.replace('if (!existing || (existing.active === false && tool.active !== false)) byName.set(name, { ...tool, name });',
                            '''if (!existing || (existing.active === false && tool.active !== false)) byName.set(name, {
      ...tool, name,
      ...(name === "web_search" && tool.compatible ? { description: "允许私信回复模型调用网页搜索。须同时打开上方的 B 站搜索许可。" } : {}),
    });''')
    source = source.replace('const buckets = Object.entries(cache.buckets || {});',
                            '''const buckets = Object.entries(cache.buckets || {}).filter(([key, item]) => key !== "search" || num(item.bytes) > 0);
  const legacySearch = buckets.some(([key]) => key === "search");''')
    source = source.replace('${esc(item.label || key)}</small><strong>${formatBytes(item.bytes)}',
                            '${esc(key === "search" ? "旧版搜索缓存" : item.label || key)}</small><strong>${formatBytes(item.bytes)}')
    return source.replace('清除临时图片、视频与搜索缓存，保留当前登录二维码。',
                          '清除临时图片、视频${legacySearch ? "和旧版搜索缓存" : ""}，保留当前登录二维码。')
