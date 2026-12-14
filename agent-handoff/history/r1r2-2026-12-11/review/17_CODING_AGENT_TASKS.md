# 17　Coding Agent 开发卡

每卡对应一个可追踪问题和一组验收。任务 ID 是主键，阶段是所属交付线，实际先后按依赖图。时间为熟悉项目的工程师人日范围，不是排期承诺。参考的已有文件已在本次快照定位；「建议新增」是可按仓库命名习惯调整的落点。三项 P3 实验的大范围云服务不含在首个试验工作量。

## T01　锁定可复现的桌面基线

- **关联能力**　G01 · G06 · G09 · G25 · G61
- **问题**　I01
- **测试**　E01
- **优先级**　P0
- **预计人日**　2–4
- **前置**　可立即开始
- **目标/现状**　历史清单与上传源码不完全匹配，Linux 无本轮锁版桌面运行
- **现有文件与入口**　README.md · SOURCE-MANIFEST.sha256 · .github/workflows/desktop-build.yml · docs/validation.md
- **建议新增**　scripts/review-baseline.mjs
- **具体改动**　CI 为实际 ZIP/commit、lock、工具链、夹具和安装包写哈希。现有单元、集成、UI、packaged 分开存日志和退出状态；补仅构建离线恢复样例。
- **接口与数据**　test_receipt(snapshot,toolchain,fixture_hash,real_provider,report_hash)
- **测试**　固定 Windows x64 和 Linux 运行相同输入；篡改候选快照标识必须拒绝复用旧证据。
- **验收**　新快照有唯一 CI 凭证，能从安装包创建本、导入 PDF、提问、点回并保存；mock/真实模型分列。
- **风险**　旧测试环境漂移
- **回退**　保留上一版本构建与证据，重建门禁独立于产品
- **完成定义**　新快照有唯一 CI 凭证，能从安装包创建本、导入 PDF、提问、点回并保存；mock/真实模型分列。 通过对应 E01，附固定构建/夹具/环境/命令与结果，原有相关入口回归通过，更新必要的契约与迁移说明。

## T02　模型能力与外发策略

- **关联能力**　G17 · G39 · G65 · G66
- **问题**　I02
- **测试**　E02
- **优先级**　P0
- **预计人日**　4–7
- **前置**　T01
- **目标/现状**　来源、STT/TTS/embedding 会依赖不同供应商；本机工作区标签无法说明数据目的地
- **现有文件与入口**　crates/notebook-core/src/providers.rs:11 (validate_base_url) · crates/notebook-core/src/source_imports/files.rs:101 (handoff) · apps/desktop/src/App.tsx:739 (ProviderForm) · apps/desktop/electron/key-vault.cjs
- **建议新增**　crates/notebook-core/src/model_policy.rs
- **具体改动**　按 chat/embed/stt/tts 分配 endpoint 与 capability，统一 dispatch 先判工作区网络策略、允许的 origin 与输入种类；仅持久化配置标识，钥匙沿用 vault。
- **接口与数据**　ModelCapability, EgressPolicy, dispatch_receipt(kind,destination,estimated_size)
- **测试**　在本机可记录流量的假端点验证脱网、LAN/云切换、重定向和音频转录；测试只记录元数据。
- **验收**　offline 模式零外部连接；Hybrid 在运行前说明所发材料，缺能力给明确恢复操作。
- **风险**　旧配置默认为何种信任
- **回退**　保留原 provider，逐工作区显式开启新策略；禁止隐式放宽离线承诺
- **完成定义**　offline 模式零外部连接；Hybrid 在运行前说明所发材料，缺能力给明确恢复操作。 通过对应 E02，附固定构建/夹具/环境/命令与结果，原有相关入口回归通过，更新必要的契约与迁移说明。

## T03　原件身份和不可变来源版本

- **关联能力**　G03 · G06 · G09 · G12 · G23 · G29
- **问题**　I03
- **测试**　E03
- **优先级**　P0
- **预计人日**　5–8
- **前置**　T01
- **目标/现状**　kind+pages 去重可能合并不同图形原件；原版导入仅在 created 保存文件
- **现有文件与入口**　crates/notebook-core/src/store.rs:219 (insert_library_source_with_id) · crates/notebook-core/src/source_imports.rs:519 (run) · crates/notebook-core/src/transfer.rs:122 (import) · crates/notebook-core/src/workspace_backup.rs:103 (export) · crates/notebook-core/src/source_imports/assets.rs
- **建议新增**　crates/notebook-core/src/source_version.rs
- **具体改动**　分开 raw_sha256、提取哈希、来源 origin；给共享正文建立不同来源/版本。回填 v10、建立引用投影、加 backup manifest，保留无原件状态。
- **接口与数据**　source_versions/assets_v2；单本导出可增可选 version/evidence 字段
- **测试**　同字异图/同文件异名/镜像 URL/陈旧数据四组；恢复新旧归档后逐字节比对与 FK 对账。
- **验收**　不同像素原件可各自打开；共享内容不覆盖出处；旧快照仍可阅读。
- **风险**　旧 UNIQUE 约束和引用迁移
- **回退**　迁移前快照恢复；先加表双读，验证后改去重写入
- **完成定义**　不同像素原件可各自打开；共享内容不覆盖出处；旧快照仍可阅读。 通过对应 E03，附固定构建/夹具/环境/命令与结果，原有相关入口回归通过，更新必要的契约与迁移说明。

