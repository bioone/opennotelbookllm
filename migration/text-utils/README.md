# Open Notebook 文本工具迁移

本目录保存 **一个有边界的 Python → Rust 迁移单元**，并保留 Rust Anything 的真实录制、对比与 gate 结果。它不代表 Open Notebook 整个应用已迁移完成。

## 上游与复用

- 上游：[lfnovo/open-notebook](https://github.com/lfnovo/open-notebook)
- 固定提交：`ef2ef536f0a22af363c03429333af699f0e643ca`
- 原文件：`open_notebook/utils/text_utils.py`
- 原文件是未修改的字节级副本；SHA-256 见 `upstream.json`。
- MIT 授权及 Luis Novo 版权声明见 `LICENSE-UPSTREAM`。
- 迁移工具：Rust Anything **5.1.1**；本次验证编译器：Rust **1.100.1**，Python **3.12.16**，Linux x86_64。

`UPSTREAM_ANALYSIS.md` 是工具对整个固定提交运行 `analyze --lang python --whole-app` 生成的报告。它统计了 85 个 Python 源文件、17,590 行、88 个测试文件和 12 个迁移单元（3 ready、6 caution、3 blocked）。其中 `FastAPI/uvicorn` 的 blocked 表示该工具不能机械地生成等价函数桥接，不表示无法使用 Rust 重建应用服务。

## 生产代码如何使用

从 `crates/notebook-core` 添加：

```toml
open-notebook-text-utils = { path = "../../migration/text-utils/native" }
```

```rust
let answer = open_notebook_text_utils::clean_thinking_content(raw_answer)?;
```

`native/src/lib.rs` 直接编译 `rust/text-utils-rs/src/port.rs`，即被录制对比检查的同一个源文件。生产路径仅依赖 Rust 库，不依赖 Python、PyO3 或 Rust Anything。`rust/text-utils-rs` 中的 PyO3 仅用于将 Rust 函数与原 Python 函数进行差分验证。

迁移的函数：

| 函数 | 用途与输入边界 |
| --- | --- |
| `remove_non_ascii(String)` | 保持原函数的非 ASCII 字符删除行为；不要用它清洗中文文献。 |
| `remove_non_printable(String)` | 保持上游 Unicode 字符与标点清理规则；不是通用文档清洗器。 |
| `parse_thinking_content(String)` | 返回上游 tuple 结构的可序列化表示；解析完整、缺起始或截断的 think 标签。 |
| `clean_thinking_content(String)` | 仅返回回答文本；原有 100,000 Unicode 码点上限及长输入行为保留。 |
| `extract_text_content(serde_json::Value)` | 支持字符串、JSON 内容数组和已录制的 JSON 标量、对象；复现数组中非字符串 text 字段的错误。 |

**明确的兼容边界：** 前四个入口使用 Rust `String`，其等价检查针对上游类型标注允许的字符串输入。Python `parse_thinking_content` 对任意非字符串对象的防御性 `str()` 转换分支未迁移到这些入口；无效 UTF-16 孤立代理项也不能放进 Rust `String`。`extract_text_content` 的 Python 任意对象、bytes、自定义类等不属于 JSON API 合同。不能把本目录描述成对任意 Python 类型完全兼容的替换包。

## 本次验证结果

- `record`：942 个保留用例，包含 5 个抛错用例。
- `diff`：**942 / 942 一致**。
- `gate`：**通过**；格式、Clippy（警告视为错误）、Rust 测试、无 unsafe、无未实现占位、构建及 API 检查均通过。
- gate 留出检查：**57 个新输入 + 200 个扰动输入**一致。
- 上游可执行行覆盖：**50 / 51（98%）**；未覆盖的是上述非字符串防御性转换分支。
- 3 个 Rust 单元测试、11 处断言。
- 比较错误消息；无浮点容差放宽，无已知差异豁免，无丢弃用例。

录制覆盖中文、希腊字母、emoji、Unicode 空白、空输入、多个 think 块、缺起始标签、截断标签、嵌套/异常标签、连续空行、>100,000 码点输入及内容数组错误。完整输入在 `inputs.jsonl`；完整工具录制在 `rust/text-utils-rs/cases.jsonl`，不应手工修改以迎合实现。

`evidence/gate.json`、`evidence/diff.json` 和 `evidence/record.txt` 是真实命令输出。初次 gate 曾因两个 Clippy 警告失败；实现修正后重新执行，并保存最终通过结果。测试成功只证明这些记录和留出输入上的行为，不能证明未覆盖的所有 Unicode、Python 动态类型或全部应用功能。

## 性能结果的范围

`evidence/bench.json` 保留了包括 PyO3 边界在内的测量：ASCII 清理约 3.0 倍、可打印字符清理约 9.6 倍；think 解析/清理在这个含长字符串的录制语料上约慢 6–8 倍，内容提取约慢 1.7 倍。它包含跨语言转换和字符串复制，不能等同于纯 Rust 应用的端到端性能，也不能用于声称全应用加速。本次迁移选择用于统一 Rust 后端架构，没有声称所有函数更快。

## 复现

安装 Rust（至少 1.97，包含 rustfmt、clippy）、Python 3，以及 `rust-anything@5.1.1`。无需执行会修改全局 Agent 配置的 `rust-anything setup`。

```bash
npm install -g rust-anything@5.1.1
python3 migration/text-utils/verify.py
```

`verify.py` 先验证未修改的上游源文件 SHA-256，再依次运行 record、build、diff、gate；任何步骤失败立即退出。安装工具的具体方式可以按你的环境调整，验证时不要使用 `--accept-known-diffs`、`--allow-dropped` 或减小录制集等放宽参数。

## 模型调用和其它模块

本验证不调用付费模型，也不比较实时 LLM 自由生成答案是否逐字相同。后续迁移检索、上下文组装、任务状态和引用解析时，应冻结模型回复与数据库初始状态，对确定性部分做差分检查，再另行评估回答质量和引用是否支持结论。
