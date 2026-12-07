# 11 · Studio、学习作品与多媒体生成

**第一版应交付三种能回到原文的成果：一份可编辑的综述、一张可复核数值的跨论文比较表、一段能回听且能定位证据的播客。** 它们分别验证段落、单元格和时间轴能否共享同一套来源记录。待这三条链跑通，再把图、表、音轨复用到幻灯片和视频。G41–G60 的 Google 可见行为及订阅限制见第 02 章，本章给出本地可实现的产品设计。

## 代码已经打通的两条链

| 路径和证据 | 已有价值 | 真实边界 |
|---|---|---|
| `apps/desktop/src/App.tsx:385` 调用 `POST /api/transformations/{id}/run` → `crates/notebook-core/src/api.rs:957 run_transformation` → `scoped_chunks / retrieval::context / providers::chat` → `store::create_note`。 `transformations.rs:109 migrate` 有“学习指南”“跨资料比较”等模板。 | 模板可管理、有模型覆盖配置、读选中资料、保存前复核 chunk 仍在范围内。无需重写普通笔记和模板编辑器。 | 上下文超过默认 50,000 字符时 `retrieval.rs:284 context_with_budget` 返回错误。结果是 Markdown 笔记，引用附录只有序号、标题及可选页码。`parse_citation_labels` 允许空数组。没有该次作品可用的结构化 claim、版本或渲染文件。 |
| `apps/desktop/src/PodcastStudio.tsx:128 submit` 附近请求节目 → `podcast.rs:197 create_episode` 取标题、手写简报、1–3 个角色并生成提纲 → `speak_episode / admit / generate_speech` 产生台词、逐句调用 TTS → 保存 MP3 → `main.cjs:199 notebook:podcast-audio` → React 原生音频控件。 | 有节目记录、资产容器、后台任务、取消、重试去重，以及生成后在本地播放的代码链。旧的纯简报播客应继续可用。 | `create_episode` 从笔记本取名字，输入材料由用户手填。脚本阶段仅读标题、提纲、角色。正文、来源勾选状态、引用片段都没有进入。该功能不能支撑“从指定论文直接生成播客”的验收。 |
| `podcast.rs:470–491,522 parse_script`，`providers.rs:464 check_speech_provider`、`synthesize_speech` | 当前包限制最多 6 句、每句最多 180 字；累积不超过 24 MiB，单句响应上限 8 MiB。约束可防止失控任务。 | 不合法脚本会回退为首位角色朗读提纲前 180 字，仍可写成 voiced。语音请求固定 `tts-1`、预设音色和 MP3，按字节追加各句，没有统一采样率、片段时间轴、响度归一或格式解码验证。 |
| `tests/podcast.test.mjs:7` 与 `tests/fixtures.mjs:42` | 已设计任务回执、取消、重试及删除不同节目时隔离的场景。 | 默认测试返回一串带 ID3 前缀的占位字节。独立将与测试相同的两段合并后交给 ffprobe，74 字节被判无有效连续 MPEG 帧，退出码 1。此检查只证明 fixture 不能验证解码和声音，真实服务输出质量仍未测。 [本次解码记录](evidence/podcast_fixture_decode.json) |

`apps/desktop/src/types.ts:10–15` 的 SourceCitation、NoteCitation、InsightCitation 与 `retrieval.rs:343 source_citation` 已保留可用的片段、哈希和来源身份；笔记本聊天的 `evidence.rs::ScopeStamp` 也记录允许范围。新方案可以沿用这些历史快照和权限语义，为可编辑成果增加细粒度依赖。迁移前应明确页面注释和哈希来自哪一次提取，对没有精确坐标的旧数据标记可用定位层级。

## 一份作品从草案到可交付文件

