# LivingMemory 长期记忆

从[统一控制台](../../manage-console.bat)打开「LivingMemory」管理页，可按正文或数字编号查找、新增、修正、遗忘和导出记忆，也可更新待办完成状态。页面与 Harmonia 共用本机端口并使用独立管理凭据，编辑走同一写入进程；新增与编辑支持长篇多段正文，无单条字数上限。

长期记忆引擎为 LivingMemory 2.10.0：Harmonia 启动本机 Python 子进程，通过标准输入输出调用记忆引擎；存储复用 AstrBot 4.29.0 的 SQLite／FAISS 组件，中文嵌入使用本机 ONNX 模型 `BAAI/bge-small-zh-v1.5`。上游版本与下载校验和记录在 `Harmonia/vendor-sources.json`。

## 聊天与待办

- 主人及访客私聊、白名单群和自主醒来轮次共用同一个记忆库。召回以本轮文字和最近三条焦点记录为查询，QQ 好友私聊补充当前对象的 QQ 号和昵称，好友醒来仅使用当前对象及其近期聊天做查询。每轮最多带回 12 条，结合关键词、向量与图谱检索；提供给模型的资料仅含数字编号、北京时间日期与正文（待办另附完成状态）。
- 模型自主决定何时记住、修正或遗忘，通过 `facts`、`todos` 与 `memoryEdits` 写入 LivingMemory。修正限本轮可见编号；内部 UUID、时间、来源等元数据保存在数据库。
- `/完成` 与醒来本子工具直接操作同一库的待办；普通计划提醒丢弃模型输出的记忆变更；工作模式不读写 LivingMemory。
- 资讯标题兴趣判断读取整份角色记忆的只读导出，仅向模型传入编号、日期、正文与完成状态。文本备份直接从库内导出。
- 自动遗忘由 `lib/memory-forget.mjs` 管理，可在统一控制台开关与调整参数；B 站看片记忆具有最低初始重要度、最高衰减倍率与独立保留天数（默认 2 天）。

## 数据与恢复

- 权威数据位于 `Harmonia/runtime/livingmemory/`：`livingmemory.db` 保存原文与元数据，`graph.db` 与两个 `.faiss` 文件用于检索，`active.json` 保存激活标记与校验计数。
- 运行 `powershell -File scripts/install-livingmemory.ps1` 可重装固定版本依赖；从可移植导出重建时，先停止桥接再运行 `node scripts/migrate-livingmemory.mjs [源 JSON 路径]`（已存在的库会被保留）。完成后启动服务并检查 `/health` 的 `memory` 字段与 `npm run check`。
- 完整恢复运行时库时，先停止桥接再备份或还原整个 `runtime/livingmemory/` 目录。
