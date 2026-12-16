# R4-T03 回执：给报告的每个主张核证

- 日期：2026-12-15 · Windows · 工作树 HEAD `23b627f218cfa12c9ba1558a7d4b48c57f301f16`（改动未提交）
- 票号：R4-T03（关联 R3-T02、R3-T06、R3-T16）
- 评测：Q01、Q02、Q03
- 范围：普通报告生成（真实 HTTP + 临时 SQLite + 本地 mock provider）。播客/用量线（R4-T01/T07）未改动。
- 结论：**本工作线 GREEN**。联合反例脚本 `--enforce` 退出 0；`noContradictionSupport`、`noSilentTruncation` 均由 false 变 true。定向 7 套 80/80 通过，附带 4 套 31/31 通过，`--lib` 单元 327/327，`npm run typecheck` 退出 0。

## 1. 修改文件（所有权内，未触碰其他工作线）

| 文件 | SHA-256 | 说明 |
|---|---|---|
| `crates/notebook-core/src/artifacts.rs` | `029ac8930a972b9794441e50150d60713d13c71b9e197e893ff68ba644ec170a` | 接入新子模块；`parse_generated` 逐主张定状态；详情读取时补 `claim_checks` 与 `missing_limits`；旧 `parse_legacy_references` 改为只读书目区 |
| `crates/notebook-core/src/artifacts/section_parser.rs`（新） | `f20e813dd68b134bf4f9d327d89bdcbb2985c2dddf2e567a45ff32f79f1743d9` | 正文与末尾书目分区：`来源：`/`## 引用来源` 起书目，遇下一个 `## ` 标题回到正文 |
| `crates/notebook-core/src/artifacts/claim_gate.rs`（新） | `cda487f64fbb4885e43b7dbff0414779b9ac49c5836d96b2459266ac9d8d5bf4` | 逐句/分段配对引用与测量，报告 `citation_resolved`/`span_present`/`fact_supported`；`missing_limits`；含 4 个单元测试 |
| `apps/desktop/src/ArtifactEditor.tsx` | `29ad43af0c3e1090eed406d83a111ca49e257e7ce7cdcb27e2997d47956377e1` | 最小 UI：待核对主张展开显示原句与原因；来源中未写入报告的限定显示告警条 |
| `tests/r4-03.test.mjs`（新） | `20977873f933d14da56f13b1c40316c9cb9ab6580743ae228d18ba15ad054e0d` | 4 条生产 HTTP 回归（未注册 package.json，由集成者处理） |

设计决定：不改数据库迁移，不改 `ArtifactSection` 结构（避免破坏 `reuse.rs` 等非本工作线文件的构造点）。`claim_checks`/`missing_limits` 在读取版本详情时按现存 `sections_json` + `artifact_evidence` **只读计算**（用户方法允许 “compute on read”），不写回历史版本；`status` 仅在生成时按同一闸门落库，旧版本只降不升（`supported` → `needs_review`，不改历史为已验证）。事实核验复用 `crate::grounded_reply::verify_report_block`（单位/量纲/比较符同一实现）；`claim_gate` 内的测量跨度为报告用副本，仅用于定位与 `span_present` 展示。

## 2. RED（改动前）

| 命令 | 退出码 | 证据 | 观察 |
|---|---|---|---|
| `env -u ON_CORE_BIN -u ON_PROJECT_ROOT -u ELECTRON_RUN_AS_NODE -u ON_JOB_CONCURRENCY node agent-handoff/history/r4-20261215/R4/verification/report-podcast-probes.mjs --enforce` | 1 | `RED-report-podcast.json`（core `625c3123d078…`） | `report.sections` 只有 `结论`，`status:"supported"`，`body:"…98765 ms…"`；`noContradictionSupport:false`、`noSilentTruncation:false` |
| `ON_CORE_BIN=test-output/pi/perf-r3-candidate/core-candidate.exe node --test --test-concurrency=1 tests/r4-03.test.mjs` | 1 | `RED-tests-r4-03.log`、`RED-tests-r4-03.exit` | 4/4 失败；首个断言：`['结论']` 缺 `'局限'`（静默截断）；`missing_limits` 字段不存在 |