## T04　结构化解析与 PDF 锚点

- **关联能力**　G09 · G10 · G11 · G18 · G19 · G24 · G29
- **问题**　I04
- **测试**　E04
- **优先级**　P0
- **预计人日**　7–14
- **前置**　T03
- **目标/现状**　页文本丢几何、图表、读序，单段 OCR 无结构
- **现有文件与入口**　apps/desktop/electron/extract.mjs:74 (extractFile) · apps/desktop/electron/ocr.mjs:87 (createRecognizer) · crates/notebook-doc-import/src/lib.rs:56 (extract) · crates/notebook-core/src/document_worker.rs:48 (read_document) · crates/notebook-core/src/retrieval.rs:30 (chunk_pages) · apps/desktop/src/PdfViewer.tsx:29 (PdfViewer)
- **建议新增**　crates/notebook-core/src/doc_blocks.rs
- **具体改动**　发出 Page/Block/Quad 结构与坐标约定，入库版本、标题树及子块；先原生 PDF 和 OCR 行，图表格建立候选裁片。保留旧 pages 投影。
- **接口与数据**　doc_blocks(version_id,parent_id,kind,ordinal,locator,quality)
- **测试**　双栏/旋转/跨页表注/中英文/scanned 金标，逐页遮罩检查，人工核对 2 种缩放。
- **验收**　能回定位原句；缺 bbox 诚实降级；复杂表格过不了门槛时显示待核。
- **风险**　OCR 定位与旋转坐标不一
- **回退**　按来源保留旧 parser 以及旧块；禁用高级解析包
- **完成定义**　能回定位原句；缺 bbox 诚实降级；复杂表格过不了门槛时显示待核。 通过对应 E04，附固定构建/夹具/环境/命令与结果，原有相关入口回归通过，更新必要的契约与迁移说明。

## T05　标识媒体材料与 STT 阶段

- **关联能力**　G16 · G17 · G24 · G65
- **问题**　I05
- **测试**　E05
- **优先级**　P1
- **预计人日**　4–8
- **前置**　T02 · T03
- **目标/现状**　字幕失败后可能退成描述；STT 在提取交接内发请求，缺分段级结果契约
- **现有文件与入口**　crates/notebook-core/src/providers.rs:977 (fetch_web_source) · crates/notebook-core/src/source_imports/files.rs:101 (handoff) · crates/notebook-core/src/document_worker.rs:26 (read_subtitle) · apps/desktop/src/SourceImports.tsx
- **建议新增**　crates/notebook-core/src/media_source.rs
- **具体改动**　记录 transcript/description/web_text 的 provenance，保留 cue 起止；转录按模型限制分段，领取步骤后才外发。
- **接口与数据**　SourceMediaKind, CueSpan, transcription_attempt, consent_ref
- **测试**　三个公开自制录制回放夹具：无字幕、有字幕、无对白；合成标尺音频测试取消及重复手交。
- **验收**　描述不被称为转录；重复交接不重复发送，失效字幕留清晰解释。
- **风险**　外部字幕页面变化、模型时长限制
- **回退**　保留旧纯文显示和手工贴字幕入口
- **完成定义**　描述不被称为转录；重复交接不重复发送，失效字幕留清晰解释。 通过对应 E05，附固定构建/夹具/环境/命令与结果，原有相关入口回归通过，更新必要的契约与迁移说明。

## T06　统一上下文预算与长文路由

- **关联能力**　G25 · G27 · G28 · G31 · G33
- **问题**　I06
- **测试**　E06
- **优先级**　P0
- **预计人日**　4–8
- **前置**　T01
- **目标/现状**　Notebook 最低 50k 字符、小模型易超窗；单来源读取前缀
- **现有文件与入口**　crates/notebook-core/src/notebook_chat.rs:30 (run) · crates/notebook-core/src/source_chat/answer.rs:111 (evidence) · crates/notebook-core/src/retrieval.rs:284 (context_with_budget) · crates/notebook-core/src/evidence.rs:100 (chat_evidence)
- **建议新增**　crates/notebook-core/src/context_plan.rs
- **具体改动**　给最终请求减去系统/问题/历史/工具/输出占用；按任务选择全文、定向检索或章节覆盖。复用 ScopeStamp，披露截断与所读章节。
- **接口与数据**　ContextPlan(max_input,output_reserve,scope,mode,coverage,estimated)
- **测试**　4K/8K/长窗下中英+长历史，答案置首页/末页，mock 端拒绝超预算体；对比现版。
- **验收**　约定模型无超预算请求；末页唯一答案可检索；整篇总结显示已读章节。
- **风险**　估算误差与模型限额漂移
- **回退**　按协议回退保守计量和旧检索，保留输出预留
- **完成定义**　约定模型无超预算请求；末页唯一答案可检索；整篇总结显示已读章节。 通过对应 E06，附固定构建/夹具/环境/命令与结果，原有相关入口回归通过，更新必要的契约与迁移说明。

