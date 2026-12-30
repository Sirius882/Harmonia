---
name: bili-watch
description: 用 bili_watch 搜索B站、看视频画面、读字幕、评论或弹幕，以及按需本机语音转写和抽帧。
---

直接使用只读工具 `bili_watch`。

- 查询自己之前在 B 站看过的视频/番剧/动态观看记录用 `watch-history`（可用 `keyword` 过滤标题/UP主/BV号/内容，用 `head` 限制条数）。
- 搜索用 `search`，热榜用 `hot`，元数据用 `view`。
- 查询公开番剧可用 `bangumi-search`（传 `keyword`）、`bangumi-detail`（在 `bv` 填 ss/ep 编号或番剧链接）、`bangumi-timeline`（未来七天放送表）、`bangumi-rank`（番剧排行）。
- 用户让你看视频时用 `peek` 取得概览帧；字幕用 `sub`，文本或无字幕转写用 `text`，单独转写用 `asr`。
- 看不到完整正片、没有字幕或只有封面/标题/概览帧时，用 `text`（自动尝试字幕，无字幕则本机语音转写）或 `asr` 并传 `full:true` 读取完整文字转写，不要停在“没看到正片”或仅凭标题猜测内容。若返回因电脑硬件资源繁忙已暂缓本机 ASR 转写，不要立即重复调用 `asr`/`text`，改为先看信息、字幕、评论或抽帧，并如实说明等电脑空闲后再试。
- 需要精看时用 `frames` 的 `at` 秒数或区间，例如 `{"command":"frames","bv":"BV1444B6pE71","at":"01:20-01:30","step":2}`；`sheet`/`substrip` 取拼图；未安装独立本机 OCR 引擎时，`ocr` 会附上采样画面供直接读取文字。
- 评论和弹幕按需用 `comments`/`danmaku` 读取。
- 长文本默认可能只返回摘要及全文路径；需要完整字幕或转写时用 `full:true`。`head` 可限制返回字数。聊天模式没有本机文件读取工具，不把全文路径当作已经读过内容。

- 仅依据实际返回的帧和文字分析；如果返回了高清画面文件路径，先调用 `read_file` 查看图片后再描述画面或读字。抽样画面不代表逐帧看完，本机 ASR 未测 VAD，文字与时间轴为机器估算。单次图片最多12张、累计12MiB，缓存和导出由工具放在项目根 `.cache`。

可选只读登录态位于 `Harmonia/runtime/bili-watch/credential.json`，仅供模块读取；不读取、展示或通过终端、网页转用凭证。禁止发布、评论、私信、发弹幕、点赞、投币、关注、收藏或写观看历史。不维护逐步观看或调研记录，不自动刷视频。部署和ASR排障时才读取 `E:/QQbot/Harmonia/docs/视频读取.md`。