说明：首次运行新测试时被并发工作线的 `core-freshness` 竞争挡住（见 `RED-tests-r4-03-first-attempt-freshness-race.log`，**不作为缺陷 RED**）；随后改用 R4 接入时固定的旧核心 `625c3123…` 作明确旧版对照，得到上表的有效 RED。

## 3. GREEN（改动后）

同一构建（core SHA-256 `417d811dc8853d7ca814c48347d267947b429594330ff6f7a995a2c8dc38f4dd`，见 `GREEN-core-sha256`）：

| 命令 | 退出码 | 结果 | 证据 |
|---|---|---|---|
| `CARGO_BUILD_JOBS=3 cargo build --locked -p open-notebook-core` | 0 | 0 error（仅其他工作线既有 warning） | `/tmp` 构建日志未归档；以 core 摘要与后续运行证明 |
| `node agent-handoff/history/r4-20261215/R4/verification/report-podcast-probes.mjs --enforce`（去掉 `ON_*` 环境变量） | **0** | 全部 7 项 true：`noContradictionSupport:true`、`noSilentTruncation:true`，T01/T07 亦为 true | `GREEN-report-podcast.json`、`GREEN-report-podcast.exit` |
| `node --test --test-concurrency=1 tests/r4-03.test.mjs tests/artifacts.test.mjs tests/claim-outcome.test.mjs tests/research-reports.test.mjs tests/eval/score-claims.test.mjs tests/citation-locator.test.mjs tests/figure-citation.test.mjs` | 0 | 80/80，fail 0，skipped 0 | `GREEN-focused-tests.log` |
| 附带：`node --test --test-concurrency=1 tests/artifact-export.test.mjs tests/artifact-dependencies.test.mjs tests/portable-copy.test.mjs tests/job-notifications.test.mjs` | 0 | 31/31，fail 0 | `GREEN-artifact-suites.log` |
| `cargo test --locked -p open-notebook-core --lib` | 0 | 327/327，fail 0（含 `claim_gate`/`section_parser` 新单测） | `GREEN-cargo-lib-tests.log` |
| `npm run typecheck` | 0 | `tsc --noEmit` 通过 | `GREEN-typecheck.log` |

关键字段（GREEN 联合脚本）：

```json
"report.sections": [
  {"heading":"结论","body":"本实验测得延迟 98765 ms。[1] 所有设备均满足此标准。","status":"needs_review","links":1},
  {"heading":"局限","body":"只测了一台设备，不能外推。[1]","status":"supported","links":1}
]
"proposedChecks": {"control":true,"preRevoked":true,"duringDispatch":true,"duringPublish":true,
                   "noContradictionSupport":true,"noSilentTruncation":true,"outputBound":true}
```

## 4. 逐条验收