1. 用户选择来源、受众、语言、作品类型、导出格式和参数；核心创建不可变的输入快照，记录原文可见范围、允许使用的 Note/Insight、模型配置版本、模板版本和权限，返回已排队的任务 ID。保存非敏感参数和提示文本或其可查的本地版本；密钥不进入导出或缓存。
2. 为作品采样足够证据。论文综述先为每篇建主题与证据索引；表格按论文、列检索；播客先做出处支撑的段落提纲。列表展示缺少证据的主题、来源覆盖和成本估计。证据不足时要求补材或留空。
3. 生成有类型的大纲及内容，例如段落、表格单元、幻灯页、说话轮次、场景，不把整稿塞入一个任意 JSON 字符串。大纲编辑和“仅重新生成此段”都是一等操作。接受人工改写后重新解析事实、校验引用；若文字与证据不符，保留为待核实。
4. 完成结构、引用、数值、权限及渲染检查后再把本地文件发布。用户能点击某一文字、表格数据、播客字幕或幻灯片页脚回到原文，以对应版本复算和重绘。发布失败保留最后可用版本和中间结果。用户可以继续编辑和导出其他格式。
5. 元数据、工作文件和最终文件有不同生命周期。大文件放散列寻址资产目录，SQLite 存版本关联与内容清单。先写同卷临时文件、校验实际字节，再在事务中提交清单和 job 成功状态；崩溃时回收无主资产，同时保留最后成功版本。备份、导出和保留期都要覆盖这条资产闭包。

以下是**提议的跨层契约**。名称可随第 07 章领域模型统一。现有聊天的 label 只在单次请求有效；持久化和导出使用稳定的 evidence ID。

```typescript
type ArtifactKind = 'report' | 'table' | 'map' | 'cards' | 'quiz'
  | 'learning_overview' | 'podcast' | 'slides' | 'infographic' | 'video' | 'site'

type ArtifactRevision = {
  artifactId: string
  revisionId: string
  parentRevisionId: string | null
  schemaVersion: number
  kind: ArtifactKind
  scopeSnapshotId: string
  runId: string
  content: { orderedNodeIds: string[] }
  assets: { nodeId: string; role: string; sha256: string; mediaType: string }[]
}

type Claim = {
  id: string
  nodeId: string
  text: string
  evidenceIds: string[]
  status: 'supported' | 'disputed' | 'insufficient' | 'needs_review'
}

type TableCell = {
  rowId: string
  columnId: string
  display: string
  value?: number
  unit?: string
  status: 'observed' | 'calculated' | 'missing' | 'ambiguous'
  claimIds: string[]
  calculation?: { expression: string; inputCellIds: string[] }
}

type SpeechTurn = {
  id: string
  speakerId: string
  text: string
  claimIds: string[]
  pronunciationOverrides: Record<string, string>
}
```

接口建议采用 `POST /api/notebooks/{id}/artifacts` 创建草案，`POST /api/artifacts/{id}/revisions` 提交带 baseRevisionId 的结构化修改，`POST /api/artifact-revisions/{id}/render` 指明格式并返回任务，`GET /api/jobs/{id}` 复用现有状态读取。渲染键包括内容哈希、渲染器版本、字体包、模型版本/音色及相关输入节点哈希。用户改一张幻灯片时，只应使该页、关联视频片段和最终封装失效。改变整套字体时，则应使所有页面预览失效。相同幂等键的双击提交应返回同一任务回执。并发编辑带旧 baseRevisionId 时返回冲突并展示修改项。

迁移采用添加表/资产清单的方式：为旧 transformation note 和 episode 建可查看的适配视图，旧内容保留原 ID、音频和标题；已有内容缺失的证据及模型版本显式为空。用户编辑旧内容或发起新生成时才写新 revision。导入旧备份时能打开已有成果，避免把历史上的纯文本来源说明误标为精确段落引用。

## 按产物分配数据与渲染职责

