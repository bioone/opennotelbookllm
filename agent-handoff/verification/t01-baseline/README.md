# T01 基线收据：五个契约字段、CI 落点、起始清单归因

本目录是 T01 这条线的**真实运行证据**，不是设计说明。三样东西各自可独立复算。

## 1. `receipt/` — 一份真实收据

生成命令（在仓库根目录、工作树上直接运行）：

```text
node scripts/review-baseline.mjs --out <一个还不存在的空目录>
```

本次交付的这一份由该命令生成后原样复制进来，复制只改了路径、没改字节，因此 `report_hash.files` 与 `log_sha256` 仍与磁盘文件逐字节相符。

| 文件 | 是什么 |
| --- | --- |
| `receipt.json` | 收据本体，`schema: 2`，带 `snapshot` / `toolchain` / `fixture_hash` / `real_provider` / `report_hash` 五个契约字段与 `contract` 自检块 |
| `core-process.tap` | 被记录的回归用例的原始 TAP 输出，`log_sha256` 与 `report_hash.files[0]` 都是它的摘要 |
| `network-probe.mjs` | 本次注入被测进程的网络探针源码。`real_provider` / `mock_provider` 的数字由它实测，不是断言的 0 |

复算方式：

```text
sha256 of receipt/core-process.tap               -> receipt.report_hash.files[0].sha256 且 == log_sha256
sha256 of receipt/network-probe.mjs              -> receipt.report_hash.files[1].sha256
sha256(JSON.stringify(receipt.report_hash.files))-> receipt.report_hash.id
sha256 of tests/core-process.test.mjs            -> receipt.fixture_hash.files[0].sha256
git -C . rev-parse HEAD                          -> receipt.snapshot.commit
git -C . status --porcelain=v1 -z                -> receipt.snapshot.dirty_entries（NUL 切分、去空、排序）
```

`snapshot` 的定义是 `git-worktree-v1`：`sha256(JSON.stringify(['git-worktree-v1', commit, worktree_clean, dirty_digest, inputs_fingerprint]))`，其中 `dirty_digest = sha256(JSON.stringify(dirty_entries))`、`inputs_fingerprint` 是 `inputs[]` 五个关键文件的组合摘要。这些分量都写在收据里，任一条不成立就说明工作树或输入已经变了。

**注意**：这份收据是在一个**脏**工作树上生成的（同一条分支上还有别的 Agent 在改 `crates/**`、`tests/**`），所以 `snapshot.worktree_clean` 为 `false`、`dirty_entries` 列出了当时的全部改动与未跟踪文件。干净工作树那条路径由 `tests/receipt-contract.test.mjs` 的临时 git 仓库用例覆盖（在那里 `worktree_clean === true` 且 `dirty_entries` 为空）。

## 2. `source-manifest-audit.json` — 起始清单的 42 项归因

生成命令：

```text
$env:ON_MANIFEST_AUDIT_OUT = 'agent-handoff/verification/t01-baseline/source-manifest-audit.json'
node --test tests/source-manifest.test.mjs
```

结论（`git_head` 记录在文件里，因为 HEAD 会动、这份归因不会）：

- 逐项复算得到 **95 条中 53 条匹配、42 条不匹配**，与审计数字一致；95 个路径全部仍存在于磁盘。
- 42 条**全部**是 `expired_manifest`：每一个不匹配摘要都等于该路径在 HEAD 历史中**真实存在过的某个 blob**；其中 **42/42** 等于导入提交 `834ef797dc144308f4a0c1a60f9d37f67095dd6a`（`chore: import Open Notebook Rust 0.1.0 source baseline`）时该路径的 blob，且这 42 个路径此后都被后续提交改过（`commits_touching_path` 逐条列出）。
- `line_ending_variant` 0 条、`unexplained` 0 条。

也就是说：清单没有写错、文件也不是被掉包，它忠实描述的是**导入时的那个修订**，之后 82 个提交合法地改动了这些文件。`docs/parity/README.md:3` 自述“仅代表起始 ZIP”与此一致。

## 3. 这条线怎么跑

```text
node tests/baseline-receipt.mjs
node --test tests/receipt-contract.test.mjs tests/source-manifest.test.mjs
```

前一条是 T01-A 既有的验收入口（未改动），后两条是本轮新增，且已接进 `.github/workflows/desktop-build.yml`。

## 4. 这份证据**没有**证明什么

- 只覆盖 `tests/core-process.test.mjs` 一个组件回归（Electron 核心进程关闭后 SQLite 工作区可删）：不是产品行为、安装包、其他平台或性能的证据。
- `toolchain` 只是四个 `--version` 的输出，不代表跑过 Rust 构建、测试或打包。
- `real_provider.used` 为 `false` 是**实测**结果，但它测的是“本次运行没有向非环回地址发起 TCP 连接尝试”。它不排除别的进程、别的机器上用真实模型做过事；一次尝试也不等于一次成功的模型响应。
- 一份收据只说明“这次跑过、观测到了这些”。它不说明产品在真实模型上正确。
