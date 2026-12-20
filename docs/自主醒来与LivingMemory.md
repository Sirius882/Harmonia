# 自主醒来与 LivingMemory

从根目录[统一控制台](../../manage-console.bat)打开「自主醒来」，可调整开关、频率、额度和静默时段，并查看运行结果、目标与日记。

## 唤醒调度与配额

- 本地时钟每 30 秒检查是否到达下一次积攒时刻，无额外 Windows 时间任务。
- 默认每 10 分钟增加 0.5 无聊值（上限 10）；普通时段唤醒概率为 `min(0.75, 0.10 + 0.05 × 无聊值)`，北京时间 07:00–09:00 且当天未尝试私聊时提高至至少 90%。无聊值仅决定唤醒概率，不控制情绪或人格。
- 默认静默时段为北京时间 23:00–07:00（起止相同表示无静默）。断线或模型未就绪时跳过且不追赶。
- 每次检查最多选一个目标（主人 QQ、经 SnowLuma 当前好友列表确认的 QQ 好友，或白名单群）。各段私聊独立计算最短间隔（默认 35 分钟）、近期对话保护（默认 15 分钟）与每日发送额度（默认 3 次）；所有白名单群共用 35 分钟间隔与合计每日 3 次额度。
- 给主人主动问候当天尚未确认发送时优先尝试（两次优先尝试至少间隔 2 小时）。候选投递前重新确认好友关系与白名单；额度在发送前持久预留，失败不重跑、不确定不补发。
- 同一私聊收到新消息、同范围机器人已有新回复、关闭开关、好友解除、群移出白名单或 `/reset` 均可取消对应轮次。

## 上下文与权限

- 主人 QQ 与微信共享近期窗口，主动问候固定走 QQ。好友沿用访客身份与各自近期聊天；群主动轮次只读本群近期窗口与话题槽，不注入主人私聊历史、本子或旧图片，群审开启时额外审核输入与候选回复（关闭时跳过）。
- 开启「允许浏览」时，主动醒来优先读取统一记忆中最近尚未主动分享过的 B 站观看记录（在 `runtime/wake-state.json` 的 `sharedBili` 持久去重），暂无未分享记录时再用只读 `bili_watch` 或网页搜索找真实聊头。`allowBrowse=false` 时硬移除网页、B 站与 `skill` 工具。
- 常规醒来仅发送文字，无终端、通用文件写改、QQ 账号工具或普通计划创建权限。
- 好友话题以对方自己的语境和明确归属于对方的记忆为准，不套用主人或其他人的爱好与常聊话题。

## 本子工具与控制

`autonomy_remember`、`autonomy_done`、`autonomy_set_goal`、`autonomy_diary` 在主人真实角色聊天、主人醒来与白名单群醒来可用（计划提醒禁用）：

- `autonomy_remember`／`autonomy_done`：直接维护统一 LivingMemory 待办。
- `autonomy_set_goal`：记录当前聊天的今日目标。
- `autonomy_diary`：记录当前聊天的个人日记（最多 60 条，不自动发送）。

目标、日记、配额与最近回执保存在 `runtime/wake-state.json`，本地预览生成在 `runtime/wake-notebook.html`（无监听端口）。配置热读取于 `config/wake.json`，命令行控制：

```powershell
node scripts/wake-control.mjs status
node scripts/wake-control.mjs disable
node scripts/wake-control.mjs enable
node scripts/wake-control.mjs set maxPrivatePerDay 3
node scripts/wake-control.mjs set maxGroupPerDay 3
node scripts/wake-control.mjs set allowGroup false
node scripts/wake-control.mjs render
```