## T07　按范围检索与混合排序

- **关联能力**　G25 · G26 · G27 · G30 · G35
- **问题**　I07
- **测试**　E07
- **优先级**　P0
- **预计人日**　5–9
- **前置**　T01 · T03
- **目标/现状**　BM25 查询时重分词，向量按 fingerprint 扫后过滤；Ask 的 hybrid 与普通聊天定义不同
- **现有文件与入口**　crates/notebook-core/src/api.rs:367 (rank_chunks) · crates/notebook-core/src/retrieval.rs:185 (bm25) · crates/notebook-core/src/library_search.rs:450 (search) · crates/notebook-core/src/ask.rs:400 (run) · crates/notebook-core/src/record_index.rs
- **建议新增**　crates/notebook-core/src/search_index.rs
- **具体改动**　先下推范围和字段投影，复用稀疏/向量候选融合；以固定分词数据比较 FTS5；按 generation 原子切换，保留精确对照。
- **接口与数据**　SearchPlan(scope,kind,mode,k), index_generation, explain_mode
- **测试**　固定术语、相同缩写、多语、两库隔离；每题记录候选、Recall/MRR、读取行数、P50/P95。
- **验收**　10k 场景候选读取随选集收敛；质量不劣于基线；无外本内容参与模型输入。
- **风险**　中文分词损失、切换期间漏索引
- **回退**　按特性开关回精确检索，保留旧代索引
- **完成定义**　10k 场景候选读取随选集收敛；质量不劣于基线；无外本内容参与模型输入。 通过对应 E07，附固定构建/夹具/环境/命令与结果，原有相关入口回归通过，更新必要的契约与迁移说明。

## T08　统一可核对回答、拒答与笔记引用

- **关联能力**　G20 · G26 · G29 · G30 · G31 · G32 · G41
- **问题**　I08
- **测试**　E08
- **优先级**　P0
- **预计人日**　6–12
- **前置**　T03 · T04 · T06
- **目标/现状**　普通聊天可发布无引事实，Ask 的结构化引用未延续到普通笔记；PDF 只到页
- **现有文件与入口**　crates/notebook-core/src/evidence.rs:279 (citations) · crates/notebook-core/src/retrieval.rs:322 (parse_citation_labels) · crates/notebook-core/src/ask/grounding.rs:120 (parse_reply) · crates/notebook-core/src/ask/save.rs:85 (format_note) · apps/desktop/src/App.tsx:460 (answerToNote) · apps/desktop/src/PdfViewer.tsx:29 (PdfViewer)
- **建议新增**　crates/notebook-core/src/claims.rs · apps/desktop/src/EvidenceInspector.tsx
- **具体改动**　共用 AnswerOutcome 与 claim-evidence，接受独立 insufficient；数字/单位检查；保存到笔记时存关系；citation reader 显示快照、原文、高亮和变更。
- **接口与数据**　evidence_refs/claim_edges；API 旧消息继续有 citations 字段
- **测试**　合法编号错文、冲突、范围改变、没有材料、缺原件、笔记脱离会话、重启再点引文。
- **验收**　普通回答→笔记→重新打开→精确原文可通；无据不造引用，错引标识。
- **风险**　过严验证误拒答
- **回退**　双写旧消息和新结构；失去 anchor 时保留历史摘录
- **完成定义**　普通回答→笔记→重新打开→精确原文可通；无据不造引用，错引标识。 通过对应 E08，附固定构建/夹具/环境/命令与结果，原有相关入口回归通过，更新必要的契约与迁移说明。

## T09　作品版本与有据报告

- **关联能力**　G41 · G42 · G43 · G44 · G50 · G59
- **问题**　I09
- **测试**　E09
- **优先级**　P1
- **预计人日**　6–11
- **前置**　T08 · T10
- **目标/现状**　模板生成文字笔记；跨作品没有统一的依据、对象、版本与重渲染
- **现有文件与入口**　crates/notebook-core/src/api.rs:957 (run_transformation) · crates/notebook-core/src/transformations.rs:148 (compose_prompt) · crates/notebook-core/src/store.rs:406 (create_note) · crates/notebook-core/src/ask/save.rs:85 (format_note) · apps/desktop/src/App.tsx:890 (NoteDialog)
- **建议新增**　crates/notebook-core/src/artifacts.rs · apps/desktop/src/ArtifactEditor.tsx
- **具体改动**　先接 Report/FAQ/StudyGuide，单节或题独立 id；run、模型/提示版本、evidence_id 和人工修订一起写。Markdown 继续作为导出视图。
- **接口与数据**　artifact_versions, artifact_claim_evidence, patch(base_version,node_id)
- **测试**　编辑一节、生成失败、并发编辑 409、旧 Markdown 导入、导出引用的往返。
- **验收**　Report 可编辑、导出、复核；失败不覆盖现有作品，人工修改可恢复。
- **风险**　首版 schema 过度泛化
- **回退**　先限三种文本产物；回读旧笔记/导出 MD
- **完成定义**　Report 可编辑、导出、复核；失败不覆盖现有作品，人工修改可恢复。 通过对应 E09，附固定构建/夹具/环境/命令与结果，原有相关入口回归通过，更新必要的契约与迁移说明。