| 作品 | 生成中间态及控制 | 编辑 / 预览 / 导出 | 质量门槛及失败表现 |
|---|---|---|---|
| 笔记、FAQ、Study Guide、简报、Custom Report | Report AST，章节/问题/答案/段落带 claimIds；按模板设受众、篇幅、语言、引用风格。长综述逐篇提取，再合并对应论证。 | 通用编辑器展示证据栏；可重做一节、导出 MD/HTML/DOCX/PDF。以同一节点树生成目录与引文，避免导出后标号变化。 | 验证引文均在选定版本、论断带条件、互相矛盾的结果并列；缺证据段允许“未报告”。 |
| Data Table | 明确行键、列定义、原值/单位、标准化值、比较条件、每格证据和缺失原因。规则计算用明确公式。 | 虚拟化表格，按列排序筛选，仅重提取某行/列；导出 CSV、XLSX，第二表列 Evidence 和单元格 ID。 | 不能因数值相同就合并研究；盲测单位、范围、不等号、缺失值；派生值保留公式与输入引用。 |
| Mind Map | 带稳定 ID 的主题树及可选 cross-links；证据和解释落在节点/边，两种关系分别标注。 | 复用 React 树布局、折叠、搜索、节点追问；节点可改名或重新归类；导出 JSON、SVG、PNG。 | 每条“导致/支持”边需要证据；检查无孤儿、无非法循环、可读字号、长中文标签不碰撞。 |
| Flashcards / Quiz | 卡片保存题干、答案、概念、图像、证据；测验保存题型、选项、答案规则、解析和出处。掌握状态、每次作答和内容版本独立。 | 翻面、错卡复习、提示、提交、解释，切换回原文；支持单题编辑，CSV/JSON 输出。 | 删除无充分材料判断的题；题干不泄露答案且干扰项合理；更改正确选项后旧成绩绑定旧题版本。 |
| Interactive Learning Overview | Lesson AST 表示学习目标、前置概念和嵌入的卡组/报告/幻灯片 revision。 | 展开小节、插入或替换推荐练习、续学；保存进度及可离线运行的受限资料包。 | 明确引导学生如何完成目标，引用的子作品存在；子作品更新提示显式升级，旧课程仍可打开。 |
| Slides | Deck → Slide → 文本、表格、图、说明、脚注和讲者备注。指定受众、长短、字体、主题和页数；可先看大纲。 | 单页改、重排、局部重绘；预览与 PDF 使用同一版面，PPTX 中保留可编辑文本、表格、图表及图片替代文字。 | 校验字形与安装字体、文本溢出、注释遮盖、图例和数轴；用 PowerPoint/LibreOffice 样例验证，关注中文换行与字体替换。 |
| Infographic | 带数据和事实依据的一页图模型；渲染选布局、方向、细节层级和主色。 | 标签/图块可选、局部修正，一键 SVG、PNG、PDF；有完整图例和文本备选。 | 科学数字或位置用确定性图形绘制，外观插画须标为示意；逐项检查数值、单位与对比尺度。 |
| 交互站点 | 从批准的图表、控件、数据字段和交互规格开始，默认可用无任意脚本的组件白名单完成常见仪表板。 | 受限预览进程，输入状态和作品版本各自存储；导出静态资源及来源清单；可重建、可撤销。 | 不授予桌面 IPC、用户目录和默认网络；站点中各数据视图遵守作品范围。生成站点可打开与互动测试均须通过。 |

### 播客的最小垂直链

保留旧的手写简报入口，另在 Studio 增加“用所选资料生成”。将 SourceScope 和 Briefing 分开传入；选中论文锁存证据并与提纲相连，简报只能指示重点或提供人工补充。节目 Profile 规定目标受众、时间、节目形式、角色和语气；每个 speech turn 存证据、说话人和术语发音（如缩写逐字、单位和人名）。先展示大纲，再允许修改逐句稿。短摘要可以省一次人工确认，长节目在预览稿与 TTS 之间提供明确的继续操作。

TTS 能力独立于写稿模型，保存 provider/model/voice/language、采样率与分段配置。本地引擎可作为可选离线服务；没有对应模型时允许导出脚本。合成以句或同角色自然段为任务，缓存无修改的音段。逐段实际解码为统一 PCM，计算字节数与采样率一致性、时长、静音、响度和峰值，最后一次编码成 MP3/其他所选格式，生成基于真实时长的 WebVTT 或时间戳清单。外部媒体程序固定版本并以受控参数调用。语音请求失败时保留已经成功的段。台词 JSON 不合格时可一次受限修复，否则显示校验错误，用户可编辑稿件或明确选择朗读摘要。

使用真实、拥有使用权的两段音频构建可重复的合成测试；虚拟 provider 返回有效音频覆盖解码、拼接、时长、播放定位与取消，其次在明示授权的单一服务/本地声模做真实听测。评审清单包括概念覆盖、事实错置、语言混读、不同角色声线、发音词表、衔接和连续播放。交互播客另需会话录音、语音活动检测、转写、对当前主题的检索、流式回应和从原位置恢复；现有播放控件不能证明这些能力。

