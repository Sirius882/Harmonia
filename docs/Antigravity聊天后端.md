# Antigravity 聊天后端

QQ 与微信的角色聊天、计划提醒、自主醒来、资讯任务以及 B 站 AI Bot 的站内推理（经本机桥接 `/harmonia/bilibot-infer`）统一使用已登录的 Windows 版 Antigravity CLI（`agy.exe acp --process-per-session`）。

- 聊天与 B 站站内生成模型默认使用 `gemini-helium-low`（可通过 `AGY_MODEL` 覆盖）。
- 经验证 `OWNER` 的 `_任务` 工作模式默认使用 `gemini-helium-high`（可通过 `AGY_WORK_MODEL` 覆盖），跳过沙箱、人设与角色记忆，直接访问本机磁盘与工具执行任务。
- `/model` 命令仅向 `OWNER` 报告当前聊天与工作模型。

## 常驻双 ACP 进程与统一 MCP 网关

架构采用双常驻进程加按轮动态注入：

- **聊天／自动化域常驻进程**：启动单个沙箱化的 Windows `agy.exe acp --process-per-session`（静态挂载 `harmonia-lily` 精简 Agent，禁用内置 `read`、`write`、`browser`、`web`、`subagent` 与默认自定义项），通过 `--gemini-dir` 将配置与运行数据隔离到 `.cache/harmonia/agy-daemon-*/.gemini`（`TEMP`／`TMP` 指向临时子目录），不覆盖 `USERPROFILE`／`HOME` 也不另存登录态，直接使用当前 Windows 全局 `agy` 登录的 Google 账号。每轮对话通过 ACP `session/new` 原生注入 `_meta.antigravity.systemPrompt.append`（动态读取 `config/PERSONA.md` 与当轮规则）及本轮授权的 Streamable HTTP MCP 工具（连向宿主 `createMcpTurnRouter`），结束或取消时调用 `session/close` 回收会话 worker。若 `agy.exe` 以 `⚠` 开头输出错误提示文本，后端会直接拦截并按异常失败处理（额度提示记为 `AGY_QUOTA_REACHED`，其余记为 `AGY_ERROR_OUTPUT`），不会原样发往群聊或私聊。
- **工作域常驻进程**：`OWNER` 的 `_任务` 另驻一个无沙箱 `agy.exe acp --process-per-session`（`--dangerously-skip-permissions`），按作用域在 `runtime/agy-work-sessions.json` 持久化 `sessionId` 并通过 `session/resume` 续接。
- **B 站 AI Bot 原生 MCP 化**：B 站运行时在 `run_tools` 时拉起本地环回回调，由 Harmonia 在单次 `agy acp` 会话内挂载原生 MCP 工具完成检索、读取与站内交互，搜索与 `bili_watch` 媒体读取复用进程内能力。

## 辅助分类通道与访客路由

- **辅助推理（`AUX_BACKEND`）**：群聊内容审核（`brain/moderation.mjs`）、QQ 表情识别（`lib/stickers.mjs`）、会话摘要（`lib/session-compacts.mjs`／`lib/topic-threads.mjs`）由 `brain/aux-llm.mjs` 统一承接。设为 `auto`（默认）时，配置 `GEMINI_API_KEY` 则优先直连 Gemini API，否则复用常驻 `agy acp`；也可显式设为 `api` 或 `agy`。
- **访客路由（`GUEST_BRAIN`）**：`OWNER` 的私聊、群内互动、醒来、资讯与 `_任务` 始终使用 `agy`；非主人访客／群聊随机接话可设为 `inherit`（默认，沿用主脑）、`api`（直连 `GEMINI_API_KEY`）或 `off`（关闭非主人独立对话）。

## 内置工具

`plugins/agy/tools.mjs` 直接挂载内置工具：联网搜索与网页读取（`web_search`、`web_fetch`，实现于 `lib/web-tools.mjs`）、只读 B 站工具（`bili_watch`，实现于 `lib/bili-watch.mjs`），以及本地工具（`skill`、`harmonia_schedule`、`news_read`、`autonomy`、`local_files`）。`web_search` 支持可选 `SEARXNG_URL`、`BRAVE_API_KEY`、`TAVILY_API_KEY`，默认使用 Bing RSS 检索并以 DuckDuckGo Lite 作为兜底，无外部插件目录依赖。

## 环境检查

`config/.env` 保持 `BRAIN_TYPE=agy`、`AGY_RUNTIME=windows`，如需自定义可执行文件路径可设置 `AGY_BIN`。运行 `npm run check` 检查 Windows `agy.exe`、工具链、辅助通道与配置就绪状态。