## T10　长任务 checkpoint 与任务中心

- **关联能力**　G34 · G36 · G40 · G50 · G62
- **问题**　I10
- **测试**　E10
- **优先级**　P0
- **预计人日**　5–10
- **前置**　T01
- **目标/现状**　后台任务真实存在；重启标失败，外部副作用和局部重算不能区分
- **现有文件与入口**　crates/notebook-core/src/jobs.rs:445 (Ticket) · crates/notebook-core/src/store.rs:6 (initialize) · crates/notebook-core/src/ask.rs:400 (run) · crates/notebook-core/src/podcast.rs:440 (generate_speech) · apps/desktop/src/job-status.ts
- **建议新增**　crates/notebook-core/src/job_steps.rs · apps/desktop/src/TaskCenter.tsx
- **具体改动**　扩充 recipe 和实际 step receipt，领取/重试/取消/发布同事务边界，事件游标，连接关闭可继续观察。
- **接口与数据**　workflow_steps, attempts, budget, last_event_id, idempotency_key
- **测试**　逐阶段中断/重启/并发重试，检查输出唯一、未知收费操作暂停、原完成子步可重用。
- **验收**　对确定性步骤断点恢复；远程状态未知可见；取消后不发布结果。
- **风险**　供应商幂等能力不一
- **回退**　旧 recipe 走现有 failed+人工 retry，保留兼容读取
- **完成定义**　对确定性步骤断点恢复；远程状态未知可见；取消后不发布结果。 通过对应 E10，附固定构建/夹具/环境/命令与结果，原有相关入口回归通过，更新必要的契约与迁移说明。

**稍后执行的增量。** 稍后执行使用本机持久 not_before，重启后重新计算到期项；关闭程序时不承诺按时唤醒。 另用假时钟覆盖到时、休眠错过、重启与取消延期任务。

## T11　Web 发现、候选审阅与有界研究

- **关联能力**　G15 · G35 · G36 · G37 · G40
- **问题**　I11
- **测试**　E11
- **优先级**　P1
- **预计人日**　7–14
- **前置**　T02 · T07 · T08 · T10
- **目标/现状**　当前库内 Ask 与 URL 导入没有相连的外部搜索、逐项审核及缺口追加步骤
- **现有文件与入口**　crates/notebook-core/src/ask.rs:400 (run) · crates/notebook-core/src/providers.rs:977 (fetch_web_source) · crates/notebook-core/src/source_imports.rs:519 (run) · apps/desktop/src/LibraryAsk.tsx
- **建议新增**　crates/notebook-core/src/research_candidates.rs · apps/desktop/src/ResearchInbox.tsx
- **具体改动**　先用录制 SearchProvider 做 Fast Research；Deep 只允许有预算的 plan/search/read/propose，外部候选审阅后入库。
- **接口与数据**　ResearchRun/Candidate/decision/import_receipt，记录 origin 与 scope
- **测试**　相同检索录制、候选重复、拒绝入库、超预算、跳转失效、关窗重开、研究不足。
- **验收**　可区分发现/已读/已导入，报告逐项有据，达到预算停止。
- **风险**　检索许可、网页风格变化
- **回退**　禁用外部连接器，原库内 Ask 和手工导入继续可用
- **完成定义**　可区分发现/已读/已导入，报告逐项有据，达到预算停止。 通过对应 E11，附固定构建/夹具/环境/命令与结果，原有相关入口回归通过，更新必要的契约与迁移说明。

## T12　单元格级表格与科研比较表

- **关联能力**　G13 · G30 · G45
- **问题**　I12
- **测试**　E12
- **优先级**　P1
- **预计人日**　5–10
- **前置**　T04 · T09
- **目标/现状**　XLSX 文字化，缺 CSV/schema/单位/可引用数据表
- **现有文件与入口**　crates/notebook-doc-import/src/xlsx.rs:22 (extract) · crates/notebook-doc-import/src/lib.rs:56 (extract) · crates/notebook-core/src/document_worker.rs:48 (read_document) · crates/notebook-core/src/api.rs:957 (run_transformation)
- **建议新增**　crates/notebook-core/src/tables.rs · apps/desktop/src/TableArtifact.tsx
- **具体改动**　先 CSV+XLSX 保留 sheet/坐标、原值/解析值/单位与空值原因，聚合记录输入行，生成后核验每格。
- **接口与数据**　TableIR/CellRef/aggregation_plan；导出 CSV/XLSX 带证据侧表
- **测试**　带行合并、单位换算、缺失分母、前导零数据；复读导出，再点单元格。
- **验收**　关键数字、单位、行列和出处全匹配金标，无据填空。
- **风险**　日期区域格式与扫描表歧义
- **回退**　导出保持原串，无法解析降级只读表格并附裁片
- **完成定义**　关键数字、单位、行列和出处全匹配金标，无据填空。 通过对应 E12，附固定构建/夹具/环境/命令与结果，原有相关入口回归通过，更新必要的契约与迁移说明。

