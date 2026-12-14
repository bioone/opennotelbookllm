# 上轮26张任务逐票复核

最新仓库将26张R2卡均标verified；本轮不直接继承这一标签。原验收条款对照没有被偷偷缩减，主要变化在状态与回执。表中“源码已修”认可原缺陷实现变化，实际运行范围仍以第18章为准。

较强合同部分完成也应明确：例如新自由文本已标legacy_unverified，不再误标cited，解决了原风险；还没有实现所有新生成必须typed并验证后才发布的更强约束。不能把这两者混为“完全没修”。

| R2 | 原任务 | 本轮状态 | 已认可与限制 |
|---|---|---|---|
| R2-T01 | 统一主批量网页导入的 URL 身份 | fixed_in_source | 网页批量入库使用 requested URL 身份并保留 final URL 外网和桌面行为需总审查运行证据 |
| R2-T02 | 修复网页 JSON 交换身份和快照去重 | fixed_in_source | portable web 以 URL + body digest 保留不同正文快照，不覆盖当前同 URL 正文 不等于所有入库入口已统一；R3-CORE-03 是候选路径独立问题 |
| R2-T03 | 原子保存网页正文与媒体信息 | fixed_in_source | WebMedia/WebSnapshot 在导入、刷新与交换整体写入或清空 历史媒体版本能力未因此自动获得 |
| R2-T04 | 将 EPUB 原件纳入整库备份完整性核验 | fixed_in_source | EPUB 原件进入 verified_managed_originals 的备份完整性校验 本子审查未重复执行完整跨平台备份套件 |
| R2-T05 | 修复解绑 EPUB 历史引用的可移植往返 | fixed_in_source | 不再要求历史 EPUB 章节引用的 source 必须当前 linked；restore 时 detach 保留快照 源码确认历史身份兼容；测试执行由总审查报告 |
| R2-T06 | 新生成回答统一执行结构化依据验证 | partial_strong_contract_core_risk_fixed | 四入口新自由文本 legacy_unverified，不再误标 cited，历史文本继续可读 原卡数值错误不得 cited 的验收已由实现满足；新生成必须 typed envelope/验证后才可保存的更强要求未完整完成，不以非结构化本身报告全部未修 |
| R2-T07 | 让深入研究复用完整模型窗口预算 | fixed_in_source | SynthesisStage 计入系统、问题、消息 framing、证据与输出预留；不适配证据报告 excluded UTF-8 字节为保守估算，非精确 tokenizer；模型质量未测 |
| R2-T08 | 修复深研证据类型和发布前范围复核 | partial | source/note/insight 类型、record_id、title、excerpt_hash 与发布 scope check 已补 R3-CORE-05 初始 evidence/stamp 读取窗口；version/revision、定位和 schema_version 契约仍不足 |
| R2-T09 | Ask 原结果点击引用走服务器 resolver | fixed_in_source | Ask 有服务端 receipt citation resolver，历史引用不信任客户端任意 source_id 本子审查确认生产调用链；独立桌面入口由总审查报告 |
| R2-T10 | 单资料对话使用问句相关的长文检索 | core_defect_fixed_bounded_capability | 单资料长文根据问题筛选正文段落，记录 passage locator 与 truncated；不是永远截头 测试覆盖中英/4K8K/头中尾但为关键词场景；语义改写、全书覆盖、章节策略不能据此外推完成 |
| R2-T11 | 允许 Ask 最终汇总撤回为证据不足 | fixed_in_source | 空 synthesis blocks + named gaps 可保存 no_evidence，不把旧 findings 重新作为最终答案 冲突过滤特殊回退仍单独处理；真实模型是否合理撤回未评测 |
| R2-T12 | 将数值校验绑定至具体 claim 和引用 | partial_confirmed_counterexample | 兼容前置引用/标题布局有所改善 R3-CORE-01 真实 API 复现：相邻标签并集让错误 B 数值借用 A |
| R2-T13 | 深入研究遍历未尝试缺口并记录停机原因 | partial_confirmed_counterexample | 按 attempts 选择未尝试 gap，重复 A 不再阻止 B R3-CORE-02 真实 API 复现：A no_hits 仍阻止 B |
| R2-T14 | 让研究报告可按笔记本找回和重开 | fixed_in_source | 运行前有 durable running 条目，列表重开、失败标记、启动后中断协调且不自动重放 这是可发现/可诊断的报告生命周期，不是通用恢复执行、取消或幂等队列 |
| R2-T15 | 把深研发现送入现有候选审阅和交换链 | partial_confirmed_counterexample | 报告候选记录 round/source，read/approve/reject，bundle v22 报告与候选交换 R3-CORE-03 同 URL 新正文丢失；R3-CORE-04 发布非原子；报告导入 schema/identity 后续任务 |
| R2-T16 | 修复历史作品恢复的当前版本 CAS | fixed_in_source | UI 当前头 base_revision_id + 后端追加修订 CAS；冲突后重新读取并要求再次操作。 本子任务未单独跑 Electron 历史恢复；主代理门禁与回执另报。 |
| R2-T17 | 让作品导出固定所见修订 | fixed_in_source | HTML/Markdown 导出均带所见 revision_id，后端校验所属 artifact。 本子任务未单独跑下载 UI；主代理门禁与回执另报。 |
| R2-T18 | 给幻灯片与叙述视频增加列表和重开入口 | original_gap_fixed_residual_followup | workspace 列表和 deckId 重开，已有 video_id 读回。 不能把删除页后的错位归为完全未做重开。 |
| R2-T19 | 视频发出 TTS 前完成预检并清理临时文件 | partial_with_confirmed_residual | checked_pages/check_line 在 TTS 前；StagedNarration Drop 清理；页面快照发布前比较。 混合调用者音频与自动合成的预检仍有遗漏；P02 确认一次语音调用后 400。 |
| R2-T20 | 分场重建使用稳定页身份和同一证据版本 | original_backend_gap_fixed_cross_modal_residual | 后端按 page_id 定位目标，当前 slide_text 与 audit 同代，未目标场保留原审计；已删除页拒绝重绑。 既有测试未检查更新后 narration/subtitle/audio 的一致性；P03 复现 42/99 冲突，P04 确认后端稳定身份有效。 |
| R2-T21 | 结构化作品即时和预约显式选源 | fixed_in_source | source_ids 进入即时生成和预约签名；空选被阻止；后台 pins 校验资料、模板和连接。 范围选择已存在，与 STUDIO-04 的所选资料内覆盖是不同问题。 |
| R2-T22 | 统一新旧交接入口和机器台账 | partial | R2 JSON/CSV与历史目录已补；26卡原验收字段保持。 活动入口与STATE仍有旧队列；substring检查不能证明一致。 |
| R2-T23 | 把许可验证扩展到实际安装物清单 | partial_release_not_run | 清单扩为9项并加源码供给和负例。 实际安装物与正确组件版本未闭合；Linux不构成Windows安装验收。 |
| R2-T24 | 建立真实研究质量与性能基线 | partial_grader_defect | 增加NotRun诚实回执、语料、marker规模基准。 评分器反例；真实模型质量与同题对照仍NotRun。 |
| R2-T25 | 修复窄窗侧栏导入按钮的可访问名称 | fixed_and_independent_ui_pass | 紧凑侧栏有可访问名称，1000/1190/1191/1280px、键盘和空/有数据路径独立通过。 不外推整个UI全部可访问/稳定。 |
| R2-T26 | 补齐 UI 就绪断言并隔离引用与导出可操作性故障 | source_change_recognized_gate_open | 稳定消息引用回调、RichMarkdown 修复和专门 UI 回归已加入。 Root 实跑 ui-render-stability，在 Linux headless rAF p95=1017ms 处失败；引文已呈现，但后续 DOM 身份/点击/宽度命中均未执行。环境敏感原因待辨，见 ui_gate_triage.json。 |

## 证据的对应关系

历史恢复/指定版本导出/幻灯片重开/显式选源/窄窗名称均有本轮正常UI或集成证据。数值错引用、gap无结果、候选旧正文、半发布、场景错位/旧旁白/晚预检由额外定向反例发现，现有正常流程绿灯不覆盖这些边界。

本包不重排或删除旧task ID。R2→R3问题联系保存在r2_closure.json与issue_register.json；局部CORE/STUDIO/REF编号在id_aliases.json映射。实施以R3队列为准，历史压缩包只供查证上下文。
