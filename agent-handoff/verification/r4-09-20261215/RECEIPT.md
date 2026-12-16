# R4-T09 / R3-T12 · R3-T31 回执 · 检索成本拆分与真实耗时

- 日期：2026-12-15
- 增量：R4-T09 · 指标：Q21、Q25
- 平台：Windows x64 · Node v26.13.1 · 本机模拟 provider，无真实外发
- 核心 SHA256（修后）：`417d811dc8853d7ca814c48347d267947b429594330ff6f7a995a2c8dc38f4dd`

## 1. 交付

| 文件 | 内容 |
|---|---|
| `crates/notebook-core/src/retrieval/stats.rs`（新） | `SearchTrace` + `StageSpan`，`TRACE_REV=1`：顺序阶段单调累加；`unaccounted_us` 显式报告未归属时间；并行分支只进 `coverage` 行数，不计时；若阶段相加超过总时长则 `overcounted=true` 而不是隐藏。含 4 条 Rust 单测 |
| `crates/notebook-core/src/library_search.rs` | explain 回执新增 `trace`：`rev/scope/mode/rows/bytes/sql_steps/wait_us/ready/stages/accounted_us/total_us/unaccounted_us/overcounted/coverage`。阶段复用既有互斥计时（read/sparse/dense/fuse/page），`wait_us` 为进入读取前等待。只在显式 `explain` 时输出，不落库、不带查询正文 |
| `tests/r4-09.test.mjs`（新，已注册 `test:integration`） | 4 条回归（下节） |

## 2. RED → GREEN

- RED（修前核心 `fa6e2245…`，功能不存在）：`tests/r4-09.test.mjs` **0/4**，首个断言 `explain answers carry a trace` 失败（`RED-r4-09-tests.log`）。
- GREEN（核心 `417d811d…`）：**4/4**（`GREEN-r4-09-tests.log`）：
  1. `accounted_us == Σstages`、`unaccounted_us == max(total-accounted,0)`、`overcounted=false`、`rows==rows_read.read_total`、`sql_steps==sql.statement_runs`、`scope/mode/ready/coverage` 齐备；
  2. `explain:false` 无 `receipt`，开启后排名逐字节不变（质量基线不变）；
  3. 一次失败轮（非法 mode → 400）不丢失下一次 trace；
  4. 冷/热检索均可复算；`mode:'vector'` 的 dense 分支只报 `coverage.dense_rows`，不重复计时。
- Rust 单测：`cargo test -p open-notebook-core --lib retrieval::stats` **4/4**（顺序不相加覆盖、并行分支只计信封、重叠被标记、缺失阶段如实报告）。
- 既有回归：`library-search` + `library-index` **20/20**（小库精确一致）。

## 3. 性能记录（交替 5 轮，同一热索引）

`perf-trace-overhead.mjs` → `perf-trace-overhead.json`：`explain:false` 中位 **3.71 ms**，`explain:true` 中位 **3.68 ms**，差 **-0.03 ms**（噪声内）。插桩只复用既有计时并构造 JSON，不新增 I/O；详细计时仅在 explain 请求上产生。

## 4. Not Run / 后续

- **导入分段时间（accept/parse/chunk/write/enqueue/commit）**：本票未在 `source_imports.rs` 落地（该路径的提交函数耦合度高，易插桩失真）；与 R3-T16 回执中的同一 Not Run 一致。检索侧的解析/切片/去重/提交阶段已在 lexical 回执中以计数形式保留（`maintenance_rows`、`committed_batches`、`scored_from_index`），时间拆分留作独立增量。
- 1 万/10 万多作用域冷暖与回放：沿用 `tests/eval/lexical-bench.mjs` 与 R3-T12/T31 既有基线（本机规模实测已录），本票不改其口径。
- 真实模型、安装包、跨平台：Not Run。

## 5. 兼容与回滚

- 新字段只出现在 explain 回执；默认回执不变；无 schema/bundle 变化。回滚=还原 `library_search.rs`、`retrieval.rs` 的两处声明并删除 `stats.rs` 与新测试。
