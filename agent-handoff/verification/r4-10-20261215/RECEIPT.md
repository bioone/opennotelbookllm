# R4-T10 回执 · 范围内先排名再取原文

- 日期：2026-12-15 · Windows x64 · 应用 0.1.0 · SQLite v53 · bundle v22
- R3 关联：R3-T12 / R3-T31 / R3-T11 · R4：R4-T10 · 评测：Q21、Q25
- 前置已完成：R4-T09（explain receipt 的 `trace`，本票保留）、R4-T02（身份）
- 源码摘要：见 `source-hashes.txt`。构建：`CARGO_BUILD_JOBS=3 cargo build --locked -p open-notebook-core`
  （并行代理占用默认 `target/debug/*.exe` 时使用 `CARGO_TARGET_DIR=target/r4-10` + `ON_CORE_BIN`；
  默认 target 最后也已构建成功并复跑焦点套件 33/33）。

## 1　改动

| 文件 | 改动 |
|---|---|
| `crates/notebook-core/src/library_search/lexical.rs` | 就绪索引路径改为“先排再取”：读 postings 的 tf/docs、`lexical_documents` 的长度、`owner_stats` 的 N/总长；`Precomputed`+`bm25_precomputed` 给出与穷举逐位相同的分数；`TopK` 只保留 `offset+limit` 条记录；仅对页内 source 批次取正文。命中的笔记/洞见按段落重切（其索引行是记录级）。scope 统计去重。显式 `index_state`（ready/building/pending/cancelled/failed/unavailable）。词频数组长度/正数校验，异常回退穷举并标脏。 |
| `crates/notebook-core/src/library_search.rs` | `Candidates` 增加 `Prepared`（已分组页 + 记录总数 + 计分段落数）；`page` 拆为 `grouped`/`render`/`hit` 以便索引路径只水合所需页正文；receipt/coverage 使用 `scored_from_index` 与新候选数。 |
| `crates/notebook-core/src/retrieval/owner_stats.rs`（填充） | `OwnerStats{generation,n,sum_len,records}`；按 (kind, owner) 的 scope 聚合；`invalidate_batch`。 |
| `crates/notebook-core/src/retrieval/topk.rs`（填充） | 稳定有界堆 `TopK{key,score,tie}`：score 降序、kind/记录 id 升序；单元测试对照全排序。 |
| `crates/notebook-core/src/retrieval/lexical_index/schema.rs` | 可丢弃缓存表 `owner_stats(kind,owner_id,generation,records,passages,tokens)`，与 postings 同事务由 `lexical_documents` insert/update/delete 触发器维护；`available()` 要求 20 个对象（旧缓存自动整体重建）。 |
| `crates/notebook-core/src/retrieval/lexical_index.rs` | 删除每次查询全表求和的 `stats_sql`；`scope()` 注释更新。 |
| `apps/desktop/src/LibraryIndex.tsx` | 未就绪提示明确“检索使用原文扫描，结果仍为完整范围；后台批次可断点续建”；就绪与取消入口沿用。 |
| `tests/r4-10.test.mjs`（新） | 4 个真实 HTTP 断言：broad 只取页正文 + 与穷举逐位一致；一条无关笔记不关闭索引路径、不放大正文读取；跨本共享来源 scope 统计去重；索引未就绪显式降级且结果仍完整。 |

`index_rebuild.rs` 未改：可断点的分批重建本就存在，本票通过既有 `lexical_dirty` 队列对旧缓存渐进重建。

**DDL（仅可丢弃词法缓存，非产品迁移，未改 v53）**：

```sql
CREATE TABLE owner_stats(
    kind TEXT NOT NULL, owner_id TEXT NOT NULL, generation INTEGER NOT NULL,
    records INTEGER NOT NULL, passages INTEGER NOT NULL, tokens INTEGER NOT NULL,
    PRIMARY KEY(kind,owner_id)) WITHOUT ROWID;
```

`install()` 会 DROP/CREATE 该表；旧工作区首次打开/检索时 `available()` 判假，缓存整体重建并按 128 行批次断点续建，期间检索显式回退 `path:"scan"`。