## T13　从资料生成可核验播客

- **关联能力**　G17 · G50 · G51 · G59
- **问题**　I13
- **测试**　E13
- **优先级**　P1
- **预计人日**　6–12
- **前置**　T02 · T09 · T10
- **目标/现状**　手输简报、六句内稿、脚本异常可降级发布且未验证音频解码
- **现有文件与入口**　crates/notebook-core/src/podcast.rs:197 (create_episode) · crates/notebook-core/src/podcast.rs:440 (generate_speech) · crates/notebook-core/src/providers.rs:473 (synthesize_speech) · apps/desktop/src/PodcastStudio.tsx:38 (PodcastStudio) · tests/podcast.test.mjs
- **建议新增**　crates/notebook-core/src/podcast_segments.rs
- **具体改动**　从 EvidenceSet 规划章节/说话人，先校验可编辑台词再 TTS；独立语音 provider/词典；每段缓存、解码、测时、拼接并记录时间线。
- **接口与数据**　PodcastIR,line_id,voice,segment_hash,duration_ms,claim_ids
- **测试**　可合法解码的开源测试音、畸形台词、TS 时长偏差、改一句、取消、重启再播放。
- **验收**　最终音频可从头到尾播放与跳转；改一句只重合成一句；异常情形不标正常完成。
- **风险**　本机 TTS 自然度与音频授权
- **回退**　保留旧 episode/player，按版本区分短简报与来源概览
- **完成定义**　最终音频可从头到尾播放与跳转；改一句只重合成一句；异常情形不标正常完成。 通过对应 E13，附固定构建/夹具/环境/命令与结果，原有相关入口回归通过，更新必要的契约与迁移说明。

## T14　可编辑幻灯片和信息图

- **关联能力**　G56 · G57 · G58 · G59
- **问题**　I14
- **测试**　E14
- **优先级**　P1
- **预计人日**　8–15
- **前置**　T09 · T12
- **目标/现状**　只有幻灯输入与 Markdown；无布局对象、单页改写、导出格式
- **现有文件与入口**　apps/desktop/src/App.tsx:116 (App) · crates/notebook-doc-import/src/lib.rs:56 (extract) · crates/notebook-core/src/api.rs:17 (router) · apps/desktop/src/RichMarkdown.tsx
- **建议新增**　crates/notebook-core/src/slides.rs · apps/desktop/src/SlideEditor.tsx
- **具体改动**　用布局模板、约束求解/文本测量；页、图、轴、数据和证据各有 id；PPTX/PDF/PNG/SVG 的输出按对象能力分级。
- **接口与数据**　SlideIR/FigureIR, editable_object, bounds, citation_ids, renderer_version
- **测试**　中文字体、长公式、可编辑图表、16:9 和单页重写，目标办公软件开档比对。
- **验收**　编辑页后其他页内容不变，0 文本溢出；图与讲稿引用可回查。
- **风险**　Office/PDF 字体度量不同
- **回退**　先用保真 PDF 输出，保留旧作品文件和版本
- **完成定义**　编辑页后其他页内容不变，0 文本溢出；图与讲稿引用可回查。 通过对应 E14，附固定构建/夹具/环境/命令与结果，原有相关入口回归通过，更新必要的契约与迁移说明。

## T15　叙述视频、短片与科学动画

- **关联能力**　G52 · G53 · G55 · G59
- **问题**　I15
- **测试**　E15
- **优先级**　P2
- **预计人日**　10–20
- **前置**　T13 · T14
- **目标/现状**　缺分镜与时间轴、字幕、局部渲染和成片验证
- **现有文件与入口**　crates/notebook-core/src/podcast.rs:440 (generate_speech) · crates/notebook-core/src/api.rs:17 (router) · apps/desktop/src/App.tsx:116 (App)
- **建议新增**　crates/notebook-core/src/video_jobs.rs · apps/desktop/src/StoryboardEditor.tsx
- **具体改动**　基于 slide/scene IR、旁白、ASS/VTT 字幕与授权原图，分段合成；动画首期用允许的图元/关键帧，CPU 渲染限额。
- **接口与数据**　SceneIR, timeline, render_manifest, source_figure, dependency_hash
- **测试**　真实 MP4 解码/音画同步/字幕与纸面数字；改一景，核算重渲染的 scene id。
- **验收**　分镜可审；两种视频模板和一类参数动画能稳定导出并恢复；测 RTF。
- **风险**　编码器字体现实分发成本
- **回退**　保留逐页与音轨交付；禁用某编码器时有明确说明
- **完成定义**　分镜可审；两种视频模板和一类参数动画能稳定导出并恢复；测 RTF。 通过对应 E15，附固定构建/夹具/环境/命令与结果，原有相关入口回归通过，更新必要的契约与迁移说明。

## T16　导图、卡片、测验和学习记录

