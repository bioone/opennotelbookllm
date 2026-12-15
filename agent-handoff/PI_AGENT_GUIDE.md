# Open Notebook Rust｜Pi Agent 后续开发与验收手册

**接手基线为 2026-12-14 的 Windows 工作树。** 这份手册解释怎样执行和验收 R3。任务状态始终从 [STATE.json](STATE.json) 与 [development_backlog.json](review/development_backlog.json) 读取。本文不产生另一份排期或任务队列。

只需发给 Pi 一段话时，用 [启动提示词](PI_AGENT_PROMPT.md)。在项目中保留 [AGENT_START_HERE.md](../AGENT_START_HERE.md) 作为唯一活动入口。下面命令均在产品仓库根目录运行。

**最新复审**　先读[个人桌面版工作树实测与执行顺序](PI_DESKTOP_REVIEW_20261215.md)。[上午复审](PI_REVIEW_20261215.md)、[前一日复审](PI_REVIEW_64AF6E2.md)及[本地 DeepTutor 对标](PI_DEEPTUTOR_LOCAL_GAPS.md)供回归与查漏，按各次的证据日期理解。

### 快速导航

| 现在要做的事 | 阅读顺序 |
|---|---|
| 恢复暂停的 Pi 任务 | [1 读断点](#pi-1) → [复现最新差异](PI_DESKTOP_REVIEW_20261215.md#run) → [2 分工](#pi-2) → [3 复验 T14 与 T30](#pi-3) |
| 修复和防止回归 | [4 已有能力与检索基准](#pi-4) → [7 数据与权限](#pi-7) |
| 补齐未验收能力 | [5 M3 的六张卡](#pi-5) → [6 M4 与 M5 的桌面范围](#pi-6) |
| 每票提交验收结果 | [8 全量验证模板](#pi-8) → [9 回执与交接](#pi-9) |

上下文较短时，先读第 1、2、8、9 节，再读当前票对应的小节和引用的原始任务。执行中优先给出失败输入、目标、实测值和日志路径，避免反复转贴整份手册。

<a id="pi-1"></a>

## 1. 接手的第一天

**第一项交付是可重复的失败与修复记录。** 当前断点 T16。从[本轮复审](PI_DESKTOP_REVIEW_20261215.md#priority)的普通导出与固定修订导出差异开始。再验证编辑、删除和重新生成。若断点已移动，按最新有效断点继续。

| 容易走错的地方 | 本次核对结果 | Pi 应当怎样处理 |
|---|---|---|
| 工作目录 | 外层 `E:\electron\notebook` 包含多个项目。代码位于 `open-notebook-rust` | 先切换目录，再运行 Git、Cargo 和 npm。`open-notebook` 与 `DeepTutor-main\DeepTutor-main` 只作参考。 |
| Pi 旧目标 | 旧任务快照可能落后于当前仓库 | 按当前台账和可复现的回执核对进度。不要手工改调度锁、事件流或自动续跑开关。 |
| 旧压缩包 | R3 ZIP 是 12 月 11 日的输入。`review/15` 和 `review/17` 中的 planned 是历史描述 | 复用设计与反例，不用压缩包覆盖工作树。`first_code_task=T02` 表示历史起点。`checkpoint.next_ticket` 是实际断点。 |
| 源码身份 | 12 月 15 日复审时 HEAD 仍为 `64af6e2`，工作树已有大量未提交和未跟踪源码。见[文件与构建快照](verification/desktop-audit-20261215/snapshot.json) | 同一提交号可能对应不同程序。先保存当前状态、受影响文件和二进制哈希。 |
| 版本 | 应用 `0.1.0`，工作区结构 `v52`，单本交换最高 `v22` | `schema_meta.version` 是项目表结构号。旧工作区按顺序升级。下次迁移从 v53 起由集成者核对并分配，交换格式另行决定。 |

### 1.1 一次启动检查

以下代码用于 PowerShell 7。缺少依赖时先检查仓库锁文件和现有缓存，按 [README](../README.md) 的环境章节处理。已有可用环境时无需重装。重装依赖会替换 `node_modules`。

```powershell
Set-Location -LiteralPath 'E:\electron\notebook\open-notebook-rust'
$env:PYTHONIOENCODING = 'utf-8'
python scripts/check-handoff-consistency.py
if ($LASTEXITCODE -ne 0) { throw '交接台账有冲突，先查明具体字段' }
python scripts/check-handoff-consistency.py --self-test
if ($LASTEXITCODE -ne 0) { throw '门禁自身未能识别已知冲突' }
git rev-parse --show-toplevel
git rev-parse HEAD
git status --short --branch
git diff --stat
git diff --cached --stat
node --version
npm --version
rustc --version
cargo --version
Get-Command ffmpeg, ffprobe -ErrorAction SilentlyContinue
Get-Content -Raw -LiteralPath 'AGENT_START_HERE.md'
Get-Content -LiteralPath 'agent-handoff/WORKLOG.md' -Tail 48
```

正常检查应退出 0，自测应同时通过干净副本、拒绝注入的冲突。看到「台账一致」后还要核对代码、二进制、日志和样本。完整工作树包含未跟踪文件，禁止为获得干净输出而清仓、覆盖、重置或回退他人改动。

### 1.2 从实际台账选票

在同一终端执行。脚本只读文件，打印恢复票、问题、依赖、验收条件和**依赖已满足**的候选项。候选项还要经过阶段、环境和授权判断。

```powershell
@'
from pathlib import Path
import json
from collections import Counter
root = Path("agent-handoff")
def load(path):
    return json.loads((root / path).read_bytes())
state = load("STATE.json")
tasks = load("review/development_backlog.json")["tasks"]
by_id = {t["task_id"]: t for t in tasks}
assert len(tasks) == len(by_id) == 35
edges = {(e["from_task"], e["to_task"]) for e in load("review/task_dependency_graph.json")["edges"]}
assert edges == {(d, t["task_id"]) for t in tasks for d in t["depends_on"]}
assert {x["id"]: x["status"] for x in state["tickets"]} == {k: v["status"] for k,v in by_id.items()}
done = {k for k,t in by_id.items() if t["status"] == "verified"}
excluded = set(state["release_scope"]["excluded_task_ids"])
assert excluded <= set(by_id)
active = [t for t in tasks if t["task_id"] not in excluded]
print("个人桌面版", len(active), "张。范围外", sorted(excluded))
print("状态", Counter(t["status"] for t in active))
print("断点", state["checkpoint"])
print("下一步", state["next_action"])
for t in active:
    if t["status"] != "verified":
        need = sorted(set(t["depends_on"]) - done)
        print(t["phase"], t["task_id"], t["title"], "待依赖" if need else "依赖已满足", need)
key = state["checkpoint"].get("next_ticket")
if key:
    ticket = by_id[key]
    assert key not in done and key not in excluded
    print(json.dumps(ticket, ensure_ascii=False, indent=2))
    for row in load("review/evaluation_plan.json")["evaluations"]:
        if row["evaluation_id"] in ticket["evaluation_ids"]:
            print(json.dumps(row, ensure_ascii=False, indent=2))
    for row in load("review/issue_register.json")["issues"]:
        if row["issue_id"] in ticket["issue_ids"]:
            print(row["issue_id"], row["title"], row["status"], row["task_ids"])
'@ | python -
if ($LASTEXITCODE -ne 0) { throw '任务、依赖或状态投影不一致' }
```

原始台账的 35 张卡保留历史。按 2026-12-15 用户确认的个人桌面范围，排除 T27、T28、T32。其余 32 张在本次核对时为 16 张 verified、16 张 in_progress。按上方脚本读取实时状态。卡片数量不等同于产品成熟度。

| 阶段 | 接手时已完成 | 剩余 |
|---|---|---|
| M0 | T01 | 保持单一台账 |
| M1 | T02–T10 | T30，Windows 证据已在，原 Linux 场景待对照 |
| M2 | T11、T12、T13、T21、T29、T33 | T14，真实复杂文档独立标注与复核 |
| M3 | 无已验收票 | T15–T20 |
| M4 | 无已验收票 | T22、T23、T31 |
| M5 | 无已验收票 | T24–T26、T34、T35 |

### 1.3 证据优先级

1. 用户最新指令与授权决定可执行范围。沿用 Rust、React、Electron 和 SQLite。DeepTutor 与 Open Notebook 作为设计参考。Python 可用于开发检查，桌面产品保持无需 Python 运行时。
2. [活动入口](../AGENT_START_HERE.md) 和 [断点](STATE.json) 负责导航。[任务卡](review/development_backlog.json)、[依赖图](review/task_dependency_graph.json)、[问题表](review/issue_register.json) 与 [验收项](review/evaluation_plan.json) 共同决定票的目标与验收。读关联 ID 对应的记录，不按数组下标认票。
3. 实现与现有路由以工作树和 [当前接口约定](../docs/contract.md) 为准。三个 [设计契约](contracts/README.md) 中的候选对象、字段和路径要先对照现状。发现材料彼此矛盾时，列出精确字段、文件和反例，先修复矛盾再更新受影响的状态。
4. 优先看 [本次复审](PI_DESKTOP_REVIEW_20261215.md)、[上午复审](PI_REVIEW_20261215.md)、[上轮复审](PI_REVIEW_64AF6E2.md)、[最近全量记录](verification/pi-round-20261215/gates-full/20261215-044445/commands.jsonl)、[之前的全量门禁](verification/gates-20261214/final2-audit-fix/commands.jsonl)、[M2 Studio 回执](verification/gates-20261214/m2-studio/gate-20261214-m2-studio.json)、[M2 首批回执](verification/gates-20261214/m2/gate-20261214-m2.json)、[M1 回执](verification/gates-20261214/gate-20261214-m1.json) 和 [工作记录](WORKLOG.md)。早期日志只证明当时的版本。`review/22_RUNBOOK.md` 的 `project/` 和外层 `checks/` 路径属于评审包。
5. [功能主表](review/feature_matrix.json) 沿用 G01–G67；G68 漫画与 GX01 按 [扩展表](review/feature_extensions.json) 单列。若功能含义或实现范围改变，同步 JSON 和 CSV 的声明列，保留原证据日期。功能等级不换算成成熟度百分比。

<a id="pi-2"></a>

## 2. 派工、持续推进与模块管理

### 2.1 下一批执行顺序

- **主线 T16** 先处理导出资格、页面版本与用途选材。T14/T15 并行补测量规则与证据定位。T12/T31 性能基准单独运行。保留 T14 独立标注和 T30 原环境边界，避免把仍未执行的外部条件算作已验收。
- 保持 M0 → M1 → M2 → M3 → M4 → M5 的验收顺序。优先把 M2 的本机可做项做到位。缺真实样本或目标环境时，只暂停依赖该条件的验收。按 R3 允许的并行范围，T16、T17、T18 可分别先做独立模块和失败用例，不提前宣称 M1/M2 收口或开放被阶段条件挡住的新入口。
- T14 未满足时，T15 可以修复现有比较流程，T23 可以准备合法样本、问题和判分规则，暂不验收依赖 T14 的结果。T18 后接 T19，再接 T20。T30 影响 T22 和 T31，T22 又影响 M5 范围内的票。遇到外部依赖，记录具体未跑项后继续可做的工作。
- 每轮先交付一个可操作结果。除非出现必须由用户决定的产品范围、外部资源授权或不可复现的环境性阻塞，不重复做全项目评审。任务结束时留下复现命令和接续位置。

### 2.2 多 Agent 分工

| 角色 | 独占的修改范围 | 合并前交给集成者 |
|---|---|---|
| 集成者 | 共享路由、迁移、跨域类型、入口、锁文件、测试清单、主台账 | 选票和分工表、接口决定、统一构建、最终回执 |
| 文档与引用 | `anchors/`、`notebook-doc-import`、文档样本与专属组件 | 样本哈希、原页定位、逐项差异、版本与取消证明 |
| 研究与内容 | 比较、内容计划、修订与导出子模块 | 输入范围、来源版本、计划与导出 ID、失败后旧版本摘要 |
| 学习 | 目标证据、策略、复习队列、卡片子模块 | 固定时钟案例、历史兼容、答案泄漏负例 |
| 媒体 | 播客分段、渲染、字幕、审核与恢复 | 本地请求计数、音轨时长、文件摘要、异常恢复 |
| 桌面与验证 | 领域组件、无障碍、UI 与独立质量集 | 实际界面入口、首个失败步骤、未执行动作、日志路径 |

实际并行数随可用票调整。Pi 只有单执行器时，把同一分工按依赖顺序串行完成。派工消息写清票号、允许修改的路径、不可碰的共享文件、输入输出样例、负例与返回证据。每次合并前核查改动范围。

**一个文件同时只有一位写入者。** `App.tsx`、`types.ts`、`api.rs`、`lib.rs`、`store.rs`、`providers.rs`、`jobs.rs`、`policy.cjs`、`package.json` 和台账默认由集成者接线。多个 Agent 不同时改同一迁移或重写整个入口。独立目录各自测试，最后冻结本轮源码，再统一编译和跑需要相同二进制的检查。

### 2.3 在哪里继续开发

下表 Rust 路径相对 `crates/notebook-core/src/`，桌面路径相对 `apps/desktop/src/`。新文件名是建议，已有文件可直接查阅 [模块边界说明](../docs/architecture-and-migration.md)。

| 任务 | 复用的模块 | 边界 |
|---|---|---|
| 文档 | `anchors/{roles,tables,locations}.rs`、`document_worker.rs`、PDF 阅读器与文档导入进程 | 布局判断、物理位置和 UI 提示分开。原件和历史坐标不被重写。 |
| 检索 | `retrieval/lexical_index/`、`library_search/lexical.rs`、`context_plan/studio.rs`、`studio_evidence/coverage.rs` | 存储、后台刷新、候选选择、排序和选材覆盖分别测。SQLite 业务记录是事实源。 |
| 问答与研究 | `grounded_reply/`、`research_reports/`、`research_candidates/publish.rs`、`DeepResearch.tsx` | 区分物理引用、事实支持、阶段预算和最终发布。 |
| 任务与用量 | `studio_jobs/{admission,ticket,lifecycle}.rs`、`usage_ledger/`、`useStudioTask.tsx`、`TaskCenter.tsx` | 复用 jobs、workflow_steps、job_events 和账本。耗时生成走任务，短 CRUD 保持简洁。 |
| 作品与学习 | `artifacts/submission.rs`、`learning/`、`quizzes/`、`learning_overviews/`、`artifact-library/` | 成果库读摘要，编辑器读确切实体与修订。学习策略只在 Rust 判定。 |
| 媒体 | `podcast/outline.rs`、`jobs/speech.rs`、`video/`、`slides/` | 审核、用量预留、文件暂存和发布各自独立。 |

新功能按“领域规则 → 接口适配 → 组件 → 专项测试”切分。入口只保留路由、调用与导航。新测试若变长，用领域 helper 拆分，并从已注册的测试导入。提交前看 `git diff --stat` 和未跟踪文件。重点检查职责是否清楚、有没有重复引擎或两份状态源，不为追求行数机械拆文件。

<a id="pi-3"></a>

## 3. 当前断点的完整验收路径

### 3.1 R3-T14 · 真实复杂文档

**依赖**　T03、T11。沿用同快照证据和目标选材的版本语义。

**入口**　[受控文档样本与坐标规则](../tests/eval/document-gold/README.md)、[文档解析](../crates/notebook-doc-import/)、[PDF 布局](../crates/notebook-core/src/anchors/)、[PDF 阅读器](../apps/desktop/src/PdfViewer.tsx)。按原件 → 提取页 → 结构块 → 分块 → 引用 → 阅读器逐层定位。

**立即可运行**　先构建并确认当前二进制，清除当前 PowerShell 进程中的历史覆盖。每行失败时先保存日志和退出码，再判断失败原因。正式收尾还要跑第 8 节。

```powershell
Remove-Item Env:ON_CORE_BIN, Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
cargo build --locked -p open-notebook-core
if ($LASTEXITCODE -ne 0) { throw '核心编译失败，停止依赖核心的验证' }
node --input-type=module -e "import './tests/fixtures.mjs'"
if ($LASTEXITCODE -ne 0) { throw '当前核心未通过新鲜度检查' }
node --test --test-concurrency=2 tests/doc-blocks.test.mjs tests/epub-chapters.test.mjs tests/ocr.test.mjs
if ($LASTEXITCODE -ne 0) { throw '保留文档导入失败用例和定位证据' }
npm run build:web
if ($LASTEXITCODE -ne 0) { throw '前端构建失败，不使用旧 dist' }
node tests/ui-document-import.mjs
if ($LASTEXITCODE -ne 0) { throw '文档导入的实际界面未通过' }
node tests/ui-doc-blocks.mjs
if ($LASTEXITCODE -ne 0) { throw 'PDF 块定位的实际界面未通过' }
node tests/ui-epub-chapters.mjs
if ($LASTEXITCODE -ne 0) { throw 'EPUB 章节的实际界面未通过' }
```

**缺失的人工证据**　先盘点已有合法实物样本和独立标注。已有仓库样本是可重复的正反例。新增人工样本需保留使用许可或用户授权范围，私有原件、个人信息及原文留在授权的本地位置。没有人工核验时，记录 `human_review=not_run`。不要由同一个生成模型把输出复制成标准答案。

| 样本 | 要执行的动作和断言 | 必须能识别的负例 |
|---|---|---|
| 双栏论文 | 标出跨栏标题、左栏顺序、右栏顺序和跨栏结语。对照页面、ordinal、列号、矩形和原句。点击后缩放，框仍覆盖同一行。 | 左右交错、结语跑到右栏前、旋转页框偏移。 |
| 扫描及混合页 | 使用纯扫描件与原生页眉加扫描正文。正文可检索，OCR 部分标不确定性。只有原生页眉有坐标时，扫描正文只能回到原页。 | 正文继承页眉框、把空白页当全文、OCR 失败仍报完成。 |
| 跨页表 | 用 [layout.mjs](../tests/eval/document-gold/layout.mjs) 的表与相邻非续表对照。第 2 页 `Gamma 900 ms 4.8 V` 归第 1 页表，重复表头仍有第 2 页位置。检查数值、单位、行列归属与续表信息。 | 900 变 90、mM 与 mm 混用、同宽双栏误判表格、不相邻页面误连。 |
| 图注、公式 | `Fig.3: Sampling window` 为图注，`Figure 4 shows the next trial.` 为正文，带编号公式独立。保留物理页和原始字符，展示推测角色。 | 见到 Figure 就判图注、把正文中的等号当公式、公式丢上标或单位。 |
| 中文 EPUB | 书脊顺序、嵌套目录、同一文件内锚点、非 BMP 字符逐一核对。章节提问实际只含目标章节。解绑后能查看历史快照。 | ZIP 顺序替代书脊、父目录被遗漏、旧引用指向改版后内容。 |
| 版本与取消 | 同原件重导保留旧块 ID 和几何。真正换版后新旧版本可区分，历史定位不被改写。两个导入任务中取消一个，验证另一个继续。 | 将重复导入当重新解析、写出半成品、超出限制仍占用提取进程、误杀相邻任务。 |

**建议新增的人工样本记录**　以下 JSON 是填写样例，当前仓库没有承诺自动读取这个结构。由 Pi 先在 `tests/eval/document-gold/` 的独立适配器中对接，再由现有 suite 引用。真实标注记录要用原件计算值替换示例。

```json
{
  "case_id": "table-continuation-01",
  "fixture_class": "synthetic_example",
  "rights": "local_test_only",
  "original_sha256": null,
  "parser_version": null,
  "human_review": "not_run",
  "source_alias": "sensor-trials",
  "expected": {
    "page": 2,
    "quote": "Gamma 900 ms 4.8 V",
    "kind": "table_row",
    "table_start_page": 1,
    "continued": true,
    "repeated_header": false,
    "values": ["900 ms", "4.8 V"]
  },
  "forbidden": ["wrong_page", "wrong_unit", "header_as_data"]
}
```

**实际比对逻辑**

1. 对原始字节算 SHA-256。把稳定的样本别名映射到实际导入的 `source_id`、`version_id` 和页码。新工作区生成的 UUID 不应写死在 gold。不要只拿提取文本哈希代表原件。
2. `GET /api/sources/{id}` 查看块，`GET /api/source-versions/{version_id}` 回读同一版本。每个 `text_ranges=[start,end)` 按页内 Unicode 码点切片，检查 `0 ≤ start < end ≤ 码点总数`。JavaScript 用 `Array.from(pageText)`，按所列顺序拼接片段，按现有回归归一化空白后必须等于块文本。不得修改数字、符号或单位来消除差异。
3. 有定位证据时检查 `x,y ≥ 0`、`width,height > 0`、`x+width,y+height ≤ 1`。用 `GET /api/sources/{id}/anchors?page=2&phrase=900%20ms&occurrence=0` 复核原页。当前固定样本锚点应在 Gamma 行内，横坐标约 `228/612`，纵坐标约 `(792−710−12)/792`，两个绝对误差各小于 `0.001`。真实样本使用其标注框和预先约定容差。
4. 先用正确样本运行，再只改一项预期页码或单位的**临时副本**，确认比较器能报出该字段。保留原始 gold，记录真实角色与顺序差异、未定位项、资源限制与取消结果。
5. 对每类记录计划数、实际跑数、通过数、错误数、未跑数和案例 ID。可报告字段命中率、原句还原率、定位有效率、单位保留率及有标注框时的框重叠率。分母和不适用项单列，未标注不算通过。没有独立标注或五类缺一时，T14 保持进行中，并注明 T15/T23 的依赖。

### 3.2 R3-T30 · UI 验证与故障归因

**依赖**　T01。将各平台结果分别关联到当前代码和回执。

先构建 web，使用项目的 Electron 隔离测试环境。每一行单独记录退出码，失败继续做独立对照。不要让串联命令前段退出掩盖后续未执行项。

| 直接命令 | 通过条件与证据 |
|---|---|
| `node tests/ui-smoke.mjs` | 必须打印 `PASS ui-smoke complete`，检查 `test-output/ui-validation.json` 的实际步骤。若中断，写首个失败的步骤、控件、状态和后续未跑项。 |
| `node tests/ui-render-stability.mjs` | 保存 `test-output/ui-render-stability.json`。可见窗口 hidden=false，rAF P95 小于 120 ms，3 次轮询后引用节点仍连接，中心命中和正常点击、Enter 打开均通过。 |
| `node tests/ui-sidebar-accessibility.mjs` | 空工作区和已有笔记本各测 1000、1190、1191、1280 CSS 像素。按可访问名称查找唯一按钮，Tab 和 Enter 能触发目标。 |
| `node tests/ui-document-import.mjs`、`node tests/ui-doc-blocks.mjs` | 等 PDF.js 的绘制完成标记，独立检查像素、不同原件、旋转和缩放。白底 alpha 值不足以证明完成。 |
| `node tests/ui-podcast-voice.mjs` | 使用仓库合成麦克风。按照实际暂停点落入的 `[start_ms,end_ms)` 校对台词、主持人、引用和声音，覆盖自然恢复、提前恢复、第二次插问、识别失败及重启。 |

Windows 上的通过结果不能直接填入 Linux 行。当前 T30 还缺原环境对照。仅在后续明确允许、环境可用时复现相同输入的 Linux 可见与隐藏场景。分开记录时钟、可见性、帧率、绘制、DOM、点击及焦点。不可放宽阈值、强制点击、依赖固定等待或把后续未运行的动作写成成功。

<a id="pi-4"></a>

## 4. 既有能力的回归底线

下表覆盖已验收的 16 张票。它用于判断改动是否破坏已有能力，不要求从 T01 重新实施。命令中的文件均相对仓库根目录。表中的 `*.test.mjs` 用 `node --test` 执行，`ui-*.mjs` 用 `node` 单独执行。

| 票 | 现有入口 | 必须保住的结果 |
|---|---|---|
| T01 | `python scripts/check-handoff-consistency.py --self-test` | 干净副本通过。错票回执、重复编号、冲突队列、错误起点、状态漂移、版本漂移、旧文档、错误关闭问题均被拒绝。 |
| T02 | `tests/claim-outcome.test.mjs`、`tests/grounded-refusals.test.mjs` | 原文甲 42 ms、乙 900 ms。用句号、逗号和括注分别试两组答案。乙错写 42 时不得 cited 或落库，正确 900 和等价换算应可保存。旧未核验状态不能升级。 |
| T03 | `tests/research-reports.test.mjs`、`tests/portable-copy.test.mjs` | 在模型收到提示后再改名、解绑重绑、改笔记或换解析。预期冲突且无新成果。导入历史报告显示 `snapshot_only`。 |
| T04 | `tests/research-reports.test.mjs`、`tests/ui-deep-research.mjs` | 预算 2，A 空、不可读或仅重复时继续 B。记录各轮结果，空轮不重调综合模型，无预算的 C 保留未尝试。 |
| T05 | `tests/research.test.mjs`、`tests/research-reports.test.mjs` | 同地址的 42 与 900 两个正文分别可查，审批摘要过期被拒。重复批准不新增错版来源，单本副本重开仍有已阅读正文。 |
| T06 | `tests/research-reports.test.mjs` | 只对临时库注入第 2 个候选插入、最终 UPDATE 和任务提交失败。候选、正文、完成事件无半提交，失败回执可查，重开不触发新请求。 |
| T07 | `tests/slides.test.mjs`、`tests/ui-explainer-video.mjs` | 重排删除 A，B 的旁白、撤销、重建、重开仍对应 B 原场景。多份幻灯片互不影响。 |
| T08 | `tests/video.test.mjs`、`tests/ui-explainer-video.mjs` | 42 → 99 后旧音频和旧审核不能跟随新证据。重建失败、最终写入失败和提交失败后，复核旧字幕、分镜、音频及 DB 摘要。恢复仅处理已核对的目录。 |
| T09 | `tests/video.test.mjs`、`tests/short-videos.test.mjs`、`tests/cinematic-videos.test.mjs` | 第二幕缺音频时第一幕 TTS 也为 0 次。预检后换文件不能改变本轮字节。成功及失败均清理本次暂存，保留用户原件。 |
| T10 | `tests/eval/model-baseline.test.mjs` | 引用按真实来源和版本匹配。拒答夹带禁止事实、空回答失败。先用旧资料回答，换版后重查旧快照；撤回后不再发送被撤资料。 |
| T11 | `tests/learning-overviews.test.mjs`、`tests/mind-maps.test.mjs`、`tests/quizzes.test.mjs` | 20 页资料中第 10 页独有的 731 kPa 要进入实际请求。4K、8K、128K 窗口保持余量，改重点重选。不得引用存在于原文但没发给模型的句子。 |
| T12 | `tests/library-search.test.mjs`、`tests/library-index.test.mjs` | 首查、就绪、重启、高频词、范围和失败回退按 4.1 验证。 |
| T13 | `tests/core-integration.test.mjs`、`tests/research-reports.test.mjs`、`tests/artifacts.test.mjs` | 重复提交不重复付费，关窗后取回原任务，取消、故障、未知远程结果按 4.2 区分。 |
| T21 | `tests/ui-workspace.mjs`、`tests/ui-artifact-history.mjs`、`tests/ui-job-notifications.mjs` | 跨本、窄窗、键盘、筛选、历史修订和任务返回一致。会话重开不重新生成。只有新版可打开时先提示。 |
| T29 | `tests/ask-budget.test.mjs`、`tests/visual-answers.test.mjs`、`tests/ui-job-notifications.mjs` | 深研与 Studio 共用上限，不支持的模态在发送前拒绝，按 4.2 检查并发、预留和未知值。 |
| T33 | `tests/source-guide.test.mjs`、`tests/ui-source-guide.mjs` | 中段和末段进入实际选材。指南总量、已送出量和遗漏分开显示。旧版覆盖未知，换版后旧结果标过期，追问查询当前范围。 |

### 4.1 T12 的具体计时与等价验证

先看 [最近一轮原始回执](verification/gates-20261214/m2-studio/gate-20261214-m2-studio.json)。在同一台机器、同一电源与构建配置下串行比较。基准不要和 UI、全量编译或其他重负载同时运行。运行前确认当前 core 已构建，`ON_CORE_BIN` 未意外指向旧程序。

```powershell
$bench = Join-Path 'test-output' ('pi-lexical-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $bench | Out-Null
node --test tests/library-search.test.mjs tests/library-index.test.mjs
if ($LASTEXITCODE -ne 0) { throw '检索正确性未通过' }
node tests/eval/lexical-bench.mjs --smoke --require-background --out "$bench/smoke.json"
if ($LASTEXITCODE -ne 0) { throw '首查仍被建索引阻塞，或取回错误结果' }
foreach ($size in 10000,50000,100000) {
    node tests/eval/lexical-bench.mjs --size $size --cold-runs 3 --require-background --out "$bench/$size.json"
    if ($LASTEXITCODE -ne 0) { throw "规模 $size 失败，保留当前 JSON 和日志" }
}
```

| 观测点 | 怎么判断 |
|---|---|
| 导入 | 记录 `import_ms`、`input_sha256`、工作区大小和机器。输入摘要不同就分组，切勿把等待转移到导入后仍报提速。 |
| 首次结果 | 从最后一次导入确认开始，记录 `first_usable`。首轮允许按实际范围扫描，返回的资料、页码、原句和排序仍须正确。超过 512 条待处理记录的受控大样本应验证前台维护量为 0。 |
| 后台建完 | 独立只读观察队列，记录 `index_ready` 和 `postings_confirmed`。队列清空、文档数正确、后续精确查询实走索引三项都要核对。不能只测首次结果。 |
| 热查询 | 全库和 5% 范围各 12 个精确标记，全命中且范围外 0 命中。另列三个高频词的查询、得分、分页和原路径对照。不要混算两类 P95。 |
| 维护与恢复 | 分开记录正文读取数与维护数。故障注入到第 2 批，首批仍可用，未完成部分继续标脏，查询结果与全量 BM25 相同。改名、删源、删词、脱离笔记本、删派生表与重启后都要测。 |
| 质量 | [100 条双语固定预期](../tests/eval/lexical/judgments.json) 与精确标记分开。每题按来源、页码及原句判定。Recall@k 为预期目标落入前 k 的题数除以全部题数。MRR@5 为每题首个正确排名倒数的平均值，未命中记 0。独立人工标注另记。 |

**比对基线**　上一轮 Debug 工作树有三次冷启动测量和高频策略调整后的单轮复验。以下为导入结束后的秒数。第三列与第四列来自同一批三轮测试，第五列为最终版本另一次观测。

| 片段 | 更早单次首次查询 | 三轮首个结果中位数 | 三轮索引就绪中位数 | 最终单次首个结果 / 就绪 |
|---:|---:|---:|---:|---:|
| 10,000 | 7.38 | 0.42 | 1.56 | 0.59 / 2.62 |
| 50,000 | 55.44 | 2.09 | 13.25 | 2.02 / 16.53 |
| 100,000 | 119.30 | 5.35 | 35.61 | 3.99 / 27.80 |

10 万片段最终单轮复验中，全库精确词热查询 P95 为 79.92 ms，高频词最慢 5.03 秒。固定双语题首位 98/100，前五 100/100。冷查询和高频词尚未达到 250 ms 提议值。三次冷启动的 P95 接近最慢一次，不能推广成生产承诺。RSS 采样与峰值分开记录。

后续优化优先找具体瓶颈。先对比 `receipt.elapsed_us`、`rows_read`、`lexical` 和 `sql`，确认消耗在读库、取候选、分词还是排序。小范围精确词应避免物化无关正文。大范围高频词当前可走 `scope_scan`。任何新方案都必须与相同输入的全量路径比对内容、顺序、分值、页码和下一页。保留中文分词、重叠片段和空结果对照。向量融合与单笔记本分块搜索另行验证。

### 4.2 新增长任务和用量的通用验收

**接入顺序**　先确认领域已有任务。文档复用 `artifacts/submission.rs` 与 `artifacts/schedule.rs`，播客复用提纲和原 speech 任务。其余受管生成从 `studio_jobs::submit` 进入，领域写入事务内调用 `Ticket::publish`。新能力同步登记前端任务名称、用量展示、结果解析、原编辑器和测试，不复制第二套调度器。

1. **正常请求**。先用兼容的同步请求确认仍能得到原实体，再以 `background:true` 和新 UUID `client_request_id` 提交同类输入。正常后台受理应为 202，校验任务 ID、类型和所属笔记本。实际生成流才使用后台字段，不能给全部 CRUD 请求盲目加字段。
2. **幂等**。同一编号和相同输入并发发起两次，断言任务 ID、成果 ID、修订、实际供应商调用次数都符合一份作业。对同一编号更改来源或参数，断言 409，额外调用为 0。终态重试只读原结果。
3. **可恢复**。使用 `GET /api/jobs/{id}`、`/steps` 和 `/events?after_seq=N`。游标使用实际 `next_after_seq`，直到 `has_more=false`。按 `(job_id,seq)` 去重，单任务序号严格递增，允许不同任务交织产生跳号。模拟分页断线、编辑器关闭、切换到另一本后重开，不能重新提交生成。任务中心回到原成果；可以打开历史版时按原修订打开。
4. **取消竞争**。让本地模拟服务收到请求后等待可控屏障。取消先提交，再放行响应，不得产生新成果或完成事件。发布先提交时再次取消不改变已完成结果。测试进程中断时分别构造排队未发、已发未回两种状态；后者保留未知结果且不自动付费重放。重新打开仅恢复观察。
5. **发布故障**。在临时 SQLite 通过触发器拒绝最终 UPDATE，必要时用延迟外键模拟 COMMIT 失败。核对成果、版本、事件及旧文件摘要。失败或取消不能覆盖旧成果，已经真实派发的请求仍计入用量。研究额度耗尽时保留已有可用部分及停止原因。
6. **请求上限**。对 `PATCH /api/notebooks/{id}/usage` 设 `request_limit`，0 表示不再允许新计量请求，null 表示清除限制。让深研和 Studio 同时争用最后一个名额，合计不能超发。余量 1 而需合成两句时，实际语音调用必须为 0。足额时阻塞第一句，另一任务不得占用剩余预留。失败只释放未派发部分。
7. **账本回查**。分别读 `GET /api/jobs/{id}/usage` 和 `GET /api/notebooks/{id}/usage`。对照模拟服务捕获的请求次数和能力，已发与预留单列。Token 的供应商返回、估算、混合和未知要能区分；语音记录字符数。没有可靠单价时费用为空。不得将提示词、答案、密钥、原图或私有路径写进任务公开回执。
8. **界面**。实际点击提交并关窗，切到另一笔记本，从任务中心打开结果、核对版本和用量。切换任务时只应有一个用量面板。额度不足必须让用户知道原因。普通对话、独立 Ask、播客播放插问及单独转写当前不在该共享额度中。

可复用 [任务对照](../tests/studio-jobs.mjs)、[账单并发](../tests/research/studio-usage.mjs)、[视频任务](../tests/video-jobs.mjs)、[异步报告](../tests/studio/artifact-job.mjs) 和 [跨本 UI](../tests/ui-job-notifications.mjs)。helper 由注册它们的 suite 启动。不要把只导出函数、直接执行没有断言的文件算通过。

**可执行的只读核查**　下列 SQL 只针对自动化创建、全部任务已到终态的临时测试库。单独跑 SQL 不能证明模型实际调用数或远端计费。前两条检查完整性，后四条必须返回空集。若设计发生变化，先按迁移和业务状态更新检查逻辑。

```sql
PRAGMA integrity_check;
PRAGMA foreign_key_check;

SELECT h.job_id, h.remaining FROM research_usage_holds h
JOIN jobs j ON h.job_id=j.id
WHERE j.status NOT IN ('queued','running');

SELECT u.job_id, u.step_key, COUNT(*) AS copies
FROM research_usage u GROUP BY u.job_id,u.step_key HAVING COUNT(*)>1;

SELECT u.job_id FROM research_usage u JOIN jobs j ON j.id=u.job_id
WHERE u.notebook_id IS NOT j.notebook_id;

SELECT j.id, j.kind FROM jobs j
WHERE j.status='completed'
  AND j.kind IN ('mind_map','quiz','learning_overview','infographic','visual_answer',
                 'short_video','cinematic_video','video','podcast_outline')
  AND (j.result IS NULL OR json_extract(j.result,'$.result_ref.id') IS NULL
       OR json_extract(j.result,'$.result_ref.kind') IS NOT j.kind);
```

`integrity_check` 须为 `ok`，`foreign_key_check` 应返回零行。若要证明比较器有效，用内存副本种入一个丢失 `result_ref` 的已完成任务和一个终态残留预留，确认各自被检出。不要向用户库写故障或反例。

<a id="pi-5"></a>

## 5. M3 · 研究、成果与学习

本节列出目标行为，现有实现和待补部分见[逐项复审](PI_REVIEW_64AF6E2.md#details)。每票先看 [任务卡](review/development_backlog.json) 对应的 `acceptance_criteria`、`test_plan`、`rollback` 和 [学习契约](contracts/STUDIO_LEARNING_CONTRACTS.md)。下述测试文件是现有基础。必须先写能拒绝错误实现的增量断言，再用原入口执行。仅把旧套件重跑一遍不能验收新能力。

### R3-T15 · 跨论文比较

**依赖**　T02、T11、T14。复用 `ask.rs`、`data_tables/`、`research_reports/` 和 `DataTableEditor.tsx`。建议把比较规则独立放在 `research_reports/comparison.rs`。

**交付**　用户选定多份资料和同一问题，看到每篇的对象、方法、实验条件、原始数据、单位、局限和证据位置。允许编辑展示值，原始值与换算规则始终可追溯。没有证据的字段显示未知。来源发生变化时保留原回答版本。

**验收样本**　A 为 20°C 干燥条件下 42 ms，B 在同条件下为 0.042 s，C 为 35°C 潮湿条件下 120 ms，D 在 A 的条件下报告 90 ms，E 只给方法。先固定原文、页码和授权资料范围。

- A 与 B 可按 `秒 × 1000` 得到同一毫秒值。两格均能打开各自原文和换算说明。C 不能直接参与同条件排名。D 和 A 冲突时保留两条，不能多数投票消掉 D。E 不得补出数值。
- 去掉 B 的授权再执行，捕获提示、单元格、引用和导出物，均不得出现 B 的独有标记。撤下 A 后历史只能打开旧快照。
- 一条错误证据 ID、一个非法单位或晚到版本应产生明确的无依据、不可比或冲突结果。失败不能覆盖之前人工修订的表。盲评分开记事实正确和引用支持，真实问题未测时单列。

**回归基座**　`tests/ask.test.mjs`、`tests/data-tables.test.mjs`、`tests/research-reports.test.mjs`、`tests/ui-data-tables.mjs`。新比较测试要从入口选源开始，独立解包导出表核对原文和来源。

### R3-T16 · 可审核的报告与 5–8 页幻灯片

**依赖**　T07、T08、T11、T13。可与 T17、T18 分工。复用 `artifacts/`、`slides.rs`、`ArtifactEditor.tsx` 和 `SlideEditor.tsx`，计划逻辑建议放在 `slides/content_plan.rs`。

**交付**　从指定资料和用途生成有证据的大纲，用户修改并确认某一修订后，生成有限布局的页面。报告、指南、FAQ 各有对应字段与检查。保留现有两页表格演示与导出兼容。

- 提供至少能支撑 5 页的原文，检查 5 页和 8 页边界。资料不足或页数越界时明确提示，不要复制内容凑页。大纲写入来源、版本、目标、修订和逐页证据，审核前不生成最终媒体。
- 每个事实对象至少能回到一份实际发送的证据。创意说明单独标识。测试 4 页、9 页、无来源事实、来源换版、过期审核、重复提交和失败重试。
- 编辑一页后，其余页面身份及不受影响的内容哈希保持。删除、重排后旁白仍跟随原页。打开历史 R1，在当前头为 R3 时导出，独立解包验证 R1 文本、媒体、页数与证据。过期编辑基准返回冲突。
- 解包 PPTX 检查页面大小与对象边界。长标题、中文、12 条要点和大数字需实际查看渲染，核对遮挡、溢出、字号和可读性。结构、事实、视觉三项分别记录。真实人工视评另附回执。

**回归基座**　`tests/artifacts.test.mjs`、`tests/artifact-export.test.mjs`、`tests/slides.test.mjs`、`tests/video.test.mjs`、`tests/ui-artifact-history.mjs`、`tests/ui-slide-outline.mjs`、`tests/ui-explainer-video.mjs`。

### R3-T17 · 有资料依据的分段播客

**依赖**　T09、T11、T13。复用 `podcast/outline.rs`、`podcast_playback/`、`jobs/speech.rs`、`PodcastStudio.tsx`。建议增加 `podcast/segments.rs`，避免生成、时间线、缓存和视图混在一起。

**交付**　冻结选源后生成段落提纲和角色台词。先让用户查证、修改和审核，再按段配音并拼接。旧简报和旧六句脚本可读、可播放。局部重做以脚本、来源版本、角色、声音和合成参数共同确定是否复用。

- 给所选资料中部放入简报里没有的唯一标记，另一本放入禁止标记。检查真实模型请求只含允许的资料。每一段台词能定位到具体引文。
- 三段节目 A/B/C 首次合成。只改 B 后，核对 A、C 音轨摘要与实际 TTS 调用数。若一次合成有多句，按需要重做的句数计费。重开和下载均不产生新请求。
- 源版本改变后旧稿提示复核，未复核的语音不能继承审核。预留不足不发首句。模拟 B 超时、拼接失败、取消及最终写入失败，旧完整节目仍可播放。
- 解码真实输出，检查每段开始小于结束、顺序单调、字幕与音轨长度一致。针对边界前后各一次插问，按实际暂停点核对发言人、引用和恢复位置。真实声音、延迟和事实密度需另评。

**回归基座**　`tests/podcast.test.mjs`、`tests/podcast-playback.test.mjs`、`tests/podcast-voice.test.mjs`、`tests/podcast-recording.test.mjs`、`tests/ui-podcast-voice.mjs`、`tests/ui-workspace.mjs`。

### R3-T18 · 学习目标与独立作答证据

**依赖**　T10、T11。先确认评分和选材依据，再做这一条学习链，T19、T20 均有明确依赖。复用 `quiz_revisions`、`quiz_attempts`、`learning_overview_progress` 和 `learner_state`。建议把新逻辑放入 `learning/objectives.rs` 与 `LearningGoals.tsx`。

**交付**　用户在概览中建立有版本的学习目标，关联现有测验。阅读完成、自评、提示练习与独立检验分别显示。每条证据以原始 attempt、题目修订、题号、目标修订及帮助状态定位。

| 负例或步骤 | 判定 |
|---|---|
| 旧作答没有帮助记录 | 记为 unknown，迁移和重开不能追认为 independent。 |
| 看提示或看答案后答对 | 记录 assisted，可记练习，不产生独立通过证据。 |
| 有效独立提交后重复绑定两次 | 仅一条有效证据，成绩和统计不翻倍。 |
| 改目标、重出测验、撤销资料 | 历史 attempt、原题版本与原成绩不变，当前依据标过期。 |
| 使用另一笔记本的目标或题目 | 服务端拒绝，不产生关联，不展示外本答案或标题。 |
| 未提交或只保存草稿 | 检查 API 响应、DOM、可访问树和公开事件，没有答案键、解析泄漏或未来分数。 |

**回归基座**　`tests/quizzes.test.mjs`、`tests/learning.test.mjs`、`tests/learning-overviews.test.mjs`、`tests/ui-quizzes.mjs`、`tests/ui-learning-overviews.mjs`。新数据能随工作区恢复。若扩展单本备份，执行第 7 节兼容测试。

### R3-T19 · 可解释的复习策略

**依赖**　T18。建议 `learning/policy.rs` 仅计算判定，`learning/review_queue.rs` 维护事件与队列。输入显式传入当前时间、策略版本和有效证据。先核对 [契约 C1](contracts/STUDIO_LEARNING_CONTRACTS.md)，以下为建议的首版产品规则，不能当作科学测得的掌握概率。

| 输入序列 | 建议状态与下一动作 |
|---|---|
| 仅阅读、仅 known、无作答 | not_assessed，显示阅读或自评，建议独立检验 |
| 只有 assisted 或 unknown 答对 | not_assessed，练习完成，1 天后建议检验 |
| 最新有效作答错误 | needs_practice，回原题和原文，1 天后复习 |
| 1 次独立正确，或第二次不满足条件 | developing，3 天后检验 |
| 不同题键、不同 attempt、相距至少 24 小时的 2 次独立正确，之后无更新的有效错误 | demonstrated，7 天后复习 |

**验证**　固定 UTC 时刻 t₀，同一题重交和同一次 attempt 的两道题都不能凑齐两次检验。比较 t₀+23:59:59 与 t₀+24:00:00。换时区、退出重启、重复消费同一事件后，到期项仍唯一。跳过和延期不记完成。更换策略后从原事件重算，保留先前版本与原因；同证据、策略和时钟重复计算结果完全相同。

**回归基座**　`tests/learning.test.mjs`、`tests/quizzes.test.mjs`、`tests/job-notifications.test.mjs`。需新增纯函数边界、时钟、重启与 UI 解释测试。

### R3-T20 · 自动出卡、翻面和到期练习

**依赖**　T11、T18、T19。复用 `learning.rs` 与 `StudySession.tsx`。自动出卡建议单列 `FlashcardStudio.tsx`，复用选材、任务、审批和用量。

- 指定某章节生成卡片。模型只收到该范围；卡片可编辑、可拒绝，事实可回原文，没有原文的内容不能被标成有据卡。
- 揭示前检查视觉、DOM、辅助技术名称、描述和快捷键路径，答案不可提前读出。揭示后只展示当前面，答题与自评分开。
- 一张卡改版后旧复习事件仍指向旧修订。双击、重试、断网恢复不重复计分。中断后恢复到正确的下一张。人工 known 单列自评。
- 旧手工三卡流程与旧状态继续可用。禁用新生成入口后，历史卡片和复习记录仍然可读。

**回归基座**　`tests/learning.test.mjs`、`tests/learning-overviews.test.mjs`、`tests/ui-learning-overviews.mjs`。新增卡片测试应实际检查翻面、键盘和无障碍树。

<a id="pi-6"></a>

## 6. M4 与 M5 · 准备、边界和验证

### 6.1 M4 真实产品验收

**T22 · 发布与恢复**　依赖 T01、T02、T03、T05、T06、T08、T09、T30。先跑 `npm run test:release`，检查 [安装验证](../tests/install-verification.test.mjs)、[分发清单](../licenses/DISTRIBUTED_COMPONENTS.json) 和 [组件验证](../scripts/verify-bundled-licenses.mjs)。

- 用临时清单去掉一个实际分发组件、许可文件或对应源码供给，校验必须拒绝。包内 Chromium 版本取运行时实际报告。锁文件、构建环境、源文件摘要、安装物与 sidecar 哈希分别保存。
- 获得目标平台与明确授权后，再做干净安装、启动、导入、引用、更新、旧库升级、失败回滚、恢复、卸载与用户资料留存测试。核实无 Python 时主程序仍可以使用。各平台、签名和公证分别写结论。当前不构建或安装真实安装物；本地脚本通过或跳过不能宣称已经发布。

**T23 · 真实模型质量**　依赖 T02、T10、T11、T14。现阶段运行 `node --test tests/eval/model-baseline.test.mjs`，使用回环模拟服务验证评分流程，不配置真实地址。参照 [评测说明](../tests/eval/compare-products.md)。

- 运行器退出 0 需要再看 mode。fixture 只证明编排和评分正确，1 为失败，2 表示未配置或未授权，3 表示部分执行。`--fixture` 本身不会提供模拟服务，使用前述测试入口。
- 获得明确授权、费用边界及资料外发范围后，才执行真实质量测量。锁定合法资料哈希、场景动作、问题版本、模型、温度、窗口和预算。同一条件至少两轮，保存漂移，跨产品对照注明日期和可比限制。
- 同一题独立判定检索命中、逐字引文、定位、主张支持、答案事实、冲突、拒答和覆盖。有效引用不代表正确结论。保留尝试、已评分、请求失败、未跑的分母和计数。盲评者独立填写结论，分歧保留原判与裁决。量表冻结后不要因模型答错而改标准答案。

**T31 · 大型工作区与无障碍**　依赖 T21、T30。复用 `NotebookSearch.tsx`、`SourceLibrary.tsx` 和对应工作区入口。用 100 本、1,000 份资料的临时工作区，含同名资料、归档、共享资料和空本。验证查找、最近使用、归档、恢复及跨本隔离。记录列表首屏与搜索延迟、结果准确性和焦点路径。窄窗和键盘按 T30 验证。阅读返回保留滚动及草稿。若开放多窗口，分别编辑两个未发送草稿、切换选源和观察任务，互不改写。未开放时明确不可用。

### 6.2 M5 扩展票

以下均保留为产品目标。依赖达成前仅做允许的设计、接口和本地样本准备。ADR 要写决定、被否决的方案、权限、失败与迁移边界。仅有 ADR 或菜单时保留实现未完成状态。

| 票与依赖 | 第一段可操作流程 | 验收与反例 |
|---|---|---|
| T24 受限分析 · T13、T22 | 在已选数据上执行注册的筛选、分组、统计、制图操作，保存输入版本和步骤 | 重放数值一致，原数据摘要不变。验证超时、取消、资源上限与公式输入按数据处理。缺乏系统级隔离时任意代码入口保持关闭。 |
| T25 交互成果 · T13、T21、T22 | 用受约束的数据模板生成可预览、可离线导出的成果 | 默认无外网，预览不能调用业务 IPC 或读取工作区。关闭释放资源，离线重播保留证据，重开零生成。对外发布需要明确目标和授权。 |
| T26 外部工具 · T13、T22 | 明确区分已有只读 MCP 服务与新增出站客户端，按工作区、工具、动作授权 | 用模拟工具验证读取、修改预览、撤销和 schema 变化。授权被撤后实际请求数 0，文档内容不能授予权限，未知写结果不重试。 |
| T34 可选科研动画 · T22、T24 | 用受控场景描述做一个可核验的原创函数图演示 | 缺 worker 时主产品仍启动且明确提示。输入不能调用任意宿主命令。核对帧率、时长、关键点与字幕，数学正确性单独人工复核。 |
| T35 来源驱动漫画 · T11、T16、T22 | 先一页原创科普漫画，分开事实、创作对白、分镜与证据页 | 可回查每个事实来源；独立检查文字可读性与角色一致性。局部重绘只变目标格，导出保留证据。G68 单列，不改变原 67 项的分母。 |

当前范围由 [STATE.json](STATE.json) 的 `release_scope` 指定。T27、T28、T32 保留历史，不需要原型、实机验收或外部授权。不删除已有回归测试，无需为范围外功能另设发布门槛。

<a id="pi-7"></a>

## 7. 数据、权限与失败恢复

### 7.1 每个变更都先回答四个问题

1. **身份**　输入属于哪个笔记本、来源和修订？实际发出的片段能否回到原件？对象的显示顺序只能用于排序，不能替代永久 ID。
2. **写入**　业务数据、修订、当前指针、发布状态及完成事件的原子边界在哪里？生成时先在短读事务取材料和版本戳，离开事务后调用外部服务，最后重新校验并在短写事务发布。禁止跨 await 持有 SQLite 事务。
3. **失败**　模型无响应、用户取消、文件落盘失败、最后一次数据库更新失败时，旧成果能否打开？哪几条记录应回滚，哪些已实际发生的费用与失败回执必须留下？
4. **恢复**　程序重启、单本交换、整库恢复、应用降级的路径分别是什么？未核验的历史数据继续保持未知，不得批量补成 cited、ready、approved 或独立掌握。

### 7.2 迁移和旧版本

- 先看 `store.rs`、`store/schema_v51.rs`、`store/schema_v52.rs` 与 `transfer.rs` 的实际版本。改结构时由集成者统一分配下一个号，扩展启动接受范围、迁移事务、版本断言、降级夹具、文档和 `scripts/check-handoff-consistency.py` 的自测副本。后续版本号按合并时的代码实际值决定。
- 区分工作区数据库、单本 JSON、派生索引格式和模型协议。旧版不能理解的新数据不能继续冒用老交换版本。覆盖记录、临时任务和索引不应假装随 v22 迁移。若某项需随包保留，先写新旧双读和未知版本拒绝测试。
- 保留旧库的独立副本。在临时副本上验证新建、升级、重复开启、末步故障、重试、外键完整性。版本号、内文、原件哈希、历史、用量、上限和关联逐项比对。发布降级先关进程，用**升级前完整备份**和匹配程序恢复；不要改低生产库的 `schema_meta` 冒充回滚。
- 普通 JSON 恢复允许领域定义的合并，便携副本需独立。向 B 复制 A 后删除 B 的会话，A 中原会话必须保留。含洞见、PDF 会话、旧报告和长历史都要跑；500、501 版都要可导回。破损报告应整包回滚，后续正常写入仍可用。
- 媒体文件在私有临时目录制作并核验，数据库提交失败时恢复上一版。已有恢复机制依赖可信意图、目录身份与摘要。对未知或损坏目录先保留和报告，不能扫目录猜测删除。

**现有验证命令**

```powershell
node --test tests/migrations/workspace-v51.mjs tests/migrations/studio-ledger.mjs
node --test tests/note-revisions.test.mjs tests/portable-copy.test.mjs tests/source-chat.test.mjs
node --test tests/source-library.test.mjs tests/source-imports.test.mjs tests/library-index.test.mjs
node tests/ui-workspace.mjs
node tests/ui-portable-copy.mjs
node tests/ui-note-history.mjs
```

第一行文件名沿用历史。`workspace-v51.mjs` 现从 v50 样本验证到当前结构，`studio-ledger.mjs` 校验 v51 账本到 v52。默认可能由新程序构造历史形态；有可信旧二进制时可在独立会话指定 `ON_TEST_V50_BIN`、`ON_TEST_V51_BIN`，核实路径与摘要后再测。未指定时回执写清为重建夹具。历史目录里的临时 exe 未必还存在。上游资料导入另见 `npm run test:migration`，它无法代替这里的本地数据库迁移验证。

### 7.3 访问范围与外部调用

- 保留 Electron 的窄 IPC、Rust 环回令牌、可信凭据边界与既有外发策略。每条新增路由核对服务端范围、`apps/desktop/electron/policy.cjs` 的方法与参数白名单、前端类型及错误处理。正例可达，跨本、错方法、重复或无效参数、失效授权都要拒绝且无外部请求。
- 用唯一标记验证未选资料没有进入请求。用本地计数器证明权限拒绝、能力不适配、输入无效及确定的超额请求发生在外部调用之前。不要在真实数据上测试故障、删除或异步竞争。
- 本地测试优先用 `tests/fixtures.mjs` 的 `startCore`、`mockProvider`、`waitForJob`。用可控的到达和放行信号建立时间顺序。`finally` 先关闭 SQLite 句柄，再停 core、模拟服务和 Electron，最后仅清理自己创建的临时目录。
- 测试记录采用样本 ID、摘要和必要字段。禁止把令牌、密钥、包含私有资料的完整请求、个人工作区数据库、真实音频或截图直接提交到共享回执。错误信息也要检查。

<a id="pi-8"></a>

## 8. 每票验证流程与可执行命令

### 8.1 先证明测试能拒绝错误结果

1. 从票里逐项摘录可观察的预期，写成“输入 → 动作 → 断言”。找出旧行为失败点，新增能走生产路径的测试。只有缺少功能时，才允许先用“入口不存在”作第一步证据，后续必须补正常及错误路径。
2. 在改动前跑一次，保存失败命令、退出码、断言文本、输入哈希及二进制摘要。编译失败、端口失败、Node 版本不兼容或测试文件没加载，都不能充当目标缺陷的 RED。
3. 反例复现方向要正确。[历史诊断](verification/r3-diagnostics-20261211/README.md) 的 exit 0 表示缺陷出现。修复后老脚本失败也不能直接当通过，要看失败原因，再用验证正确契约的正式用例证明 GREEN。
4. 修复后使用同输入和同断言，检查恢复后的持久状态和模型调用次数。需要新文件时，确认已被 `package.json` 的 suite 直接或间接导入。`node --check`、空筛选、静态代码阅读都不能代替运行。
5. 只要改了 Rust 生产代码或清单，先重新构建 Core，再跑依赖它的 Node 测试。前端改变后重新构建 web；回归不能使用旧 dist。`ON_CORE_BIN` 指定路径会跳过默认新鲜度检查，只有在已校验来源哈希的隔离构建或明确的旧版对照时才使用。

### 8.2 Windows 全量门禁

每票收尾执行，正式回执要能对应每一票。多人并行时安排集成时段，避免在源码仍变动时给同一版本签收。若只有一次组合回归，必须声明覆盖哪一组，不能伪称各票分别独立跑过。

下方为**可复制的 PowerShell 7 模板**。默认只打印计划，不会启动模型或生成测试日志。正式验证时，先在独立终端进入仓库，指定实际票号，再把 `$Execute` 改成 `$true`。脚本只收集过程证据，不写正式台账。所有门禁串行运行，遇到失败立即报出日志位置。修好后换新运行目录重新跑完整流程。还没执行的项要标 Not Run。

```powershell
$Ticket = 'R3-T15' # 示例，执行前替换成本次票号
$Execute = $false
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
$root = (Get-Location).Path
if (!(Test-Path -LiteralPath 'agent-handoff/STATE.json') -or !(Test-Path -LiteralPath 'Cargo.lock')) {
    throw '请先进入 open-notebook-rust 仓库根目录'
}
$cards = Get-Content -Raw -LiteralPath 'agent-handoff/review/development_backlog.json' | ConvertFrom-Json
if ($Ticket -notin $cards.tasks.task_id) { throw '票号不存在' }
$steps = [ordered]@{
    handoff    = @('python', 'scripts/check-handoff-consistency.py')
    selftest   = @('python', 'scripts/check-handoff-consistency.py', '--self-test')
    buildCore  = @('cargo', 'build', '--locked', '-p', 'open-notebook-core')
    rust       = @('cargo', 'test', '--locked', '--workspace', '--no-fail-fast')
    rebuild    = @('cargo', 'build', '--locked', '-p', 'open-notebook-core')
    fresh      = @('node', '--input-type=module', '-e', "import './tests/fixtures.mjs'")
    typecheck  = @('npm.cmd', 'run', 'typecheck')
    buildWeb   = @('npm.cmd', 'run', 'build:web')
    guards     = @('npm.cmd', 'run', 'test:guards')
    integration= @('npm.cmd', 'run', 'test:integration')
    desktop    = @('npm.cmd', 'run', 'test:desktop')
    baseline   = @('npm.cmd', 'run', 'test:baseline')
    release    = @('npm.cmd', 'run', 'test:release')
    ui         = @('npm.cmd', 'run', 'test:ui')
}
$steps.GetEnumerator() | ForEach-Object { Write-Output ($_.Key + '  ' + ($_.Value -join ' ')) }
if ($Execute) {
    $stamp = (Get-Date -Format 'yyyyMMdd-HHmmss') + '-' + [guid]::NewGuid().ToString('N').Substring(0,8)
    $out = Join-Path $root "test-output/pi/$Ticket/$stamp"
    New-Item -ItemType Directory -Path $out | Out-Null
    $env:PYTHONIOENCODING = 'utf-8'
    foreach ($name in @('ELECTRON_RUN_AS_NODE','ON_CORE_BIN','CARGO_TARGET_DIR','ON_INSTALLER','ON_INSTALLER_SHA256','ON_TEST_V50_BIN','ON_TEST_V51_BIN','ON_EVAL_PROVIDER_BASE_URL','ON_EVAL_CHAT_MODEL','ON_EVAL_API_KEY','ON_EVAL_ALLOW_REMOTE')) {
        Remove-Item -LiteralPath "Env:$name" -ErrorAction SilentlyContinue
    }
    $binary = Join-Path $root 'target/debug/open-notebook-core.exe'
    $head = git rev-parse HEAD
    if ($LASTEXITCODE -ne 0) { throw '无法确认当前源码提交' }
    git status --short --branch | Set-Content -LiteralPath (Join-Path $out 'status-before.txt') -Encoding utf8
    foreach ($step in $steps.GetEnumerator()) {
        $exe = $step.Value[0]
        $argvList = $step.Value[1..($step.Value.Count-1)]
        $file = Join-Path $out ($step.Key + '.log')
        $start = [DateTimeOffset]::UtcNow
        Write-Output ("正在运行 " + $step.Key)
        & $exe @argvList *> $file
        $code = $LASTEXITCODE
        $sha = if (Test-Path -LiteralPath $binary) { (Get-FileHash -Algorithm SHA256 -LiteralPath $binary).Hash }
        $record = [ordered]@{
            ticket=$Ticket
            step=$step.Key
            argv=$step.Value
            cwd=$root
            head=$head
            started_utc=$start.ToString('o')
            ended_utc=[DateTimeOffset]::UtcNow.ToString('o')
            exit_code=$code
            core_after_sha256=$sha
            log=$file
            log_sha256=(Get-FileHash -Algorithm SHA256 -LiteralPath $file).Hash
        }
        $record | ConvertTo-Json -Compress -Depth 5 | Add-Content -LiteralPath (Join-Path $out 'commands.jsonl') -Encoding utf8
        if ($code -ne 0) { throw "失败 $($step.Key)，exit=$code，见 $file" }
    }
    Write-Output "命令执行完毕，待核对断言、跳过项及覆盖范围。日志目录 $out"
}
```

使用独立终端是为了让临时环境变量变更止于该终端。自定义 Cargo 目录时，保持构建目录与目标 exe 一致，并在单独验证流程里显式记录。退出码或日志文件缺失，一律按未验证处理。

**怎样判卷**

| 检查 | 需要人工或程序再确认的内容 |
|---|---|
| 构建与新鲜度 | Core 构建成功、可执行文件存在且摘要正确。Rust 测试可能更新同一路径，因此模板在其后重建。`npm run build:web` 真实执行 TS 和 Vite。 |
| Rust | 逐套查看 `test result`。失败为 0；列出 ignored 的名称、原因和影响。不要把 `--lib` 的结果与包含它的工作区总数相加。 |
| Node | `fail=0`、`cancelled=0`、实际命中目标测试且用例数大于 0。逐条检查 skipped 和 todo，不把选中 0 项、只验证 setup 或超时记为通过。 |
| UI | `test:ui` 由多个脚本串联，首个失败会中止后续脚本。按当时 `package.json` 核对脚本数、终点和必经断言，保存 `test-output/ui-validation.json`、`ui-render-stability.json` 等本轮产物。PASS 行数与脚本数分开写。 |
| 工程与发行 | `test:guards` 校验路由、suite 注册、工具链和阶段契约。`test:baseline` 的历史清单不能替代本次源码摘要。`test:release` 有跳过时记录具体安装物缺口。 |
| 变更范围 | 执行 `git diff --check` 和 `git diff --cached --check`，另看未跟踪文件。遇 CRLF 告警先核实原行尾，保留原风格。不要用全仓格式化混淆变更。 |

### 8.3 失败时的分流

- **旧核心或旧前端**　去掉旧 `ON_CORE_BIN`，检查当前路径、源码更新时间和构建日志后重建。若用对照版，独立命名并分别核验 SHA-256。在 Windows 上避免同时更新运行中的 exe。
- **Windows 文件忙、EPERM 或 DLL 初始化失败**　先收集具体错误、路径和运行阶段，确认本轮自建进程与句柄已退出。降低编译并发，如 `cargo test --locked --workspace -j 1 --no-fail-fast`。临时链接权限不足时只在已允许的环境复跑该检查。不能改弱删除边界或终止无关进程。
- **接口或数据库故障**　对照 HTTP 状态、job、step、事件和实际业务行。用同一夹具单独运行，再复跑同组，检查污染和竞态。保留第一次失败日志，重试成功只表示该次通过。
- **媒体失败**　分别检查输入、语音请求数、解码器、编码器、字幕和落盘摘要。仅能生成分镜包时不能写成可播放 MP4 已通过。
- **环境或授权缺失**　写明缺哪个样本、平台、预算、可执行文件或产品决策。保留下一命令与能在本地验证的部分。不要自行提交或推送 Git、发布、调用真实服务或发送资料。

<a id="pi-9"></a>

## 9. 回执、台账与下一轮恢复

### 9.1 给每条验收条件留一条证据

正式输出沿用 `agent-handoff/verification/gates-YYYYMMDD/<ticket-or-batch>/`。用唯一目录保存经脱敏的命令日志、逐项结果和摘要。`test-output/` 适合中间产物，可能被后续运行覆盖。不能只给一个退出码、百分比或截图。

**最小回执样例**　这是下一张票的填写模板，含空值的记录不能标为已通过。保留现有回执读取方式，新增字段可以放进独立的验收附件。

```json
{
  "ticket": "R3-T14",
  "evaluation_ids": ["R3-E14"],
  "issue_ids": ["R3-I14"],
  "status": "in_progress",
  "head_base": null,
  "changes_uncommitted": true,
  "source_sha256": {},
  "input_sha256": {},
  "core_sha256": null,
  "environment": {
    "os": null,
    "node": null,
    "rust": null,
    "electron": null,
    "schema": 52,
    "bundle_max": 22
  },
  "criteria": [
    {
      "requirement": "定位可回到同一版原件",
      "case_id": "table-continuation-01",
      "scope": "temporary_workspace",
      "expected": "第二页 900 ms 的定位位于 Gamma 行",
      "observed": null,
      "red": null,
      "green": null,
      "verdict": "not_run",
      "reason": "示例，尚未执行"
    }
  ],
  "commands": [],
  "not_run": ["独立人工复核"],
  "rollback": null,
  "next_command": "node --test tests/doc-blocks.test.mjs"
}
```

每个 `commands[]` 至少写入实际 argv、cwd、时间、平台、退出码、断言结论、通过/失败/跳过数、仓库相对日志路径 `evidence` 和日志 `sha256`。附上所用 core 与输入原件的 SHA-256。记录源码摘要时包括新增未跟踪文件，尤其是新子模块。不要把全部环境变量或供应商凭据写入回执。

**证据分层**

| 证据 | 可以说明 | 仍缺什么 |
|---|---|---|
| 源码或 SQL 投影 | 找到可达路径或错误窗口 | 生产路由、真实执行与实际竞争 |
| 真实本地 Core + 临时 SQLite + 模拟服务 | 请求范围、计数、事务与确定性结果 | 真实模型语义能力、真实供应商账单 |
| Electron 操作 | 确定平台和窗口条件下的用户路径 | 其他平台、安装升级、长期体验 |
| 固定语料测量 | 指定输入、机器和版本上的表现 | 真实资料分布和独立人工评测 |
| 真实模型或实际安装物 | 已授权、已执行场景的实测结果 | 其他型号、版本、平台和未跑条件 |

### 9.2 核查接手时收到的原始回执

下方片段只核查本手册引用的 M2 Studio 历史回执，包括 144 个受记录文件、14 份运行日志与三档各两份基准 JSON。首次接手时运行。后续源码变化会导致历史源码比对不同，应记录差异并建立新回执。不要改老哈希去消除提示。历史摘要只覆盖清单所列文件。

```powershell
@'
from pathlib import Path
from hashlib import sha256
import json
gate = Path("agent-handoff/verification/gates-20261214/m2-studio/gate-20261214-m2-studio.json")
data = json.loads(gate.read_bytes())
files = data["source_sha256"]
artifacts = list(data["commands"])
for item in data["benchmarks"]:
    artifacts.extend([item["trials"], item["confirmation"]])
def matches(path, expected):
    p = Path(path)
    return p.is_file() and sha256(p.read_bytes()).hexdigest() == expected.lower()
bad_logs = [r["evidence"] for r in artifacts if not matches(r["evidence"], r["sha256"])]
changed = [path for path,h in files.items() if not matches(path,h)]
print("源码项", len(files), "证据项", len(artifacts))
print("旧源码与工作树差异", changed)
print("缺失或摘要错误的历史证据", bad_logs)
if bad_logs or len(files) != 144 or len(data["commands"]) != 14 or len(artifacts) != 20:
    raise SystemExit(1)
'@ | python -
if ($LASTEXITCODE -ne 0) { throw '历史回执不完整，先定位缺失文件或摘要差异' }
```

### 9.3 票的关闭条件

1. **逐项判定**。每一项标 PASS、FAIL、BLOCKED 或 NOT RUN，写清输入、预期、实际与证据。失败、缺失和没运行不能归入通过。真实资源没有授权时只关闭明确完成的本地子范围，整票仍须符合原 `acceptance_criteria`。
2. **同步任务卡**。`review/development_backlog.json` 的 `tasks[].status` 只用 `planned`、`in_progress`、`blocked`、`verified`。`STATE.json.tickets[]` 用相同状态和任务 ID，`receipt` 指向实际回执文件。若声称 verified，先验证所有依赖与每条验收证据。
3. **同步关联项**。`review/issue_register.json` 只用 open、closed。问题的所有所属任务都已 verified 才可关闭。I14 同时属于 T14、T15、T23，不能随 T14 单独关闭。I16 对应 T16、T17、T20。I17 对应 T18、T19、T20。I18 涉及多张扩展票。若原任务已验收但发现同一问题复现，先保留旧回执，再据反例更新受影响的状态。核对 `evaluation_plan.json` 的案例与实际执行回执，不能把旧计划字段批量标成通过。
4. **同步断点**。`STATE.json.current_ticket` 包含 `checkpoint.ticket`；`checkpoint.receipt` 与该票的 `tickets[].receipt` 一致。`checkpoint.next_ticket` 指向可继续的未关闭任务，`next_action` 包含该票号，`next_command` 能在仓库根目录执行。当前票未结束时可以原票续做。全部收口后按实际状态清空下一票，不设置虚构任务。
5. **追加回执索引**。`STATE.json.runs[]` 按命令逐项追加 `ticket`、`command`、`platform`、`exit_code`、`status`、`assertion`、`evidence`。组合执行另列 `batch`，保留真实运行边界。不要删除失败历史。没有运行的命令不能写退出码 0。
6. **下一位可复现**。在 [WORKLOG.md](WORKLOG.md) 追加下方记录。接口变化同步 `docs/contract.md`，模块变化同步 `docs/architecture-and-migration.md`。最后执行两条台账检查并逐链接验证路径、摘要、退出码、异常和未跑项。

```text
日期 / 票号 / 所属问题 / 验收编号
用户可以完成的新动作
改动前的反例、命令、退出码、失败位置
改动后断言、实际观测、对应日志与摘要
改动文件、模块归属、并行合并点与关键决定
全量门禁各自的退出码、通过数、跳过数与原因
真实模型、平台、安装物、人工质量的已测范围与 Not Run
旧数据兼容、迁移故障处理、回退方法
仍有风险、下一票、下一条可执行命令、正式回执路径
```

### 9.4 交付前最后五问

- 从用户实际操作入口走到保存、关闭、重开、引用、导出，哪些步骤真的执行过？
- 把输入换成错误版本、另一本资料、重复提交、预算不足或故障注入时，系统在哪一步拒绝？有无已经发出的请求或残留数据？
- 哪些结论是本机确定性回归，哪些仍需人工、真实模型或目标平台？
- 另一位 Pi 只读 `checkpoint`、当前任务和回执，能否用同一工作树复现？引用的关键文件是否仍未跟踪、只存在于当前机器或已被覆盖？
- 是否只改了本次授权范围，且未用新队列、旧 ZIP 或未核对的状态替代当前事实？

交给用户时先给可见成果和关键实测，再列尚未解决的风险、回执和下一步。**本手册本身不会启动 Pi、自动续跑、提交代码或变更任务完成状态。**
