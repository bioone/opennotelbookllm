# 个人桌面版代码与交付复审 · 2026-12-15 下午

**下一票执行 R3-T16。先堵住不可靠的导出，再确保用户编辑不会被下一轮生成覆盖。** 当前桌面版已经能顺利完成不少独立操作，仍有几条跨版本路径会给出错误结果。一个不在源表中的数字，可以通过“导出第 1 修订”写入 PPTX。用户手改一页、删除另一页后，再改计划并生成，手改内容丢失，被删的页面重新出现。

[唯一入口](../AGENT_START_HERE.md) · [当前状态](STATE.json) · [R3 验收卡](review/development_backlog.json) · [直接发给 Pi](PI_AGENT_PROMPT.md) · [复现命令](#run) · [原始观测](verification/desktop-audit-20261215/observations.json)

本次只评审，未修产品、改正式测试或推进台账。按 `release_scope` 排除 T27、T28、T32。35 张历史卡中 32 张属于个人桌面范围，16 张 verified，16 张 in_progress。卡片工作量差异大，不用卡数估算产品完成百分比。

<a id="priority"></a>

## 1. 现在先做什么

| 顺序 | 交付结果 | 先看哪份证据 |
|---|---|---|
| P0 · T16 | 当前导出与指定修订导出都拒绝未经核实的数值。合法旧版在新版本出现后仍能独立打开 | [PPTX 独立解包测试](verification/desktop-audit-20261215/slide-roundtrip.mjs) |
| P0 · T16/T07/T08 | 改计划任一页后，其他手改页、删除、顺序、稳定页 ID 和旁白绑定仍有效 | 同一脚本的六页改版场景，未动的两页没有一页保住原 ID 与内容哈希组合 |
| P0 · T15 | 不等式、负号、复合单位不能再被当成普通数值。多指标时让用户确认具体观测 | [测量与副本测试](verification/desktop-audit-20261215/measurement-copy.mjs) |
| P1 · T16/T11 | 真实资料按目标和用途选材，缺证据明确提示，杜绝未完成模板被审核为成品 | [Electron 计划测试](verification/desktop-audit-20261215/desktop-plan.mjs) |
| P1 · T12/T31 | 先解释 10 万片段的导入和分词成本，再验证首查、完全就绪、热查和高频词 | [本轮 10 万新样本](verification/desktop-audit-20261215/new-100k.json)及[三轮回放](verification/desktop-audit-20261215/guard-three.json) |
| P2 · T20/T23 | 默认副本从第一张卡开始，迁移副本保留学习位置。界面与实际载荷一致 | [分享与迁移两次空库导入结果](verification/desktop-audit-20261215/observations.json) |

P0/P1/P2 是本次建议的修复顺序。原票依赖、正式验收、历史证据和范围过滤继续生效。首批可以分成幻灯片写回与导出、测量规则、卡片复制三条独占模块工作线。性能基准另开无竞争时段。T16 的核心、桌面编辑、导出和旁白必须由同一集成者验证。

## 2. 已完成的部分和值得保留的测试

[上轮复审](PI_REVIEW_20261215.md)提出的 11 条未满足检查，本轮已全部通过。两轮旧检查合计 **34/34**。实际复测了之前的错因笔记、孤立设置、解绑后重做、复习证据时间线、无来源时的计数和刷新丢草稿等场景。上轮已解决的缺陷不重新开单。

- [旧诊断和桌面日志](verification/desktop-audit-20261215/preexisting-checks.txt)包含 4 份核心脚本和 1 份桌面脚本。另从原有入口执行了比较、计划、作品复用、便携复制、学习日志、学习目标及复习队列共 7 个 Electron 脚本，全部成功。
- [本轮回归原始记录](verification/desktop-audit-20261215/regression.txt)包含 27 个文件、218 项定向测试，全部通过。TypeScript 检查通过，guards 20/20、desktop 28/28、baseline 11/11。计数分组报告，避免重复累计。
- 独立新增 **20 条建议验收断言，10 条对照通过、10 条未满足**。其中多条指向相同原因，不能当作十次测试套件故障。三份脚本均在临时库运行，生产 API 与桌面桥接照常使用，输入为受控样本。新的桌面用途测试用回环模拟服务，不评价真实模型。

| 新检查 | 通过 | 未满足 | 验证重点 |
|---|---:|---:|---|
| `slide-roundtrip.mjs` | 4 | 4 | 对照合法导出、重复生成、缺格拦截、历史可读。复现指定修订导出、删页、手改、身份问题 |
| `measurement-copy.mjs` | 4 | 4 | 对照正确换算、保留负值、Unicode 不等式、迁移与分享。复现三类测量边界和学习位置 |
| `desktop-plan.mjs` | 2 | 2 | 确认审核前禁止生成、原文确实进入页面。比较不同用途以及只有一句资料的情况 |

<a id="findings"></a>

## 3. 可复现的代码问题

### 3.1 缺失单元格在指定修订导出时仍能写入成品

**输入与观察。** 使用生产导入接口提交受控解析结果，表 `Data` 中只有 B1 的 `42 ms`。创建六页计划，第一项引用不存在的 `Data!Z9`，计划填写 `98765 ms`。审核并生成后首张标为 `needs_review`。在同一 deck 上请求普通导出返回 409，请求 `pptx?revision=1` 返回 200。用 Python 标准库校验 ZIP 并解析实际幻灯片 XML，第一页确有 `NUMBER-1 98765 ms Data!Z9 Station mean`。对照组引用真实的 B1，六页可导出且读回 42 ms。这里测的是导出链，未用此样本验证 XLSX 文件解析器。

**调用链。** [物化页面](../crates/notebook-core/src/slides.rs#L1191)在源单元格无值时使用计划中填写的值。[普通导出](../crates/notebook-core/src/slides.rs#L1150)会核查每页状态。[固定修订分支](../crates/notebook-core/src/slides.rs#L1002)从历史记录重建对象，执行[计划数值校验](../crates/notebook-core/src/slides/plan_check.rs#L215)，没有验证快照中单元格确实存在、取值相符且已经通过复核。[客户端](../apps/desktop/src/SlideEditor.tsx#L420)提供按修订下载按钮。[原测试](../tests/slide-plans.test.mjs#L99)覆盖了缺格时普通导出被拒。

**验收。** 保存每张历史页生成时的来源、版本、工作表、坐标、原值、单位、缺失标志和审阅结论。两种导出共用同一条“证据可用”规则，历史版本使用自己的快照。缺格、值冲突、未复核、不确定的旧记录均不得以已核验事实导出。修复 B1/Z9 后，新版可通过，旧的无依据版本不能因为新资料补齐就自动获得资格。合法旧版应能在新版发布后按原文独立导出。验证需检查 HTTP 状态和实际 XML 内容。

### 3.2 计划与生成页存在两个写入路径，重新生成会撤销用户操作

**复现顺序**

1. 生成六页 r1，重复生成同一修订，页 ID 稳定。单独保存 r1 的 PPTX 文本作对照。
2. 从生成页把第 3 页标题改成 `MY-EDIT-3`，要点改成 `MY-LOCAL-BULLET`，再删去第 5 页。重新 GET，成品为五页，普通导出也为五页且保留编辑。历史 r1 的文字未变。
3. 同一 GET 返回的 `plan.pages` 仍然有六页，第三页标题仍是旧值。按桌面实际提交格式，只编辑计划第 2 页，保存 r2、审核、生成。
4. 生成结果回到六页，第 5 页重新出现，手改第 3 页的标题和要点都消失。抽查无关的第 4、6 页，保留原 ID 和哈希的为 0/2。

**根因。** [编辑成品页](../crates/notebook-core/src/slides.rs#L919)与[删除](../crates/notebook-core/src/slides.rs#L957)修改渲染层和 `outline.pages`。[桌面保存计划](../apps/desktop/src/SlideEditor.tsx#L229)从 `plan.pages` 回传完整数组。[跨修订生成](../crates/notebook-core/src/slides.rs#L1359)清空后重新建页。重排已有[双侧映射](../crates/notebook-core/src/slides.rs#L1433)，编辑、删除与跨修订写回还缺统一逻辑。

**验收。** 让生成计划和本地修改按同一稳定页 ID 合并。明确删除、覆盖和还原是三个不同操作。无关页重用原 ID、对象哈希与旁白绑定。发生真实编辑冲突时先展示差异，不静默覆盖。分别测试 6→5 页、5→4 页边界、先重排再删除、用户手动恢复、旧窗口保存、重开和历史导出。若产品选择允许计划与成品独立分支，必须在生成前显示会恢复的页与会丢失的手改，并允许保留当前版本。此次未直接合成视频，页 ID 变化对旁白的实际影响仍需测。

### 3.3 目标和用途未参与桌面内容选材

**已用 Electron 实测。** 同一材料给出标题、五句背景、校准原因和复测方法。一个计划选 FAQ，目标点名 `C711` 校准原因。另一个选报告，目标点名 `M522` 复测方法。两个计划的五个页面正文逐页相同，都取了前面的背景句，两项目标标记都没有出现。第三个本只有一句 `42 ms`，系统用 4 页“这页还没有来源证据”补齐 5 页，用户点击审核后可以生成，导出按钮启用。此例验证到按钮可用，未据此断言下载文件的视觉效果。

[起草函数](../apps/desktop/src/SlideEditor.tsx#L124)只接收资料 ID，从首个非空单元格和前几条短行构建五页。超过 500 字的行会被略去，资料不足时用创作说明补页。[创建请求](../apps/desktop/src/SlideEditor.tsx#L161)才附上 goal 和 purpose。这里的结论只适用于幻灯片编辑器的计划流程，不能外推到全部报告与 FAQ 入口。

建议把起草从 React 拆出，复用 [已有选材规划](../crates/notebook-core/src/context_plan/studio.rs) 与来源覆盖。FAQ 应出现问题、答案、依据，报告给出结论、支持、反例与局限，指南包含目标、章节和检验，幻灯片保留逐页重点与旁白来源。证据不足时列出缺少什么、允许保存草稿，未编辑模板不能通过最终审核。创作性说明必须由用户明确确认。用打乱来源顺序、目的变化、长段落、短资料、无依据以及同题反例验证。比较实际覆盖与结构，不只比较标题。

### 3.4 T15 对原文做了更多保护，仍有三种数值误认

| 输入与对照 | 当前结果 | 建议规则 |
|---|---|---|
| `0.042 s` 与 `42 ms` | 合法换算可比，保留通过 | 与整值、普通负号和合理小数形成正对照 |
| `≤42 ms` 和 `<=42 ms` | 前者 HTTP 400，后者被当成精确的 42 ms | ASCII 和 Unicode 等价比较符采用同一判定。未知界限值要求核对 |
| `-42 ms` | 完整输入与正 42 冲突，定位 `[1,6)` 后返回正 42 且可比 | 数字符号纳入原始跨度。局部区间不得改变符号和量纲 |
| `变化速率 42 ms/s` | 只读出 `42 ms`，与延时 42 ms 可比 | 先识别完整复合单位，不能只消费已注册前缀。未支持时拒绝自动核验 |
| `常温延时 96 ms，冷却时间 42 ms`，指定延时 42 | 找到第二个数并判为可比 | 对多个同单位候选展示原文上下文，由用户确认测量对象。此项为独立观察，未计入 20 条断言 |

[测量结构](../crates/notebook-core/src/research_reports/measurements.rs#L213)检查相邻字符，[数字上下文](../crates/notebook-core/src/research_reports/measurements.rs#L297)没有覆盖前置负号及复合单位分隔符。[候选匹配](../crates/notebook-core/src/research_reports/comparison.rs#L479)优先选择恰好符合所填数值的片段。[桌面比较](../apps/desktop/src/ComparisonStudio.tsx#L83)能逐条填写条件，仍使用同一个单位，首次请求未带用户选定的原文跨度。

建议让文本、表格、计划中的数值采用同一套完整观测规则，保留原始字符区间、数值、符号、单位和语义类型。加入英文标点、中文全角、科学计数、`>=`、负号、减法、比率和多指标混排的成对测试。之后补齐比较结果保存修订、短语或单元格精确回跳、旧版与当前版导出，复用现有数据表与成果版本管理。当前[比较接口](../crates/notebook-core/src/research_reports/comparison.rs#L813)仍以请求计算结果为主。

### 3.5 T20/T23 默认副本仍带练习位置

将三张卡的学习位置设到第 3 张，第一张标为自评记住。分别创建 share 和 migration 副本，在另一个空工作区独立导入。迁移副本正确保留第 3 张和 `known`。默认副本的 `personal.included=false`，第一张回到 `new`，但 JSON 和恢复结果均保留 `position=3`。没有看到上轮的错因备注再次随默认副本带出。

[桌面选择](../apps/desktop/src/PortableCopyDialog.tsx#L121)承诺默认不携带学习进度。[清理函数](../crates/notebook-core/src/portable_copy.rs#L202)重置卡评分和概览进度，[卡组导入](../crates/notebook-core/src/learning/backup.rs#L262)仍写入原位置。建议仅重置默认副本的卡组当前位置为 1，保留卡片自己的顺序。迁移模式继续保留原位置。复验源本不变、预览与实际包一致、默认导入从头开始、迁移能续读。这个问题属于本机数据交换，不依赖任何云端能力。

<a id="perf"></a>

## 4. 检索性能与数据可信度

[Pi 三轮样本](verification/pi-round-20261215/perf/lexical-three-100000.json)与[本次独立单轮](verification/desktop-audit-20261215/new-100k.json)使用同一 Debug 核心，输入哈希前缀均为 `844203d2`。新样本通过 100 题、精确标记、范围和评分对照，实际速度仍未满足门槛。

| 指标 | Pi 三轮中位数 | 本次单轮 |
|---|---:|---:|
| 10 万片段导入 | 51.025 秒 | 50.602 秒 |
| 导入后首个正确结果 | 3.614 秒 | 3.489 秒 |
| 导入后观察到索引就绪 | 36.209 秒 | 36.432 秒 |
| 全库精确词 P50 | 137.6 ms | 146.2 ms |
| 全库高频词 P50 | 4.274 秒 | 4.238 秒 |
| 固定双语题 Top 1 / Top 5 | 98/100、100/100 | 98/100、100/100 |

本轮从开始导入到首个正确结果约 **54.09 秒**，到索引就绪约 **87.03 秒**。就绪与首查均从导入完成算起，两者不能再相加。样本按 HTTP 导入已抽取文本，不含真实 PDF 提取、OCR 和远端嵌入。三个高频词只适合初筛。没有对相同硬件上的旧版和新版执行交错跑，不能由这个结果确定是哪次提交引起差异。

- [重放 Pi 的三轮样本](verification/desktop-audit-20261215/guard-three.json)得到 114 通过、13 警告、11 失败，退出 1。[重放本次单轮](verification/desktop-audit-20261215/guard-one.json)得到 75 通过、15 警告、8 失败，退出 1。两种历史基准会重复检查相同指标。旧 14 步全量命令没有单独包含该规模性能门槛。
- 本次冷查读 10 万段，流式分词与查询词频统计合计约 2.883 秒。参考 [BM25 计时](../crates/notebook-core/src/retrieval.rs#L238)、[评分](../crates/notebook-core/src/retrieval.rs#L318)和[广泛命中选择](../crates/notebook-core/src/library_search/lexical.rs#L183)。前台维护已为零，优先评估索引可用时复用长度和词频，避免热查询重复读取全部正文。冷建阶段单独验证增量与全量评分一致。
- **先测导入阶段**。导入比首查等待更长。按单份和累计来源数记录文本解析、切片、SQLite 写入、索引入队、提交和界面刷新各自的耗时与行数，核实有无重复遍历。分别用 10、50、100 份来源固定每份长度，再固定总长度调整来源数。用相同输入交替跑原版与候选版，记录供电、负载、构建模式、工作区大小和慢轮。不要把后台工作移到导入后只报告一个数字。
- [本地性能摘要脚本](verification/pi-round-20261215/perf/summarize.py#L9)只有一组 10 万规模参考值，多档输出中的小规模倍数也用了这组数值。1 万与 5 万应先看各自原始结果并按规模调用正式 guard，不能用跨规模倍数证明提速。修复展示脚本时保留历史原件。

## 5. 文档、验收和架构建议

| 发现 | 建议 |
|---|---|
| 当前 [STATE](STATE.json) 已将下一票设为 T16。之前的 Pi 指令仍让人优先重修旧 11 项 | 本次已更新启动提示词和手册入口。保留旧结果，不修改 STATE、正式队列和验收状态 |
| [接口约定](../docs/contract.md#L228)未完整列出复制的 mode、preview 与个人进度规则，计划审核请求也需明确 `base_revision` | 加正常与失败的请求体和返回码，记录默认副本、迁移、生成快照、当前成品、固定修订之间的区别 |
| [功能说明](../docs/feature-parity.md#L61)仍着重两页演示。[扩展状态](../docs/extensions-status.md#L22)还将排除的三项列为 Not Run | 标明前者是历史切片，补充计划入口及未验收的边界。后者按 `release_scope` 标明范围外，不当成版本阻塞 |
| 已有不少新文件尚未纳入 Git。审查时仅 apps、crates、tests 下就有 44 个未跟踪文件 | 发布准备应核对源码、测试、锁文件和必要资源清单。不要在有其他人改动的工作树上清仓、提交或撤销。建议后续从独立干净交付快照验证构建 |
| 入口与领域模块同时膨胀 | `App.tsx` 2,054 行、`slides.rs` 1,856 行、`api.rs` 1,438 行、`comparison.rs` 1,095 行。优先把页身份、计划合并、快照核验、PPTX 输出分开。桌面组件处理操作与状态，核心处理证据和版本规则，不需要为拆分先重写整个编辑器 |

**继续借鉴本地项目。** [DeepTutor 的单块重生成](../../DeepTutor-main/DeepTutor-main/deeptutor/book/engine.py#L1758)和[并发编辑测试](../../DeepTutor-main/DeepTutor-main/tests/notes/test_block_pages.py#L72)可转成“无关页保留、同页冲突”的验收样本。[Open Notebook 的渲染后预算计算](../../open-notebook/open_notebook/utils/context_builder.py#L77)可用于计划选材，记录每个目标最终真正拿到的片段和漏选原因。两个项目仅作本地代码参考，未运行或对其质量排名。

**其余范围按结果收口。** T14/T15 继续独立人工标注与比较盲评。T17–20 保持播客、提示和复习回归。T22/T23 分别验安装升级恢复和真实模型质量。T30/T31 分开记录界面和性能结果。T24–26、T34、T35 保持原有前置条件。任何还未执行的真机、费用、独立人工判断都不记作已验收。

<a id="run"></a>

## 6. Pi 复现与完成条件

当前工作树基于 `64af6e2`，包含大量未提交代码。使用已构建、通过新鲜度检查的 `b26872413c3e…` 和当前桌面构建。源文件与产物见[本轮快照](verification/desktop-audit-20261215/snapshot.json)。核对了[此前 14 条命令](verification/pi-round-20261215/gates-full/20261215-044445/commands.jsonl)的退出码与日志摘要，14 份均匹配。其 Rust 505 通过、2 忽略，集成 571 通过，UI 48 个脚本、137 行 PASS，release 18 通过、3 跳过。这些属于此前回执。本次没有重建或重跑完整 Rust、全部 UI、安装物、真实模型、Office 视觉渲染或跨平台验收。

在产品目录 PowerShell 7 执行。先跑手册第 1 节交接检查，改动源码后重建 core 和前端。请使用项目的 Node、Python 和 Electron 环境。新脚本只在临时工作区写合成内容，历史输出单独保留。

```powershell
Set-Location -LiteralPath 'E:\electron\notebook\open-notebook-rust'
$env:PYTHONIOENCODING = 'utf-8'
Remove-Item Env:ON_CORE_BIN,Env:ELECTRON_RUN_AS_NODE,Env:ON_TEST_V50_BIN,Env:ON_TEST_V51_BIN -ErrorAction SilentlyContinue
cargo build --locked -p open-notebook-core
if ($LASTEXITCODE -ne 0) { throw 'core 构建失败' }
npm run build:web
if ($LASTEXITCODE -ne 0) { throw '桌面前端构建失败' }
$root = 'agent-handoff/verification'
$cases = @(
  'review-64af6e2-20261214/observe.mjs',
  'review-64af6e2-20261214/learning-invariants.mjs',
  'review-20261215-followup/continuity.mjs',
  'review-20261215-followup/learning-flow.mjs',
  'review-20261215-followup/desktop-flow.mjs',
  'desktop-audit-20261215/slide-roundtrip.mjs',
  'desktop-audit-20261215/measurement-copy.mjs',
  'desktop-audit-20261215/desktop-plan.mjs'
)
$codes = [ordered]@{}
foreach ($case in $cases) {
  node (Join-Path $root $case) --check
  $codes[$case] = $LASTEXITCODE
}
$codes
if ($codes.Values -ne 0) { throw '核对断言名称和异常，保留本轮输出' }
```

当前预期前五份退出 0，后三份 `--check` 各退出 1。以 [observations.json](verification/desktop-audit-20261215/observations.json) 的布尔字段逐项比对。程序启动错误、数据准备失败不算复现。新脚本不加 `--check` 只记录观测。改动若提前拦截无效计划，应转为明确断言“已阻止缺失证据且有效计划仍成功”，不能把任意错误都当成功。请把验证迁入正式测试并注册，按模块分别保留修复前后回执。

性能基准单独运行。优先回放原数据确认 guard，再用独占时段跑候选版本的三轮。

```powershell
$bench = Join-Path 'test-output/pi' ('desktop-' + (Get-Date -Format 'yyyyMMdd-HHmmss'))
node tests/eval/perf-guard.mjs --replay agent-handoff/verification/pi-round-20261215/perf/lexical-three-100000.json
$oldExit = $LASTEXITCODE
Write-Output "旧样本性能回放退出码 $oldExit"
node tests/eval/lexical-bench.mjs --size 100000 --cold-runs 3 --require-background --out "$bench/100k.json"
if ($LASTEXITCODE -ne 0) { throw '基准执行异常' }
node tests/eval/perf-guard.mjs --replay "$bench/100k.json" --out "$bench/guard.json"
if ($LASTEXITCODE -ne 0) { throw '性能或质量门槛未满足' }
```

交付时附逐项断言、样本、实际入口、导出解包、失败和未运行项。更新现有工作记录与回执，核对断点。避免额外任务队列或重新汇总为完成度百分比。