| 验收（R4 acceptance） | 用例 | 预期 → 实际 | 判定 |
|---|---|---|---|
| 错误不能标 checked，局限完整，原文不丢 | `r4-03` ① | `98765 ms` 节不得 `supported` → `needs_review`；正文原句保留；`## 局限` 可见 | PASS |
| 正例成立：42 ms 对正确对象可定位 | `r4-03` ② | 节 `supported`；`citation_resolved/span_present/fact_supported` 均 true；`resolve` 返回 `current_text_match` 且内容含 `42 ms` | PASS |
| 反例被阻止或明确降级：合法 [1] 旁错误数或无条件外推 | `r4-03` ① | `citation_resolved:true` 但 `fact_supported:false`；`所有设备` 对 `不能外推` 来源降级 | PASS |
| 编号可解析、引句存在、事实受支持分别报告 | `r4-03` ①④ | 三布尔独立；`missing_limits` 在报告漏掉限定时列出原句 | PASS |
| 单元：来源独立行、±和否定断言 | `claim_gate`/`section_parser` 单测 + `grounded_reply` 既有 ±/比较符测试 | `来源：` 独立行分区；换算 `0.042 s` 与 `42 ms` 事实等价而字数跨度不同报 | PASS |
| 集成：真实报告入口回放 42 与 98765，重开导出 | `artifacts.test.mjs`（导入/导出/回读）、`r4-03` ④ | 旧 Markdown 重开仍有 `局限`；导出/往返 60 项全绿 | PASS |
| 操作（UI）：点数字、查看图注和局限 | 见 Not Run | 编辑器新增黄标展开原句/原因与漏限定告警条；`tsc` 通过 | 部分 |
| 性能：千条主张时延，禁止逐句模型调用 | 见 Not Run | 闸门为纯本地串行分析，每次详情读取 O(主张数×引用数)，零模型调用 | 部分 |

## 5. Not Run 与剩余风险

- **Not Run（未获授权/超出本工作线）**：`test:ui` 真实 Electron 操作验证（点黄标看原句）；千条主张基准；真实付费模型；安装包与跨平台；`package.json` 测试注册；DB 迁移 `pla_claim`（本票不需要）。
- 残余风险：
  1. `claim_gate` 的测量跨度正则是 `grounded_reply/measurements.rs` 的副本（该模块对 `artifacts` 私有），若 T02 后续修改单位表可能漂移；事实判定仍走共享实现，漂移只影响跨度报告。
  2. 无条件/否定启发式为确定性词表（`所有/全部/均满足…` 对 `不能外推…`），可能对边界措辞保守降级（宁降不升）；未做语义等价判断。
  3. 详情读取现在每次计算主张校验；千条级报告应做一次时延测量（上述 Not Run）。
  4. 旧版本涨 `claim_checks` 仅只读计算；其落库 `status` 不升级，若旧版本错数原为 `supported`，界面会降为 `needs_review` 但不改库。

## 6. 回滚

- 回滚本工作线：还原上表的 4 个生产文件 + 删除 2 个新子模块与测试文件即可，不涉及数据库、bundle 版本或迁移；旧版本 `sections_json` 无需回填，读取逻辑自动回退（`claim_checks` 消失，`status` 照旧）。
- 无 schema/bundle 变化；`ArtifactSection` 结构未变，import/export/bundle v21–22 兼容性未动。

## 7. 集成者待接线

1. 在 `package.json` 的 `test:integration` 注册 `tests/r4-03.test.mjs`（本工作线按要求未注册）。
2. `reuse.rs::parse_regenerated` 的局部重做目前仍自行置 `supported`；读取详情时会按新闸门降级，但建议把 `claim_gate::gate_section` 接进发布事务，与整篇生成共用（该文件不在本工作线所有权内）。
3. UI 测试：新增 Electron 用例覆盖 `data-testid="claim-checks-…"` 展开与 `data-testid="missing-limits"` 告警（`ui-artifact-history.mjs` 附近）。
4. 若后续把 `claim_checks` 持久化到版本侧（`pla_claim`），需要集成者统一分迁移号；当前实现无迁移。
5. `grounded_reply.rs` 可后续 `pub(crate) use` 报告级检查入口，消除 `MEASURE` 副本。

## 8. 证据目录

`agent-handoff/verification/r4-03-20261215/`：`RED-report-podcast.{json,exit}`、`RED-tests-r4-03.{log,exit}`、`RED-tests-r4-03-first-attempt-freshness-race.log`、`GREEN-report-podcast.{json,exit}`、`GREEN-focused-tests.log`、`GREEN-artifact-suites.log`、`GREEN-cargo-lib-tests.log`、`GREEN-typecheck.log`、`GREEN-core-sha256`。
