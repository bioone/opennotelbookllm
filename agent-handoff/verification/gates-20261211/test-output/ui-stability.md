# R2-T26/T14 UI 稳定性复验（审计后返工）

记录日期：2026-12-11。平台 win32-x64，Electron 45.6.1，node v26.13.1，可见窗口（非 headless）。

## 根因与修复

1. **深研对话框在 Ask 回执刷新时被卸载（R2-T14 重启找回场景 flaky）**
   - 现象（审计复现）：对话框打开后约 100ms 自行消失，`report-entry` 等待超时；独立复跑 3 fail / 2 pass。
   - 根因：`DeepResearch` 的 `open` 状态与组件一起位于 Ask 结果的条件区块内，Ask 会话轮询/回执更新触发卸载时对话框随之消失。
   - 修复：`LibraryAsk` 提升 `deepOpen` 状态并在根节点渲染受控 `DeepResearch`（`open`/`onClose`），回执刷新不再能卸载它；`apps/desktop/src/LibraryAsk.tsx`。
2. **`ui-document-import` 退出竞态**
   - 现象：`close()` 返回后立即 `assert.equal(launcher.exitCode, 0)`，退出事件尚未派发（`null !== 0`）。
   - 修复：断言前以有界轮询等待 `exitCode`/`signalCode` 落地（`ui-document-import`、`ui-doc-blocks`、`ui-claim-refusal`、`ui-context-coverage`）。

## 复验证据

- `ui-deep-research.mjs` ×5：全部 exit 0（修复前同一环境 3/5 失败）。
- `ui-document-import.mjs` ×3：全部 exit 0。
- `npm run test:ui` 全链 ×2：均 exit 0，各 75 行 PASS；原始日志 `ui-run-1.log`、`ui-run-2.log`（同目录）。
- T24 性能实测日志：`retrieval-scale.log`（10k/50k/100k，Recall@12=1.0，P95 0.56/2.27/4.06 s，RSS 39.5/240.5/453.4 MB）。
