# R4-T13 · 可回退的文章规格与离线阅读器 · 回执

2026-12-15 · Windows · Node v26.13.1 · rustc/cargo 1.100.1 · core binary `d5ddea744b4f1ff8276b4c816faf12d866b6f4f608dbdc23a4f456dd6104f5bf`（`target/debug/open-notebook-core.exe`；最后一次构建包含本票全部改动，期间检索线的 `library_search/lexical.rs` 并发修复一并在内，本票文件哈希见 `hashes.txt`）

## 1　范围与文件

| 文件 | 变化 |
|---|---|
| `crates/notebook-core/src/articles/spec.rs` | 填充：ArticleSpec/v1 投影（claims/evidence/blocks）、`levels[brief,core,deep]`、限制检查、未知组件/孤立 claim/缺 caveat 校验、受限预览 |
| `crates/notebook-core/src/articles/export.rs` | 填充：固定修订的离线静态 HTML 渲染（CSP `default-src 'none'`、无脚本/外联）、受限预览同渲染器、打印样式、claim/evidence 锚点 |
| `crates/notebook-core/src/articles.rs` | `spec`/`export` 提为 `pub(crate)`；路由仍在 `artifacts.rs` 注册，未动 `lib.rs`/`api.rs` |
| `crates/notebook-core/src/artifacts.rs` | 增加只读路由：`GET /api/artifacts/{id}/article`、`GET /api/artifacts/{id}/revisions/{revision_id}/article`、同两处的 `article-export`、`POST .../article/preview` |
| `crates/notebook-core/src/interactive.rs` | 仅可见性：`read_series`/`chart_matches_series`/`chart_svg`/`RenderSeries` 提为 `pub(crate)`，供图表组件共用 R4-T06 解析与几何 |
| `apps/desktop/src/articles/Reader.tsx` | 新增：原生组件阅读器（raw JSON，无 HTML/MDX/脚本/IPC），`aria-pressed` 深度切换、`<details>` 折叠、claim→evidence 回跳、离线导出、打印 |
| `apps/desktop/src/VersionPassage.tsx` | 增量参数 `passage`（原文快照）；既有 `resolution` 分支不变 |
| `apps/desktop/src/ArtifactEditor.tsx` | 报告路径接入 `useReportPlanInputs`/`ReportPlanInputs`/`ReportPlanPreview`→`plan_digest`；作品页新增「学习阅读」入口挂载 Reader；非报告类型请求体不变 |
| `apps/desktop/src/InteractivePreview.tsx` | 未改（按计划复用 R4-T06/R3-T25 已有预览与导出） |
| `tests/r4-13.test.mjs` | 新增 5 条生产 HTTP 用例 |

无迁移。未改 `artifacts/claim_gate.rs`、`section_parser.rs`、`reuse.rs`、`reports/*`、`retrieval/*`、`api.rs`、`lib.rs`、`package.json`、`STATE/WORKLOG` 或他人测试文件。

## 2　RED（修前）

```bash
CARGO_BUILD_JOBS=3 cargo build --locked -p open-notebook-core      # exit 0（45.05s）
env -u ON_CORE_BIN -u ON_PROJECT_ROOT -u ELECTRON_RUN_AS_NODE \
  node --test --test-concurrency=1 tests/r4-13.test.mjs            # exit 1
```

`RED.txt`：4/4 失败。首条断言 `GET …/revisions/{id}/article` 抛出
`Error: 接口不存在或已删除 (status: 404, code: not_found)`（`core-process.cjs:94`，`tests/r4-13.test.mjs:115`）。
当时的缺口：`articles.rs` 只有 `mod export; mod spec;` 桩，既无 ArticleSpec/v1 端点，也没有把同一 claim 集绑定到 brief/core/deep。

## 3　GREEN（修后）与三档一致性证据

```bash
CARGO_BUILD_JOBS=3 cargo build --locked -p open-notebook-core      # exit 0
npm run typecheck                                                  # exit 0（typecheck.txt）
env -u ON_CORE_BIN -u ON_PROJECT_ROOT -u ELECTRON_RUN_AS_NODE \
  node --test --test-concurrency=1 \
  tests/r4-13.test.mjs tests/r4-06.test.mjs tests/interactive-artifacts.test.mjs \
  tests/data-analysis.test.mjs tests/r4-12.test.mjs tests/r4-scenario.test.mjs \
  tests/artifact-export.test.mjs                                   # exit 0，26/26 通过（GREEN-focused.txt）
env … node --test --test-concurrency=1 tests/r4-13.test.mjs        # exit 0，5/5（GREEN-r4-13.txt）
```

哈希与二进制摘要见 `hashes.txt`；期间检索线在 `library_search/lexical.rs` 有一处并发编译错误（非本票文件），按规则等待 30s 重试后构建通过，未修改该文件。

`tests/r4-13.test.mjs` 在真实 HTTP 路径证明：

