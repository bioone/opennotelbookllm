# R2-T24 对照方法与产品对照表

记录日期：2026-12-11。冻结语料：`tests/eval/review2-cases.jsonl`（set `review2-cases-v1`，10 题覆盖
支持 / 无证据 / 单位 / 条件冲突 / 尾部 / 来源更新 / 撤回七类）。评分器：`tests/eval/score_claims.mjs`
（`claims-zh-v1` v2）+ `tests/eval/rule_checklist.mjs`（`checklist-v1`）。本文件说明**怎么对照**；
真实成绩只有在执行者明确授权付费调用并保留回执后才有，未授权的一切格子写 Not Run，绝不把 mock
或合成裁决当成绩（见 `agent-handoff/verification/.../gate-20261211-r2-t24.json`）。

## 计分口径

- **正确引用与正确结论分开计**：每题两个布尔——`correct_citation`（引用的来源/快照与人工标签一致，
  含来源更新题必须落在回答时快照）与 `correct_conclusion`（结论与标签一致，含拒答/部分支持）。
- **分母明确**：汇总给出 `denominator`（实际评分的题数）与按类计数；未跑或失败的题不计为通过，
  也不从分母里消失，而是以 `status: failed|not_run` 列出。
- **置信区间**：题量小（10 题）时只报 Wilson 区间并注明；不把区间下限说成成绩。
- **失败/重试/费用**：每题保留 `retries` 与失败原因；`cost` 字段记录估算与实际（若有账单）；
  失败的真实请求同样保留，不重试到绿为止。
- **性能**：10k/50k/100k 三段各自记录 Recall、P50/P95、RSS。当前没有 >1k 的实测，按 Not Run 记录；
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