- **关联能力**　G46 · G47 · G48 · G49
- **问题**　I16
- **测试**　E16
- **优先级**　P2
- **预计人日**　6–12
- **前置**　T09
- **目标/现状**　文本学习指南已有，缺题目对象、评分、跳源与复习状态
- **现有文件与入口**　crates/notebook-core/src/transformations.rs:14 (BUILTINS) · apps/desktop/src/App.tsx:116 (App) · crates/notebook-core/src/api.rs:957 (run_transformation)
- **建议新增**　crates/notebook-core/src/learning.rs · apps/desktop/src/StudySession.tsx
- **具体改动**　区分 MapNode、Flashcard、Question；将练习成绩归到用户进度，不污染来源版本。按题验证唯一答案、证据、干扰项。
- **接口与数据**　LearningIR, learner_state(item,revision), review_history
- **测试**　断点复习，编辑答案触发新 revision，删除来源保留解释快照，安排具有相反证据题。
- **验收**　单卡可编辑复习，测验有反馈与可审答案，导图节点可回原文。
- **风险**　模型生成歧义选项
- **回退**　隐藏低质题，文本指南仍可使用
- **完成定义**　单卡可编辑复习，测验有反馈与可审答案，导图节点可回原文。 通过对应 E16，附固定构建/夹具/环境/命令与结果，原有相关入口回归通过，更新必要的契约与迁移说明。

## T17　建立论断支持的盲评门禁

- **关联能力**　G26 · G29 · G30 · G31 · G44
- **问题**　I17
- **测试**　E17
- **优先级**　P1
- **预计人日**　3–6
- **前置**　T01
- **目标/现状**　仓库通过/失败与引用编号不能说明语义正确率
- **现有文件与入口**　crates/notebook-core/src/evidence.rs:279 (citations) · crates/notebook-core/src/ask/grounding.rs:120 (parse_reply) · tests/note-evidence.test.mjs · docs/validation.md
- **建议新增**　tests/eval/claims_schema.json · tests/eval/score_claims.mjs
- **具体改动**　冻结金标与裁判说明；独立评审员标支持、相反、不可判；保留模型与人工分歧。
- **接口与数据**　claim_gold, annotator, adjudication, confidence_interval
- **测试**　固定检索+固定证据，比较真实模型和有意错引输出，按语种/资料类型汇总。
- **验收**　评估可重复运行、能检出正确数字错条件，标注一致性和失败案例有报告。
- **风险**　LLM-as-judge 偏好
- **回退**　只作告警直到人工与自动裁判达到预定一致性
- **完成定义**　评估可重复运行、能检出正确数字错条件，标注一致性和失败案例有报告。 通过对应 E17，附固定构建/夹具/环境/命令与结果，原有相关入口回归通过，更新必要的契约与迁移说明。

## T18　高级实时和电影式媒体可行性

- **关联能力**　G51 · G54 · G63
- **问题**　I18
- **测试**　E18
- **优先级**　P3
- **预计人日**　10–25
- **前置**　T13 · T15
- **目标/现状**　未见实时交互播客、移动语音或 Cinematic 端到端产品
- **现有文件与入口**　apps/desktop/src/PodcastStudio.tsx:22 (PodcastPlayer) · crates/notebook-core/src/podcast.rs:75 (routes) · apps/desktop/src/App.tsx:116 (App)
- **建议新增**　apps/desktop/src/LiveMediaSession.tsx · crates/notebook-core/src/generative_media.rs
- **具体改动**　按三个可独立关闭的实验线验收：实时语音打断/继续、播客角色有据应答、镜头生成引用与一致性。
- **接口与数据**　RealtimeSession, ApprovedShot, media_rights, budget_ledger
- **测试**　各自检查中断、同场连续性、稿到画面数字一致、超预算与人工否决。
- **验收**　每项单独出可行性/质量/成本，不能用动态幻灯通过电影式验收。
- **风险**　云模型成本、版权、实时延迟
- **回退**　不达标则该实验关闭，已有播客/讲解视频继续工作
- **完成定义**　每项单独出可行性/质量/成本，不能用动态幻灯通过电影式验收。 通过对应 E18，附固定构建/夹具/环境/命令与结果，原有相关入口回归通过，更新必要的契约与迁移说明。

## T19　全链路可观测与性能基线

- **关联能力**　G08 · G26 · G40 · G62 · G66
- **问题**　I19
- **测试**　E19
- **优先级**　P1
- **预计人日**　3–6
- **前置**　T01
- **目标/现状**　无绑定快照的本机硬件基线、任务成本与质量分层证据
- **现有文件与入口**　crates/notebook-core/src/lib.rs · crates/notebook-core/src/providers.rs:244 (request_chat) · crates/notebook-core/src/library_search.rs:450 (search) · crates/notebook-core/src/live_chat.rs:64 (stream_chat)
- **建议新增**　tests/eval/perf_driver.mjs
- **具体改动**　每运行只记录匿名 id、模型、规模、阶段时延/内存/调用量/缓存命中与读取行数；建立冷暖启动、1k/10k/50k 对照。
- **接口与数据**　run_metrics(cpu,gpu,rss,ttft,p95,call_count,unit_cost,estimate)
- **测试**　重复 5 次以上并保存原样本；对锁等待和真实模型期限另分层，断网不上传遥测。
- **验收**　环境和误差有记录，能从一次慢问答区分模型、检索或渲染。
- **风险**　平台计数器不全
- **回退**　缺项显式 null；关闭详细采样
- **完成定义**　环境和误差有记录，能从一次慢问答区分模型、检索或渲染。 通过对应 E19，附固定构建/夹具/环境/命令与结果，原有相关入口回归通过，更新必要的契约与迁移说明。

