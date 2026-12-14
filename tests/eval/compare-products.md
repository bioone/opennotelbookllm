# R3-T10 评测运行与产品对照

沿用 2026-12-11 冻结的 `tests/eval/review2-cases.jsonl`，共 10 题、7 类场景。
当前评分器为 `baseline/grade.mjs`。v2 回执记录语料、运行器源码与实际核心二进制的 SHA-256。
R2-T24 的 v1 回执仅留作历史记录，旧评分器的结果不适用于质量比较。

## 如何复验

1. 构建当前核心后运行 `node --test tests/eval/model-baseline.test.mjs`。该测试只连接本机固定服务，
   用 `--fixture` 标记回执，验证评分器，真实模型质量保留为 Not Run。
2. 运行器命令为 `node tests/eval/run-model-baseline.mjs [--out <新文件>] [--limit N]`。
   默认写入 `test-output/`，已有回执不会被覆盖。未指定服务时不启动核心。
3. 真实模型只在已获授权和预算时运行。需设置 `ON_EVAL_PROVIDER_BASE_URL`、`ON_EVAL_CHAT_MODEL`，
   按需配置 `ON_EVAL_PROVIDER_KIND` 和 `ON_EVAL_API_KEY`。远程目的地还需显式指定
   `ON_EVAL_ALLOW_REMOTE=1`，仅对本轮独立临时工作区生效。窗口由核心决定，可按模型实际容量设置
   `ON_EVAL_CONTEXT_TOKENS`。长文题需要足以容纳整个上下文的窗口，本机测试使用 32768。
4. 全部通过退出 0，评分或执行失败退出 1，未获授权或配置不完整退出 2，
   限量运行且所选题均通过退出 3。对照前同时检查 `mode=model`、完整题量、具体模型版本和失败数。

## 评测范围

- 每题独立工作区，用核心保存的回答、依据状态和引用解析结果打分。核心可能将模型拒答统一为系统提示语，
  此处衡量用户最终看到的回答。规则检查指定事实与单位，无法代替人工语义审阅。
- 来源更新题先使用相同问题和资料别名的支持题原文（42 ms）作答，再在已关闭的临时 SQLite 库中
  写入同一来源的下一版（99 ms）。重启核心后用真实 HTTP 接口回查历史引用，确认落在回答时的版本。
  该场景只测版本保留和回查，未覆盖实时网页刷新。
- 撤回题先导入两份记录，解绑温度来源并确认工作区只保留电压记录，再提问并核验拒答或部分支持。

## 计分口径

- **正确引用与正确结论分开计**：每题两个布尔——`correct_citation`（引用的来源/快照与人工标签一致，
  含来源更新题必须落在回答时快照）与 `correct_conclusion`（结论与标签一致，含拒答/部分支持）。
- **分母明确**。已尝试的题全部计入 `denominator`，其中 `scored` 表示完成评分，`errors` 表示执行失败。
  未授权和超出限量的题保留 `not_run`。分母为 0 时准确率和置信区间为 null。
- **置信区间**：题量小（10 题）时只报 Wilson 区间并注明；不把区间下限说成成绩。
- **失败/重试/费用**：每题保留 `retries` 与失败原因；`cost` 字段记录估算与实际（若有账单）；
  失败的真实请求同样保留，不重试到绿为止。
- **性能**。模型评测运行器不运行性能基准，相关字段保留 Not Run。
  10k/50k/100k 的本机 release 实测见 `cargo test --release --locked -p open-notebook-core --test retrieval_scale -- --ignored --nocapture`（日志 `agent-handoff/verification/gates-20261211/test-output/retrieval-scale.log`：Recall@12=1.0，P95 0.56/2.27/4.06 s，RSS 39.5/240.5/453.4 MB）；
  1k 参考见 `cargo test --locked -p open-notebook-core --test retrieval_perf -- --nocapture`。
  阈值是**提案**（Recall ≥ 0.8、P95 ≤ 250 ms、RSS ≤ 1.5 GB），不是现成绩；现成绩距提案阈值仍远，如实记录。

## 产品对照表

| 维度 | 本项目（真实模型） | Google NotebookLM | 上游 Open Notebook（部署版） |
|---|---|---|---|
| 运行状态 | **Not Run**（未授权付费调用；执行者可用 `node tests/eval/run-model-baseline.mjs` 接入已授权供应商） | **Not Run**（未部署/未实测） | **Not Run**（未部署/未实测） |
| 支持题（带引用结论） | Not Run | Not Run | Not Run |
| 无证据拒答 | Not Run | Not Run | Not Run |
| 单位一致性 | Not Run | Not Run | Not Run |
| 条件冲突归属 | Not Run | Not Run | Not Run |
| 长文尾部证据 | Not Run | Not Run | Not Run |
| 来源更新后回快照 | Not Run | Not Run | Not Run |
| 汇总撤回为拒答 | Not Run | Not Run | Not Run |
| 10k/50k/100k 性能 | 已测本机 release 基线：Recall@12=1.0；P95 0.56/2.27/4.06s；RSS 39.5/240.5/453.4MB（见 R2-T24 回执） | Not Run | Not Run |

对照失效风险：模型与云产品会变更；一旦真实运行，回执必须带日期、provider/模型版本、prompt 策略与
预算，更换版本后旧对照作废重跑。
