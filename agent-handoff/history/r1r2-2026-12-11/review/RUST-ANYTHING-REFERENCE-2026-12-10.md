# rust-anything 参考笔记（外部工具的思想提炼）

**这份笔记替代一份本地克隆。** 克隆在 2026-12-10 按它读完删除；下面记录它的定位、可借鉴的思想与出处，以及重新取得它的方法。

- 上游：<https://github.com/erkamyaman/rust-anything>（MIT OR Apache-2.0）
- 克隆时版本：`ed5795af`（2026-12-04，Cargo 版本 5.1.1）
- 它做什么：**把已有应用迁移到 Rust，并用行为对照证明迁移没有改变行为**。`rust-anything` 是给编码 agent 驱动的工具箱（不自己调模型），流程是 `analyze`（规划先迁什么）→ `bridge`/`record`（桥接并录制原实现的真实行为）→ agent 一个单元一个单元地迁移 → `diff`/`bench` → `gate`（未通过就不算迁完）→ `shadow`（新旧并行）→ `enable`/`disable`（逐步切换调用方，可回退，写审计日志）。
- 与本项目的关系：它不是一个可直接复用的依赖，而是**验证方法论与有人味的工程写法**的先例；下面是与 open-notebook-rust 相关的部分。

## 可借鉴的七个思想

1. **gate 是合同，不是提醒。** `gate` 有一组具名检查，任一不过就退出非零：`literals`（禁止把录制里的期望值硬编码进端口）、`tests`、`recording`（录制不可被删改、容忍度不可被放大）、`accepted diffs`（known-diffs 的每一项要能追溯审阅）、`runtime`、`spawns`（端口不许偷偷去跑原实现）、`coverage`（没有用例、又没有豁免的导出不允许存在）、`held-out`（定种子的留出集：只在录制之外不同的端口也要被拒绝）。
   **对照本项目**：我们的十步门禁 + guards（toolchain-pin、gate-coverage、route-parity、core-freshness、job-phase-contract）已经是这个形状；值得补的一步是他们的 **selftest**——故意植入错端口、篡改录制，要求检查必然抓住（他们有一张 28/34 行、6 条已知缺口的表）。我们目前没有"验证验证器"的固定植入集。

2. **义务账本（obligations）。** 从源码枚举所有对外表面：导出、CLI 参数、环境变量、路由与错误路径；每一条要么被录制的用例覆盖，要么附理由豁免或有人签署，且豁免要写成 ADR；`obligations --check` 有开口就阻塞"完成"。
   **对照本项目**：feature matrix 的 acceptance 与 `gate-coverage`/`route-parity` 是这个思想的半成品版本；如果要更硬，可以把"每个路由/每个桌面入口都有用例或已记录的边界"做成机器检查的账本。

3. **STATUS 的诚实分类法。** 他们区分 **Verified**（在别人的真实代码上端到端跑过，并指名道姓）与 **Tested**（只在自己的夹具上跑过），"gate passes" 永远写明跑在哪个 crate、用哪组检查；未跑的平台明确写"Linux 路径写了但没跑""Windows 没跑"。失败的 3 个测试也照写并说明是上游的。
   **对照本项目**：我们的 runs/boundaries 已经在做同样的事；可借用他们的用词与"每条判断指名工具"的习惯。

4. **DECISIONS.md 可回看的编号决策。** D1–D6（产品层）、A1–A6（analyze 层）……每条给出理由并声明"可以重新考虑"；另设 Known limits 专门收集还没堵上的口子。
   **对照本项目**：STATE.json 的 decisions 是列表式的；一个有编号、可回看的 ADR 文件会更利于"为什么当初这么定"。

5. **逐步切换 + 审计日志。** `enable`/`disable` 把调用方切到 Rust/切回原实现，每次追加一条 `rust/audit.jsonl`，保留旧行不动，容忍被撕裂的末行并在下一行重新开始；`map` 显示最后一次切换。
   **对照本项目**：与我们连接器审计、"已读/已导入"状态是同一种审计思想；"容忍撕裂行"是个值得抄的细节。

6. **agent 优先的交付形态。** 它是"工具箱给 agent 开"，随包提供 `SKILL.md`（多 agent 安装：Claude Code/Codex/Cursor/Gemini CLI/OpenCode）、`llms.txt`、`setup` 命令、`--json`/`--json-events` 机器可读输出，以及同一套步骤的 MCP 工具（只读工具与写入工具明确分开）。
   **对照本项目**：我们有 AGENT_START_HERE + STATE + 门禁 summary.json；若面向 agent 再进一步，可以是"每个门禁步骤的 JSON 输出 + 一个 llms.txt 指针"。

7. **沙箱录制。** `record --sandbox`：无网络、仓库只读、CPU 限额（macOS sandbox-exec / Linux bubblewrap），并老实写"macOS 没有内存限额、Linux 路径尚未运行"。
   **对照本项目**：与我们"回环夹具 + 外发策略"的隔离思想同源；他们把自己的缺口写进文档而不是藏起来，这一点与我们一致。

## 明确不需要借鉴的部分

- 多语言 codegen/FFI/桥接（C、C#、Go、Java、Kotlin、PHP、PowerShell…）、tree-sitter 解析、逐语言插件——我们不是迁移项目。
- `evals/` 的多语言文本工具评分、`new`/`spec` 的新应用脚手架——与我们的 E01–E24 评测计划无关。
- 其 `book/` 是面向初学者的 Rust 教程，不是迁移方法论；真正的方法在 `docs/how-it-works.md`、`docs/STATUS.md`、`DECISIONS.md` 与 `skills/rust-anything/SKILL.md`。

## 重新取得

```sh
git clone --depth 1 https://github.com/erkamyaman/rust-anything
```

需要时优先读：`README.md`（快速上手与命令列表）、`docs/how-it-works.md`（模型）、`docs/STATUS.md`（每条能力的真实校验状态与已知缺口）、`DECISIONS.md`（编号决策与 Known limits）、`skills/rust-anything/SKILL.md`（agent 驱动方式）、`docs/evals.md`（他们自己的评估方法）。