## T20　工作区、来源导航与桌面易用性

- **关联能力**　G01 · G02 · G21 · G22 · G61 · G64
- **问题**　I20
- **测试**　E20
- **优先级**　P1
- **预计人日**　5–10
- **前置**　T01 · T08
- **目标/现状**　侧栏动作密集，读者在模态中核证；首页/来源 Guide 和聚焦状态分散
- **现有文件与入口**　apps/desktop/src/App.tsx:116 (App) · apps/desktop/src/App.tsx:859 (SourceDialog) · apps/desktop/src/SourceLibrary.tsx:12 (SourceLibrary) · apps/desktop/src/styles.css:72 (workspace-grid)
- **建议新增**　apps/desktop/src/WorkspaceLayout.tsx · apps/desktop/src/SourceNavigator.tsx
- **具体改动**　保留选源与可操作三栏，按工作目的组织导航，阅读器可并排；Source Guide 与手动标签/自动建议可区分，增加可操作键盘提示。
- **接口与数据**　ReaderSelection/FocusReturn, 导航路由状态；复用现有 API
- **测试**　Win/mac 快捷键、1000px 与大屏、键盘回焦、千条来源、并排核对左栏引用。
- **验收**　无鼠标可完成 PDF→引文→笔记；返回保留原滚动与选择，多来源列表不全量渲染。
- **风险**　过早重写 App 破坏状态
- **回退**　按面板迁移；保留旧布局开关到可用性回归通过
- **完成定义**　无鼠标可完成 PDF→引文→笔记；返回保留原滚动与选择，多来源列表不全量渲染。 通过对应 E20，附固定构建/夹具/环境/命令与结果，原有相关入口回归通过，更新必要的契约与迁移说明。

## T21　数据可携带、授权同步与协作边界

- **关联能力**　G03 · G04 · G05 · G06 · G07 · G08 · G14 · G67
- **问题**　I21
- **测试**　E21
- **优先级**　P3
- **预计人日**　6–15 先做方案
- **前置**　T03 · T09
- **目标/现状**　本地备份已存在；邀请、实时协作、公共库和移动采集缺整链
- **现有文件与入口**　crates/notebook-core/src/transfer.rs:6 (export) · crates/notebook-core/src/workspace_backup.rs:103 (export) · crates/notebook-core/src/store.rs:6 (initialize) · apps/desktop/src/App.tsx:412 (importNotebook)
- **建议新增**　crates/notebook-core/src/portable_manifest.rs
- **具体改动**　第一增量仅做可复制的带作品清单；云分享/Drive/移动列独立后续里程碑，先确定密钥、撤权、版本冲突及离线副本语义。
- **接口与数据**　portable_manifest, origin_rights, explicit publish_snapshot
- **测试**　携带作品的本地往返；另做撤权、离线冲突、公共本过滤与同一资源跨本去重验收。
- **验收**　首增量恢复后所有授权原件/作品可读；云与移动各有单独上线门槛。
- **风险**　已离线分发的副本无法远程回收
- **回退**　禁用远程共享，保留用户本地导出；服务端访问可撤销
- **完成定义**　首增量恢复后所有授权原件/作品可读；云与移动各有单独上线门槛。 通过对应 E21，附固定构建/夹具/环境/命令与结果，原有相关入口回归通过，更新必要的契约与迁移说明。

## T22　受限分析、外部技能和交互站点

- **关联能力**　G38 · G39 · G60 · G65
- **问题**　I22
- **测试**　E22
- **优先级**　P3
- **预计人日**　6–14 试验
- **前置**　T02 · T09 · T10 · T12
- **目标/现状**　现 MCP 是只读服务，缺受控执行与输出隔离
- **现有文件与入口**　crates/notebook-core/src/mcp.rs:63 (dispatch) · crates/notebook-core/src/api.rs:17 (router) · apps/desktop/electron/main.cjs:88 (registerBridge)
- **建议新增**　crates/notebook-core/src/tool_policy.rs · apps/desktop/src/ArtifactPreview.tsx
- **具体改动**　先实现限定聚合/只读查询工具，再单独评估隔离执行。站点预览使用无 preload、无原件句柄、无业务凭据的隔离上下文。
- **接口与数据**　ToolManifest, ScopeGrant, OutputAsset, audit_receipt
- **测试**　撤权、超时、配额、非授权网络/文件均不可用；统计结果与手算一致；关闭预览清资源。
- **验收**　工具输入/输出可追踪，文档中的自然语言不能触发权限扩大。
- **风险**　操作系统隔离实现成本
- **回退**　关闭运行时工具与外链发布；可保留静态结果
- **完成定义**　工具输入/输出可追踪，文档中的自然语言不能触发权限扩大。 通过对应 E22，附固定构建/夹具/环境/命令与结果，原有相关入口回归通过，更新必要的契约与迁移说明。