1. **必需事实三档一致**：`brief`/`core`/`deep` 三次 `GET article` 的 `claims`/`evidence` 逐字节相同；三份 `article-export` 里 `data-claim-id` 顺序相同、每条 `statement`+`qualification` 在 HTML 文本中出现；`levels.brief ⊆ levels.core ⊆ levels.deep`，图表只在 core/deep。
2. **离线可读、自动外联 0**：导出为自包含 HTML，CSP 逐字 `default-src 'none'; style-src 'unsafe-inline'`，无 `<script>`/`fetch(`/`require(`/`window.electron`/`<iframe|<img|src=`/`http(s)://`；生成 article 与导出期间 fixture provider 调用数前后相等；同一修订两次导出字节相同（固定修订打印核对基础，页面含 `@media print`）。
3. **合法图表含原表及出处**：`?chart_artifact_id=` 经 R4-T06 `series_v2` 校验后 `status=rendered`，`props.table` 与归档表逐点相同，`provenance.{artifactId,analysisId,inputDigest}` 与存档一致；导出含 `data-component-kind="chart"`、表格单元格与「输入摘要」；外来/不存在 id 返回 404。
4. **未知组件/孤立 claim/缺 caveat**：`POST …/article/preview` 中 `script` 组件降级为 prose 回退文本（`&lt;script&gt;` 仅作文本）、孤立 claim 引用与非法 foldDemo 预测器被拒绝、空 qualification 的主张降级且引用它的组件拒绝；HTML 无 `<script>`/IPC；合法 term/foldDemo 正常渲染且带「回到引用主张」。
5. **重启后锚点仍可达**：重启 core 后 `spec_digest`、`claims`、`anchors` 不变，`GET …/revisions/{number}/evidence/{evidenceId}/resolve` 返回快照正文（含 `42 ms`）。
6. **长文容量**：70 节合成报告触到 claim/block 上限，`claim_limit` 作为显式降级出现在 `validation.degradations`，已保留的 180 条 claim 全部进入 deep 导出；本机 `spec_ms=35`、`export_ms=49`（`GREEN-r4-13.txt`）。

## 4　关联与指标

| 关联 | 用法 |
|---|---|
| R3-T16 | 固定修订导出：article/export 均按 `revision_id` 定点，历史修订与当前修订互不覆盖 |
| R3-T21 | 成果库入口经 `ArtifactEditor` 的「学习阅读」打开 Reader，不新建成果库 |
| R3-T25 | 复用 `interactive.rs` 固定模板的严格 CSP 与转义；图表经 `chart_table_v1` 存档原表，预览无脚本 iframe 语义保持 |
| R3-T07/T08 | 限制/「不能外推」句进入 `qualification`；导出按修订固定、离线只读 |
| Q02 | 同一 claim/evidence 集在四读法（此处三档）中不变；证据版本随锚点保留 |
| Q06 | 术语/推导可展开并回到引用；深度切换不改变事实 |
| Q08 | 阅读与回退路径可操作（claim→evidence、导出、打印） |
| Q22 | 图表/表格/导出同源（R4-T06 series_v2 + 存档表），出处与输入摘要可查 |

## 5　Not Run 与残余风险

- 未跑 §8.2 全量门禁、未跑 Electron UI 套件（`ui-smoke`/`ui-artifact-history`/`ui-r4-scenario`）、未跑 `cargo test`；未跑真实模型/安装包/macOS/Linux。
- 200 块的完整打印/PDF 分页核对未做：契约上限先触发（claim 180/block 120），已按显式降级保留正文；浏览器打印只验证了静态布局与 `@media print` 存在。
- Reader 的 ChartFigure 仅在 series 合法时画 SVG；degraded 时只展示原表/回退文本（与导出策略一致）。
- `ArtifactEditor` 的报告生成未强制先确认计划：未预览或预览已失效时按既有行为不带 `plan_digest`，不会带过期指纹。
- 交付后若其他人改了 `interactive.rs` 的图表几何常量，`spec.rs` 的合法性判断与导出一并生效，测试需同改。

## 6　集成者接线（本票不能改的文件）

1. `apps/desktop/electron/policy.cjs` 增白名单（渲染进程目前会被主进程拒绝）：
   - `['GET', ^/api/artifacts/${ID}/article$]`、`['GET', ^/api/artifacts/${ID}/article-export$]`
   - `['GET', ^/api/artifacts/${ID}/revisions/${ID}/article$]`、`['GET', ^/api/artifacts/${ID}/revisions/${ID}/article-export$]`
   - `['POST', ^/api/artifacts/${ID}/revisions/${ID}/article/preview$]`
2. `package.json`：把 `tests/r4-13.test.mjs` 纳入集成套件（本票按要求未注册）。
3. `App.tsx`（可选）：Reader 已由 `ArtifactEditor` 挂载；若要独立路由，只需传 `artifactId`/`revisionId`。
4. `STATE.json`/`WORKLOG.md`：由集成者写 T13 进度；本票未动。
