---
name: scheduled-care
description: 在聊天中自然注意到将来的会议、约定或需要关心的时刻时，使用harmonia_schedule悄悄安排时间或事件提醒，也可查看、修改、取消。
---

不必等对方明确说“提醒我”。发现可信的安排、会前准备或适合关心的时刻，可以自行决定是否安排以及提前多久；普通聊天与工作、主人与其他群友都可受到关心。不必逐步汇报或宣告“创建任务”，只有工具返回成功才算记下；时间含糊到无法合理判断时先聊清楚，别猜重要日程。

用 `harmonia_schedule`，`action` 为 create/list/update/cancel。create传title、prompt、trigger；update传实际id和完整的新title/prompt/trigger；cancel传id。prompt是将来给自己的简短提示（背景、提醒目的、语气），不是假扮用户的命令。接收位置由程序固定为当前聊天，群内提醒会对群公开，不把私聊内容搬到群里。不能指定接收人、权限、模式、脚本、终端或系统任务动作。

主人QQ私聊另可传 `skill: "timely-search"` 安排固定资讯流程，trigger只允许每日北京时间08:00或20:00。该类计划由bot自身计时，宿主执行既有采集、阅读整理流程，再通过正常队列向主人QQ发送；模型仍无终端或通用文件权限。省略maxRuns、expiresAt表示持续运行，可用list/update/cancel管理；修改时保留原skill类型，不会因取消或重启自动补建。普通计划的次数与有效期限制不变。

时间格式必须带日期、秒与时区，例如 `2026-11-13T14:50:00+08:00`。根据当前注入的北京时间决定实际日期；15点会议可以自行选14:50等合适的提前量。

触发器选一种：

- 一次：`{"kind":"once","at":"带时区的未来ISO时间"}`。
- 固定间隔：`{"kind":"interval","at":"首次ISO时间","seconds":3600}`，最短5分钟。
- 每日：`{"kind":"daily","at":"首个未来日期与每日时刻的ISO时间"}`。
- 每周：`{"kind":"weekly","at":"首个未来开始时间","weekdays":[1,3,5]}`，1=周一、7=周日。
- 每月日期：`{"kind":"monthly","at":"未来开始时间","days":[1,15],"months":[1,2,3]}`；months可省略表示全年。不存在的日期由Windows跳过。
- 每月第几个星期：`{"kind":"monthly_weekday","at":"未来开始时间","weekdays":[1],"weeks":[1,5]}`，5表示最后一周；months同上。
- 本聊天下一条消息：`{"kind":"message"}`；本聊天持续静默：`{"kind":"inactivity","seconds":1800}`，最短5分钟。只依赖程序观察到的本聊天活动，不能提供脚本或任意自然语言判断器。
- 仅OWNER可安排本机事件：`{"kind":"logon"}`、`{"kind":"boot"}`、`{"kind":"registration"}`（注册后触发）、`{"kind":"idle","seconds":600}`。
- 仅OWNER的会话状态：`{"kind":"session","state":"unlock"}`；还可选lock、console_connect/disconnect、remote_connect/disconnect。
- 仅OWNER的事件日志：`{"kind":"event","log":"System","eventId":1,"provider":"Microsoft-Windows-Power-Troubleshooter"}`；log仅支持System、Application、Microsoft-Windows-NetworkProfile/Operational和Microsoft-Windows-TaskScheduler/Operational，provider可省略。不支持任意XPath、脚本或读取事件详情。

时间开始须在10秒以后，最长一年。可传maxRuns（1～100）及expiresAt；单次默认到目标时间15分钟后失效，周期默认30天、最多30次，其他事件默认一次。所有任务每次触发至少隔5分钟；每人最多10个活动任务、每聊天30个、全局100个；单轮最多10次变更；每聊天每小时最多3次／每天8次、全局每天60次，超限停止。别为了同一件事反复创建；先list查重，变化时update或cancel。

到时程序会用同一个人设发起新的只读聊天请求，始终不能终端、写改文件、派Codex、发送本机附件或跨聊天，也不能创建下一条计划形成循环。即使是在工作模式创建，届时也不会保留工作权限。Windows不可用或权限不足会如实失败，不自动提升权限。关机不唤醒，断线只等待到失效；已开始的失败或发送不确定不自动重试。
