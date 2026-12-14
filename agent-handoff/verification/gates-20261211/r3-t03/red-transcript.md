# R3-T03 RED 证据（修复前）

## 1. 生产 SQL 交错投影（评审包内回执，修复前）

`core/offline_projection_receipt.json` → `CORE-REPORT-READ-STAMP-RACE`：

```
interleaving: ["read old evidence", "unlink source", "capture expected stamp", "publish compares same stamp"]
evidence: "old evidence"
expected_stamp: ["oldhash", 0]     # membership=false 也被当成 expected
publish_stamp:  ["oldhash", 0]
equality_gate_allows_publish: true
```

修复前结构（`research_reports.rs::start_report`）：证据在 `state.db(...)` 读，expected stamp
在随后的 `state.db_read(...)` 读——两次独立 await，中间解绑/编辑/重解析会写进
expected state，最终复核相等，因此可以发布。

## 2. 缺失的能力证据

- `sources.version_id`（解析指针）未进入 stamp：同文重解析可能不移动 stamp。
- membership=false / 记录缺失从未在获取阶段校验，只作为 expected state 保存。
- 导入报告不携带访问状态：`report_json` 原样导入，读者无法区分快照与当前记录。

## 3. 修复后

- 获取阶段一次 `state.db` 短事务内完成检索 + evidence + stamp（`research_reports/snapshot.rs`），
  两次读之间的交错无法再构造。
- `validate_stamp` 在发送模型前拒绝不存在/已解绑的记录（409）。
- 新增 3 个确定性单元测试：同快照获取、未解绑/删除拒绝、解析指针与笔记编辑移动 stamp。
- 既有“模型调用期间变更 → 409”回归（unlink/edit-note/reparse-source）保持通过。
- 导入报告的 `access` 标注 snapshot_only，portable-copy 回归断言通过。