上游已经给出独立节目 Profile、说话人 Profile、Episode 的模型与配置，命令在合成失败时可留下提纲或文本并将任务置为失败。可借鉴其失败状态和分段思路，先复用本地 Rust 的 jobs、providers 与 Electron 播放入口。[Profile / Episode](https://github.com/lfnovo/open-notebook/blob/ef2ef536f0a22af363c03429333af699f0e643ca/open_notebook/podcasts/models.py) · [命令入口](https://github.com/lfnovo/open-notebook/blob/ef2ef536f0a22af363c03429333af699f0e643ca/commands/podcast_commands.py#L429)

### 三类视频应有独立出口

| 目标 | 最小可交付内容 | 所需依赖、代价和取舍 |
|---|---|---|
| 叙述幻灯片视频 / 快速讲解 | 将已核实的 Slide、裁剪的原图、旁白、字幕和章节生成可播放的视频文件；约一分钟的 Short 另有短时长、竖/横画布及字幕节奏测试。 | 复用 Deck 布局、TTS 与本地媒体编码。普通 CPU 可作为功能基线；先测真实笔记本的耗时、峰值内存、温升后再给性能承诺。 |
| 程序化科研动画 | 比例尺、公式推导、时间序列、参数变化由受限的动画数据规范表达；按受控函数、参数和固定帧率渲染。导出视频、动画规范及输入表。 | 从批准的模板与可审查 DSL 起步，快照每个场景关键帧；无需给模型本地 shell。复杂三维机制或外部动画引擎单独评估依赖、资产许可和构建体积。 |
| Cinematic | 分镜、人物/对象稳定性、镜头时序、提示与素材资产分开管理；纯示意镜头附标识，关键科研证据继续使用原图或可复算图形。 | 图/视频生成模型、参考图一致性与 GPU/云预算是主要成本。先用固定素材验证故事板，再在用户授权的模型服务做 A/B。未衡量模型或授权成本前不给质量/时长承诺。 |

每个场景模型至少记录 `scene_id, purpose, narration, claim_ids, source_figure_anchor?, visual_spec, overlays, aspect_ratio, duration_policy, transition`。复用原图时保存来源版本、图号、裁剪框、图注与可否随交付件复制；科研示意图须区分真实像素和生成示意。文字渲染后用边界框检查行宽、遮挡、公式切边与字幕安全区，在关键帧抽检中文字体与标签。旁白实际时长驱动场景时长，计算字幕偏移和停顿；音视频总长校对以及逐章节 seek 应作为编码后检查。输出带内嵌或外置字幕和可阅读的来源索引，能从字幕位置跳回论文相应图注。

用户改单句、场景或页时建立新 revision，检查受影响的论断、字幕、镜头衔接和缓存依赖，复用其余段落。对全局主题或模型版本的修改提升渲染版本，使缓存失效原因可解释。渲染进程绑定超时、磁盘/内存/并发额度，取消后收回临时产物并保留上一成品；对中文字体、编解码器和硬件差异，至少留一个可重复的 CPU fallback。安装包对编解码器和字体的分发许可另见第 19 章。

## 开发验收顺序

1. 先把当前“同样显示 [n]”的 Chat 与 transformation 统一到可复用证据对象。选两篇观点不同的论文，生成比较表，并能从每个有值单元格回到它真正引用的实验条件。空值以未报告标记；导出后仍可追证。
2. 让播客接受同一范围。只勾 A、不勾 B，在 B 中放一个唯一的测试术语；输入快照与脚本都应限 A。修改一段后仅重做相关 TTS，不得把重新合成整节目当作增量。保存并复听，实际解码验证输出。
3. 实现单页幻灯片、报告与信息图编辑。把“样本量 20”改成与原文矛盾的“200”，应要求用户核实或以人工批注明确区分。测试完全保留上一版本、导出含中文和自带图片的文件。
4. 用同一组报告页/图表和音段生成解释视频、字幕及来源索引，再做交互学习；隔离式程序动画与 Cinematic 独立列项。只有实际执行、文件可打开、可定位、可恢复，并且人工审查科研事实后才提升成熟度。