## 2　RED（修前）

命令与退出码：
- `CARGO_BUILD_JOBS=3 cargo build --locked -p open-notebook-core` → 0（被其他代理进程锁定后重试；RED 采集用当时 `target/debug` 旧二进制并显式 `ON_CORE_BIN`，`mixed_search_probe.mjs` 自身要求 `scored_from_index=true` 才继续）
- `ON_CORE_BIN=target/debug/open-notebook-core.exe node …/mixed_search_probe.mjs` → 0（观察）
- 同二进制 `node --test --test-concurrency=1 tests/r4-10.test.mjs` → 1，4/4 失败

反例明细（`RED-mixed-search.json`，4,000 段，5 次中位）：
| 查询 | 中位 ms | rows_read | chunks | path | scored_from_index | doc_tokenize_us |
|---|---:|---:|---:|---|---|---:|
| 默认，加笔记前 | 50.3 | 4,000 | 4,000 | scope_scan | true | 0 |
| 指定同一批资料 | 200.4 | 4,000 | 4,000 | scope_scan | false | 150,417 |
| 默认，加笔记后 | 237.8 | 4,001 | 4,000 | scope_scan | false | 149,249 |
| 加笔记后仅资料 | 50.6 | 4,000 | 4,000 | scope_scan | true | 0 |

`RED-r4-10-test.log` 的失败断言：
1. `only the page bodies may be read, got 600 of 600`
2. `a note in scope must not disable indexed ranking`
3. `global: indexed ranking`（`scored_from_index` false）
4. 未就绪 receipt 缺 `index_state` 且 `scored_from_index` 为 undefined

## 3　GREEN（修后）

命令与退出码：
- `env -u ON_CORE_BIN -u ON_PROJECT_ROOT -u ELECTRON_RUN_AS_NODE node --test --test-concurrency=1 tests/r4-10.test.mjs tests/library-search.test.mjs tests/library-index.test.mjs tests/r4-09.test.mjs tests/context-routing.test.mjs` → **0（33/33）**
- `env -u ON_CORE_BIN … node …/mixed_search_probe.mjs` → **0**
- `cargo test --locked -p open-notebook-core --lib retrieval` → **0（18/18，含 topk/owner_stats 单元）**
- `node tests/eval/lexical-bench.mjs --size 10000 --cold-runs 1` → **0（marker_checks_passed）**
- `node tests/eval/lexical-bench.mjs --size 100000 --cold-runs 1` → **0（marker_checks_passed）**
- `node --test tests/migrations/workspace-v51.mjs tests/migrations/studio-ledger.mjs` → 0（新缓存表不破坏迁移回放）
- `npm run typecheck` → 0

反例对照（`GREEN-mixed-search-default-binary.json`；与 `GREEN-mixed-search.json` 同源一致）：
| 查询 | 中位 ms | rows_read | chunks | path | scored_from_index | doc_tokenize_us |
|---|---:|---:|---:|---|---|---:|
| 默认，加笔记前 | 24.3 | 10 | 10 | scope_scan | true | 0 |
| 指定同一批资料 | 23.6 | 10 | 10 | scope_scan | true | 0 |
| 默认，加笔记后 | 31.3 | 10 | 10 | scope_scan | true | 0 |
| 加笔记后仅资料 | 30.9 | 10 | 10 | scope_scan | true | 0 |

说明：broad（≥80% 命中）沿用历史 `path:"scope_scan"` 名称以不破坏既有契约（`tests/library-search.test.mjs:87`），但评分来自 postings（`scored_from_index:true`、`doc_tokenize_us=0`），正文只取页内 10 条。`offset` 超出命中数时 `rows_read.chunks=0`。

## 4　分档预算 vs 15 章

单次冷启（各规模 1 次新工作区），热查 12 样本、高频 3 样本，Windows debug 构建、共享机器、未锁频：