## T23　三端安装、备份和升级放行

- **关联能力**　G06 · G61 · G64 · G65
- **问题**　I23
- **测试**　E23
- **优先级**　P1
- **预计人日**　5–10
- **前置**　T01 · T03 · T19 · T24
- **目标/现状**　Windows 有打包与 smoke 配置；跨 OS 签名更新、系统凭据与大工作区恢复缺本轮证明
- **现有文件与入口**　.github/workflows/desktop-build.yml · scripts/builder-config.cjs · crates/notebook-core/src/workspace_backup.rs:179 (unpack) · apps/desktop/electron/workspace-backup.cjs
- **建议新增**　tests/release/upgrade-smoke.mjs
- **具体改动**　按 OS/arch 生成签名候选，在干净用户账户执行安装、升级、回滚、恢复与真实对话；分别验 OS 凭据与无网首启。
- **接口与数据**　release_receipt(platform,signature,artifact_hash,schema,smoke)
- **测试**　破损包、磁盘不足、升级中止、空密钥库及大备份恢复，在支持的真机验收。
- **验收**　每一项宣称支持的平台有独立验收；未覆盖的 CPU/系统显式列出。
- **风险**　签名身份和真机成本
- **回退**　更新环分级；保留已签旧包和迁移前备份
- **完成定义**　每一项宣称支持的平台有独立验收；未覆盖的 CPU/系统显式列出。 通过对应 E23，附固定构建/夹具/环境/命令与结果，原有相关入口回归通过，更新必要的契约与迁移说明。

## T24　发行许可证与锁文件供应链清单

- **关联能力**　G06 · G52 · G54 · G65
- **问题**　I24
- **测试**　E24
- **优先级**　P1
- **预计人日**　2–5
- **前置**　T01
- **目标/现状**　仓库 notices 与最终安装包所带完整许可/源码获取说明需核验
- **现有文件与入口**　THIRD_PARTY_NOTICES.md · licenses/ · scripts/builder-config.cjs · Cargo.lock · package-lock.json
- **建议新增**　scripts/package-notices.mjs
- **具体改动**　分别以实际链接的 Rust crate 与 Electron 分发文件生成 SBOM；把许可/源代码获取信息随包分发并验证，再评估新增媒体 codec/权重。
- **接口与数据**　component/version/license/source_url/artifact_path
- **测试**　解包安装产物，对所有随包构件与许可条目对账；缺项阻止声明已通过。
- **验收**　可从发行包查到 notices、修改信息与所需源码方式；无未知结果被自动视为许可通过。
- **风险**　双许可或权重单独条款
- **回退**　移除未完成复核的可选组件，重产安装包
- **完成定义**　可从发行包查到 notices、修改信息与所需源码方式；无未知结果被自动视为许可通过。 通过对应 E24，附固定构建/夹具/环境/命令与结果，原有相关入口回归通过，更新必要的契约与迁移说明。

## T21 首增量与后续独立里程碑

只有便携包/复制列入首增量估算；其余项分别需要服务端或移动平台，须按各自实施范围估算及验收。

|关联功能|交付|实施|验收|回退|
|---|---|---|---|---|
|G03/G06|本地便携包与复制|导出 manifest 分隔身份、版本、blob 和敏感设置。导入先校验再分配新 notebook id。|往返打开同一引用，独立编辑副本，缺件显式提示。|沿用旧 JSON/.onworkspace。|
|G04|私有分享与角色|独立同步服务引入 Owner/Editor/Reader、服务侧对象授权与邀请有效期；客户端明确显式发布快照。|同一对象按角色读写，撤权后新请求被拒；已下载副本边界可见。|关闭邀请入口，撤销共享链接，本机读写照常。|
|G05|只读公共快照|从经用户批准的版本构建剥离本地路径、私密注释、连接配置的公开清单，发布前预览。|共享者只能看到批准内容；撤销后公开请求停止。|删除远端发布映射，保留本地源版本。|
|G07|跨设备同步与冲突|设计 revision/CAS、离线变更游标、冲突副本；保存会话与本地索引分别同步/重建。|两端离线修改同一记录后重连，保留两版；失败可续传。|停止同步 worker，导出本地冲突快照。|
|G08|共享使用统计|共享服务按授权统计访问，显式说明口径、采样、数据保留；指标由分享者可控。|手工构造三次访问，去重/时区计算可解释，退出统计后无新记录。|停采集并按保留策略清除事件。|
|G14|Drive 导入、修订与撤权|单独的 OAuth 最小作用域连接器存 provider id/file id/revision；失权改变后续问答与作品输入资格。|更新、删除、失权、再次授权全部用受控账号验证；快照处置依产品授权语义。|停连接器和新请求，保留明确标记的原本地资料。|
|G67|移动采集收件箱|平台分享扩展向经授权的收件箱排队；桌面导入前展示来源和目标，幂等 receipt。|同一分享重放一次、离线重连、取消授权及大文件失败可追踪。|停止桥接，桌面手工文件导入照常。|
