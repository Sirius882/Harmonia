# B 站 AI Bot

从[统一控制台](../../manage-console.bat)打开「B 站 AI Bot」。上方提供 B 站后台活动总开关，扫码登录、评论、私信、动态、看视频、追番与各项站内互动开关在同一面板内管理。总开关与各项外部行为默认关闭；扫码仅连接账号，后台活动同时受自主醒来的开关与静默时段约束。面板内的「站内活动」保存执行时刻与限额，人设、模型、长期记忆和作息沿用 Harmonia 统一入口。

## 工具与推理

- 聊天与醒来共用只读工具 `bili_watch`（由 `plugins/agy/tools.mjs` 封装 `lib/bili-watch.mjs`，支持视频搜索、热门、详情、字幕、评论、弹幕、番剧搜索／详情／放送表／排行、本机 ASR 转写与抽帧精看，详见[视频读取](视频读取.md)）。
- B 站站内模型推理经本机桥接 `/harmonia/bilibot-infer` 调用常驻 `agy acp` 进程（支持图片输入），工具交互通过单次 `agent_run` 会话原生挂载 MCP 工具完成；联网搜索（`operation=search`）与媒体读取（`operation=inspect`）由桥接直接复用进程内的 `lib/web-tools.mjs` 与 `lib/bili-watch.mjs` 引擎。
- 角色人设每次读取唯一 `config/PERSONA.md`。媒体读取、站内事件、调度和面板运行时均由 Harmonia 托管，`scripts/port-bilibot.py` 生成使用 Harmonia 运行时接口的业务代码。

## 记忆与自主活动

- 长期记忆统一存储在 LivingMemory，B 站新经历与聊天、自主醒来共用同一索引并保留视频、评论线程、作者等内部结构化来历。B 站面板只显示统计，长期条目在统一控制台的「LivingMemory」管理。
- B 站自有 SQLite 仅保存已读／去重、番剧进度、账号活动、回执与缓存等站内状态。
- 自主醒来时钟同时驱动站内分支，共享北京时间和静默时段。开启「允许浏览」后，可在允许时段执行已开启的 B 站浏览分支；主人私聊、QQ 好友私聊与白名单群聊醒来会优先读取近期尚未主动分享过的 B 站观看记录，并在确认发出后标记已分享避免重复。暂无未分享记录时，先用只读 `bili_watch` 或搜索寻找真实聊头再开口。
- **硬件高负载不出门**：定时浏览分支（`proactive`、`special_follow`、`bangumi`、`dynamic_watch`）在到点时经 `scripts/bilibot_outing_gate.py` 检测本机硬件是否空闲（复用 `config/asr-idle.json` 与 `scripts/hardware_idle.py`）。若硬件紧张则暂缓出门并持久化到 `runtime/bilibili-ai-bot/outing-defer.json`，避免被调度器 5 分钟宽限期直接跳过；之后按 `bilibotRecheckSeconds`（默认 60 秒）定期复检，连续 `bilibotConfirmChecks`（默认 2 次）确认空闲后才补跑出门。期间同一分支后续到点会合并至最新时刻，进入静默时段或跨天则放弃该延期。
- 站内账号总开关独立控制 B 站后台活动；聊天中的只读查询随时可用。