| 指标 | 1 万实测 | 1 万档 | 10 万实测 | 10 万档 | 100 万档 |
|---|---:|---:|---:|---:|---:|
| 导入总时长中位 | 1,557 ms | ≤2 s ✅ | 27,185 ms | ≤20 s ❌ | ≤240 s |
| 首次完整精确查询中位 | 178 ms | ≤0.3 s ✅ | 1,802 ms | ≤1.5 s ❌ | ≤8 s |
| 索引就绪中位 | 1,554 ms | ≤2 s ✅ | 23,756 ms | ≤20 s ❌ | ≤240 s |
| 已就绪全库精确 P95 | 7.6 ms | ≤40 ms ✅ | 92.4 ms | ≤80 ms ❌ | ≤180 ms |
| 全库高频 P95 | 100.1 ms | ≤120 ms ✅ | 1,205 ms | ≤400 ms ❌ | ≤1,500 ms |
| 选 5% 高频 P95 | 22.3 ms | ≤70 ms ✅ | 223 ms | ≤160 ms ❌ | ≤400 ms |
| 词法增量峰值 RSS | Not Run | ≤128 MiB | Not Run | ≤384 MiB | ≤1 GiB |

- 质量不变：合成双语判定 25 记录/50 片段/100 问题 Top1 98、Top5 100、MRR@5 0.9867，与 15 章历史一致。
- 与历史 10 万收据（Linux dev）比：全库高频 2,334 → 1,205 ms；选 5% 高频 282 → 223 ms；首查 3,866 → 1,818 ms；正文读取 10,000 → 3 行。
- 10 万档未过线为真实缺口，按卡片“通过才默认启用”保持新路径只在就绪索引路径内生效、无可关闭开关；未放宽任何阈值。
- 先排再取已把 4,000/10 万宽查询的正文读取降为页大小；选库高频的剩余耗时集中在 postings 解析（每词 10 万号），全库高频集中在 10 万条 tf/长度矩阵构建。详见 `GREEN-lexical-bench-*.json` 的 `elapsed_us`。

## 5　明确降级与索引状态

- 就绪：`lexical.path=scope_scan|postings`、`index_state:"ready"`、`scored_from_index:true`。
- 未就绪：`path:"scan"`、`fallback`（`background_build|maintenance_cancelled|pending_changes|index_unavailable|maintenance_failed`）、`index_state`（`building|cancelled|pending|unavailable|failed`）、`scored_from_index:false`，结果仍为完整 scope 穷举（`tests/r4-10.test.mjs` 第 4 例对照穷举）。
- 词频数组损坏：当次回退穷举、对应 batch 标脏，下次维护重切。

## 6　兼容 / 回退

- 无产品 schema 迁移，无 v53 变更；`owner_stats` 属于随 postings 一起 DROP/CREATE/重建的可丢弃缓存（`lexical_index::install`）。
- 旧格式 2 缓存缺该表即整体重建；已提交行按 128 行事务保留、崩溃后从 `lexical_dirty` 续建（既有 `an interrupted background build resumes from its checkpoint` 套件通过）。
- 回退：删表/回旧二进制都会走穷举 `path:"scan"`；不涉及权威数据。

## 7　Not Run

- 未跑完整 §8.2 全量门禁（按要求只跑焦点套件与专项）。
- 1M 规模、RSS 峰值、真人查询、真实模型、安装包与跨平台。
- UI 套件未跑：`node tests/ui-library-lexical.mjs` 需先 `npm run build:web`，由集成者执行；本票只改面板提示文案，未动既有可访问名/字段。
- `tests/r4-10.test.mjs` 未注册进 `package.json`（按要求不修改），由集成者登记到集成套件。

## 8　剩余风险

- 10 万档的全库/选库高频与首查/就绪仍超建议目标（debug、Windows、共享机器）；release 构建与独占机器需复测。
- hybrid/vector 仍按卡片“初期保持旧实现”读取全范围正文（`hybrid` rows_read 8,002），文本路径已修复。
- note/insight 命中集按记录重切正文，规模由命中数而非整库决定；极大命中集仍需批处理。
- `owner_stats` 与文档由同一事务触发器维护；无低成本“影子核对”，但 `available()` 拒绝任何不完整缓存。
