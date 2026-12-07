# 16　文件级改造与兼容策略

文件路径均相对上传项目根目录。这里写明在哪个边界改、哪些旧行为需要保留、什么时候才能删除旧代码。新文件名、API 和数据库版本在第 07、17 章都是提案。

|现有文件/函数|保留|修复或抽出|旧数据、验证与移除条件|
|---|---|---|---|
|apps/desktop/electron/main.cjs::registerBridge，core-process.cjs::CoreProcess|随机令牌/环回握手、stdin 生命周期、来源 id 读取、专用 native 选择器|将读大文件改为局部 byte range 或只读受控流，工作区切换失效；补端点策略与故障原因|原 Bridge 仍服务小文件；用 50 MiB 样本分别测主进程/renderer 内存；旧方法保留到新协议全平台 smoke 通过|
|apps/desktop/electron/policy.cjs、preload.cjs、apps/desktop/src/types.ts|来源筛选与可信 frame、流 handle、明确导入/备份方法|从共用路由契约生成 allowlist fixture；新 /evidence /artifacts /research 逐项登记；避免添加任意 URL/文件调用|旧 UI 不必重写；每个新增 API 必有主进程及服务端拒绝错误参数测试|
|apps/desktop/electron/extract.mjs、ocr.mjs、crates/notebook-doc-import/src/*、notebook-core/src/document_worker.rs|PDF.js 逐页渲染、OCR 回退、有界单进程文档提取|扩 PageRecord→Block/Locator；先原生 PDF geometry，再 OCR/表格；Office 返回结构与旧 content 双形态|Raw 页文本及旧 worker 仍能对照；禁止把坐标推测为真实；权重和 Python 工具作为可选组件分发|
|crates/notebook-core/src/store.rs、source_imports.rs、source_imports/assets.rs、transfer.rs、workspace_backup.rs|WAL 事务、暂存/安装、旧单本 JSON、全库备份还原|分开资产哈希、文本哈希和出处；原始资产、修订、块关联；逐个回填 v10 并扩归档|数据库备份/JSON 类型分别往返；允许无原件；对账后才调整原有 UNIQUE 约束；不能用空坐标填补旧数据|
|crates/notebook-core/src/api.rs::rank_chunks、retrieval.rs、library_search.rs、record_index.rs、index_rebuild.rs|中文/英文 baseline、BM25/RRF、模型指纹与失效触发器|SQL 下推支持范围；复用候选流、增加 FTS5 影子版本；Ask/Chat 统一 hybrid 或标清两者|小样本用旧精确扫描做 oracle；混合中英文和近同音测试通过才默认切换；向量缓存可重建|
|evidence.rs、notebook_chat.rs、source_chat/answer.rs、ask/grounding.rs|ScopeStamp、历史上下文过滤、来源变更复核和 snapshot|共享 ContextPlan 与 EvidenceRef，普通回答使用区分“有据/部分/不足”的合同；单文按剩余预算取相关段|旧 [n] 修订和备份历史继续 readable，仅向新消息发布结构化状态；新旧消息在同一会话测试|
|crates/notebook-core/src/providers.rs、providers/streaming.rs、notebook-gemini-adapter、apps/desktop/electron/key-vault.cjs|scope 绑定凭据、四协议、endpoint 快照、SSE 格式/超时处理|先抽目标地址策略和各模型能力/预算；后按实际差异拆协议实现。TTS/STT 型号、上下文窗口、请求 id 成为显式参数|保留原配置和 Ollama 无钥模式；绝不因已选模型失效自动改发云端；删除重复 prompt 构造前跑每种协议夹具|
|crates/notebook-core/src/jobs.rs、source_imports/files.rs::handoff、ask.rs、ask/events.rs|Ticket、原子发布、重试家族、取消和 SSE 观察|持久化 step、预算、attempt/receipt；外部 STT 前先领取并记录；网页搜索只可提议候选|旧 queued/running 恢复规则继续适用于不含新步骤的老 job；故障注入后再开放自动恢复|
|transformations.rs、api.rs::run_transformation、insights.rs、ask/save.rs、App.tsx::answerToNote|模板、模型选择、进笔记/洞见和旧 Markdown|生成结果同时记录 artifacts/claims；共用范围检查；笔记保存时保留来源消息关系|保留 Markdown 为旧 API 投影，先把一个报告模板切换；人工编辑分支通过后再合并重复保存逻辑|
|podcast.rs::create_episode/generate_speech、PodcastStudio.tsx、podcast.test.mjs|后台合成票据、角色、历史 episode、播放界面|接选源及证据；创建段落与句子版本；替代隐式成功回退，校验音频真实解码、时轴、文件持久化|旧音频可直接播放；新数据可重新生成单句。待新路径完成和历史兼容后移除截前 180 字的静默回退|
|apps/desktop/src/App.tsx::App/SourceDialog/NoteDialog、PdfViewer.tsx、RichMarkdown.tsx、styles.css|三栏布局、文本快照和键盘回焦基础；PDF 原件 canvas|抽 EvidenceInspector 与 ReaderPane、工作区选择状态。处理 PDF 读文件错误与渲染错误；只忽略取消异常；长列表分页/虚拟化|先改一个阅读器路径，旧窗口和搜索结果可回；现有 ui-smoke/ui-document-import 保持通过|
|apps/desktop/src/LibraryAsk.tsx、LibraryResearch.tsx、SourceImports.tsx、TemplateManager.tsx|源范围、队列、异步回执、模板预览|把外网发现从库内 Ask 分为独立任务入口，增加候选审阅/失败恢复；导入显示目的地和材料类型|手工 URL/全库检索继续存在；旧模板 id 和工作区设置可迁移|
|scripts/builder-config.cjs、.github/workflows/desktop-build.yml、docs/validation.md、THIRD_PARTY_NOTICES.md|本地编译、Windows 构建、测试和 packaged smoke|分平台冻结可发布包凭证，收集原生、WASM、字体、OCR、音视频依赖和对应许可；修正文档里的旧版描述|验证实际 ASAR/外置资产和 macOS 签名；所有未测平台显示范围；单列本轮失败/未运行|

## 可借鉴与应自研的接口

参考上游 context_builder 的选源与阶段配置，直接对照上游 prompt、处理边界或少量有许可的行为夹具。上游将 Ask 拆为规划/分答/综合，可用相同独立阶段给 Rust 增加可观测性。播客使用节目 profile 与语音 profile 分离；本地仍要补版本化脚本、句级证据、分段资产与解码门禁。上游源码与函数永久链接在第 03 章，发布条款见第 19 章。

暂不引入额外服务做元数据主库，也没有删除已有 crate 的理由。先在旧 API/备份均可读的前提下增量增加表和投影；实际达到横跨两个独立调用者的模块再提为 crate。一个文件拆小本身不能验收，需通过正常的用户入口复测原有行为，同时显示可以解决的新问题。

[当前代码与调用链](04_CURRENT_CODEBASE_AUDIT.md) · [开发任务与具体源码行](17_CODING_AGENT_TASKS.md) · [开源上游](03_OPEN_NOTEBOOK_SOURCE_REVIEW.md)
