# R3 诊断脚本（只读反例，不是验收测试）

来源：`notebook-review3-agent-package-2026-12-11.zip`（输入源码 SHA256
`66ef48d48c44127b765f653cc2b93b466d220cd77f9d569b0bb001e17048c0e0`）的
`evidence/contributions/`，于 2026-12-11 随 R3-T01 接入受控工作树。

**判据：脚本退出码 0 表示缺陷仍被观察到，不是修复通过。**
把每个反例改成正式回归时，应反转其断言（见 `../AGENT_START_HERE.md`）。

## 前置

- 已构建的核心二进制：`cargo build --locked -p open-notebook-core`
  （默认 `target/debug/open-notebook-core`）。
- Node ≥ 22（`node:sqlite` 需要）。
- 诊断只使用临时数据库与环回 fixture，不调用真实付费模型、不访问外网。

## 运行

```bash
export ON_PROJECT_ROOT="$PWD"
export ON_CORE_BIN="$PWD/target/debug/open-notebook-core"
export ON_REVIEW_OUTPUT="$PWD/test-output/r3-diagnostics"
mkdir -p "$ON_REVIEW_OUTPUT"

# 核心四例：引用借用 / gap 饥饿 / 同 URL 旧正文 / 发布非原子
node --test --test-concurrency=1 \
  agent-handoff/verification/r3-diagnostics-20261211/core/production_core_probes.mjs
```

`studio/probe-studio.mjs`、`studio/probe-studio-coverage.mjs`、
`references/eval_grader_probe.mjs` 的调用方式见各文件头部与
`core/core_audit.md`、`studio/studio_audit.md`、`references/findings.json`。

## 与评审包的差异

- `core/production_core_probes.mjs`：把 `DatabaseSync` 改为显式 `finally`
  关闭。评审包原版在 Windows 上会因清理钩子遇到 `EBUSY` 而在断言通过后
  仍标记失败并挂住进程；修复只影响诊断自身的收尾，不改变任何断言或
  缺陷判据（2026-12-11，Windows x64 + Node v26.13.1 复验：四例 exit 0）。
- 其余文件保持评审包原样；TAP 与 JSON 回执为评审时的原始记录。

## 各例对应的 R3 票

| 诊断 | 缺陷 | 修复票 |
|---|---|---|
| `CORE-NUMERIC-REF-UNION` | R3-I01 引用借用 | R3-T02 |
| `CORE-GAP-NO-HITS` | R3-I02 gap 饥饿 | R3-T04 |
| `CORE-CANDIDATE-SAME-URL-NEW-BODY` | R3-I03 旧正文 | R3-T05 |
| `CORE-REPORT-NONATOMIC-PUBLISH` | R3-I04 非原子发布 | R3-T06 |
| `offline_projections.py` | R3-I05 证据/Stamp 窗口 | R3-T03 |
| `probe-studio.mjs` | R3-I06/I07/I08 | R3-T07/T08/T09 |
| `probe-studio-coverage.mjs` | R3-I09 固定截取 | R3-T11 |
| `eval_grader_probe.mjs` | R3-I10 评分器 | R3-T10 |
