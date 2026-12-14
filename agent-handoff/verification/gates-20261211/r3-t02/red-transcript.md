# R3-T02 RED 证据（修复前）

## 1. 新增单元回归在修复前失败（转录自 2026-12-11 修复前终端运行）

命令：`cargo test --locked -p open-notebook-core --lib grounded_reply`

```
test grounded_reply::tests::a_claim_cannot_borrow_a_neighbouring_references_quantity ... FAILED
thread ... panicked at crates\notebook-core\src\grounded_reply.rs:385:9:
B 的 42 ms 只能由引用 [1] 支持，不得借给 [2] 后仍标 cited
test result: FAILED. 6 passed; 1 failed; 0 ignored; 0 measured; 194 filtered out
```

## 2. 真实 HTTP 反例（诊断脚本，修复前文件回执）

`agent-handoff/verification/gates-20261211/r3-t01/core-probes.log`（2026-12-11 修复前，exit 0 = 缺陷复现）：

```json
{"probe":"CORE-NUMERIC-REF-UNION","observed":"cited","answer":"Record A: 42 ms [1]. Record B: 42 ms [2]."}
```

## 3. 修复后

- 同一诊断：`core-probes-after-t02.log` 中该例以“数值或单位与该处引用的原文不符”被拒绝（exit 1，其余三例仍复现，属 T04–T06）。
- 同一单元测试与新增 e2e：全部通过。
