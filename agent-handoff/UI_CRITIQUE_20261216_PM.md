Method: dual-agent (A: /root/design_a · B: /root/design_b)

# 写作偏好与阅读体验设计评审 · 2026-12-16 下午

**18/40，建议重做风格面板的操作流程。** 这是十项可用性与审美评分，只评价当前面板。上午的 8/20 是另一套技术审计，不能直接比较。阅读页已经建立起“结论、限制、依据”的关系，风格页缺少同样重要的联系。用户看见信号和作品的统计，却不知道哪一次编辑被学习、授权了什么、选择后影响哪份内容。

[可点击的离线样稿](STYLE_REVIEW_PREVIEW_20261216.html) · [真实整窗](verification/desktop-review-20261216-pm/style/window.png) · [原始局部](verification/desktop-review-20261216-pm/style/actual.png) · [仅变更两条 CSS 的临时对照](verification/desktop-review-20261216-pm/style/css-only.png) · [全项目复审](PI_REVIEW_20261216_PM.md)

## 评分与提升一档的条件

| 启发式 | 分数 | 改善项 |
|---|---:|---|
| H1 系统状态可见 | 2 | F4、F7、F8。显示本次真实使用范围与加载结果 |
| H2 贴合作者语言 | 2 | F2、F3、F12。以作品、段落和修改解释规则 |
| H3 控制与自由 | 2 | F5、F9。区分暂存、跳过和结束 |
| H4 一致性 | 2 | F1、F10、F12。控件和提示遵守同一套规范 |
| H5 错误预防 | 1 | F1、F6。授权文字完整、作用范围明确 |
| H6 识别优于回忆 | 1 | F2、F11。展示具体作品和改动 |
| H7 效率 | 2 | F9、F13。恢复未完成的比较和编辑位置 |
| H8 美感与简洁 | 2 | F1、F10、F14。正文优先，留白用于分组 |
| H9 错误恢复 | 2 | F7、F8。加载失败后重试，并保护正确状态 |
| H10 帮助与引导 | 2 | F2、F4。首次打开马上有下一步 |
| **共计** | **18/40** | **0 个 P0、8 个 P1、7 个 P2、1 个 P3**。跨模块数据问题另列 |

## 先修最影响用户的五项

**F1 · 授权说明被推出面板。** 运行时输入框为 722.67 × 14 px，几乎与面板等宽。文字起点越过右缘 8px，挤成 22×176px 的 12 行，右侧被截。距输入框左缘 6px 的空白处点击也能改变勾选。[实测数据](verification/desktop-review-20261216-pm/style/measure.json)与截图互相印证。未观察到用户私人内容发送。

[样式表第 32 行](../apps/desktop/src/styles.css#L32)定义复选框尺寸与不可收缩属性，[第 89 行](../apps/desktop/src/styles.css#L89)排成横向，[第 619 行](../apps/desktop/src/styles.css#L619)再把作品编辑器所有 input 拉到全宽。[第 306 行](../apps/desktop/src/styles.css#L306)用了负上边距。只在临时窗口把复选框改成 16px、恢复说明正间距后，文字起点回到 x=24，标签高度从 176px 降至 16px，重叠从 7px 降到 0。最终方案还需修完整操作路径。

**F2 · 零条规则时，页面没有可执行的第一步。** 先请用户从当前段落标记一种写法。提示写清独立作品数与手动启用方式。同一篇反复修改不能替代三篇作品。

**F3 · “保留 A”会让人误以为正文改变。** 改为“更喜欢 A”，解释本次只记录判断。若要替换正文，应另有差异确认与新版本保存。

**F6 · “本次授权”需要真的只用一次。** 同屏展示发送范围、模型连接、预计两次调用和可选示范。切换作品、体裁、小节或开始新一轮，勾选重置。失效时重新确认。

**F11 · 展示一次真实改动。** “先给结论，再解释依据”旁边应有改前一句、改后一句和出处，允许回到原作、排除这条依据或撤销偏好。统计和摘要排在第二层。

## 逐项发现与建议

涉及 [RuleReview.tsx](../apps/desktop/src/writing/RuleReview.tsx)、[ArtifactEditor.tsx](../apps/desktop/src/ArtifactEditor.tsx)、[style.rs](../crates/notebook-core/src/personalization/style.rs) 和 [style_review.rs](../crates/notebook-core/src/personalization/style_review.rs)。下表标注静态的行为需再做动态验收。

| ID | 级别 | 维度 | 位置 | 问题 | 修改与验收 |
|---|---|---|---|---|---|
| F1 | P1 | H5/H8 | styles.css 32、89、619，RuleReview 173 | 授权溢出，误点空白会改变勾选 | 全宽样式只用于文本输入，框与完整标签相邻 |
| F2 | P1 | H2/H6/H10 | RuleReview 140、156、174，style 265–345 | “三次”实际按不同作品计 | 显示 0/3 到待确认，提供“编辑此节”，同一作品去重 |
| F3 | P1 | H2/H5 | RuleReview 185–186，style_review 570–608 | 保留按钮实际只记偏好 | 改为“更喜欢”，选择后确认原文和规则的状态 |
| F4 | P1 | H1/H5 | RuleReview 67–73、160、168 | 静态，启用与本次应用混用 | 按 applied 展示入选或未入选原因，验证限额和恢复封存 |
| F5 | P1 | H3/H1 | RuleReview 133–135、187–190 | 静态，持平与跳过提示不精确 | 跳过显示本次结束，信号计数与实际写入一致 |
| F6 | P1 | H5 | RuleReview 86、121、144、170、173 | 静态，切换小节或体裁后勾选可能沿用 | 新操作默认关闭，检查下一次模型请求 |
| F7 | P1 | H1/H5 | RuleReview 92–100、144–148 | 静态，异步旧响应可能覆盖新体裁 | 核对体裁与请求序号，等待时撤下旧操作 |
| F8 | P2 | H1/H9 | RuleReview 92–106、153–156 | 静态，读取失败和空状态混淆 | 载入、失败、空白、生成中、完成各有反馈与重试 |
| F9 | P2 | H3/H7 | RuleReview 87、123、144、170 | 静态，缺少未决稿恢复入口 | 重开可“继续上次对比”，不重复派发 |
| F10 | P2 | H4/H8 | styles.css 306、489、619 | 提示与标题重叠，控件基线不一 | 说明字号建议 13–14px，统一高度与 8、12、16px 间距 |
| F11 | P1 | H6 | RuleReview 159–164 | 只有作品数、信号数，缺具体原例 | 能展开原稿、时间和修改，保留反例 |
| F12 | P2 | H2/H4 | RuleReview 145、168、183 | review、布尔值和哈希打断阅读 | 体裁和核验状态用中文表达，技术值留在详情 |
| F13 | P2 | H7/H3 | ArtifactEditor 482–496 | 静态，风格入口缺展开状态和焦点归还 | 键盘可按顺序打开、收起、回到触发按钮 |
| F14 | P2 | H8 | styles.css 293、604、616–619 | 单条版本记录仍占约 240px | 默认收起历史，优先保证长文宽度 |
| F15 | P2 | H4/H6 | RuleReview 124、176–182 | 静态，未见对应的双栏样式 | 宽屏等宽双栏，窄屏逐段切换并保留位置 |
| F16 | P3 | H8 | Reader 266–279，DepthSwitch 161 | 阅读前先看到哈希、HTML/MDX 和 utf8_bytes | 正文优先，技术信息放详情 |

## 更高的视觉标准

**目标是一本可以操作的研究读物。** 阅读时让主张成为句子，证据成为紧贴主张的注释，写作偏好由作者自己改过的句子来解释。登记规则时只保留必要的选择项，对读时把空间还给两稿。

- **工作区。** [当前工作区](verification/desktop-review-20261216-pm/ui/workspace.png)三栏位置清晰，但右栏首屏有九种分析模板，已生成的报告排在下面。让“继续上次阅读”“核对待确认结论”和近期成果优先，完整工具列表可以展开。按真实用途命名模板。
- **编辑。** [当前编辑器](verification/desktop-review-20261216-pm/ui/editor-full.png)主栏已变宽，但仅有一个历史版本仍约占 240px，正文剩约 469px。默认折叠历史和归因细节。删除移到次级菜单，保留正文、出处、手改和需要立即处理的错误。
- **阅读。** [浅色](verification/desktop-review-20261216-pm/ui/reader-full.png)与[深色](verification/desktop-review-20261216-pm/ui/reader-dark.png)均比上午清楚。以 16–18px 正文、1.7–1.9 行高、每行约 32–42 个全角字试排，用真正的长文复核。用章节和段距组织信息，避免每句话都成为同一种卡片。稳定显示关键局限，重复的出处说明与返回链接可按需出现。
- **写作。** [首次使用](verification/desktop-review-20261216-pm/prototype/first.png)先问一个可回答的问题。[已有偏好](verification/desktop-review-20261216-pm/prototype/ready.png)用一句话说清规则、适用范围和传给模型的内容。[两稿对读](verification/desktop-review-20261216-pm/prototype/pair.png)的标题、宽度、底色和按钮权重一致。选择前不泄露哪稿用了偏好。示意未接入生产。

**认知与情绪。** 空状态的 8 个观察项中 5 个有问题，包括主焦点、分组、主次、记忆负担和渐进展开。新用户 Jordan 会卡在“三次从哪里开始”。高频作者 Alex 可能回正文寻找自己“保留”的稿件。低视力或键盘用户 Sam 难以识别被裁切的授权文字。研究者从阅读页获得信任，到写作页却需猜测系统行为。最好的一轮结束是用户能立即说出“原文是否变了，哪一条偏好将影响哪一类文章”。这些为启发式走查，未做真人访谈。

**应保留的三个设计。** 主张旁有原文证据和限定。编辑器区分纠错、临时要求和偏好。默认不带个人示范，投票前隐藏调整稿身份。

## 检测依据与建议操作

[源码结果](verification/desktop-review-20261216-pm/style/source.json)只扫 RuleReview.tsx，退出 0、零命中。[可见窗口检测](verification/desktop-review-20261216-pm/style/cdp.json)在 1466×898 CSS px、DPR 1.5 下退出 2。整窗 69 条中，属面板的只有 4 条，包含 3 处 11px 提示和 1 处授权文字对比度 4.11∶1。其余 65 条来自背景与外层界面。目标内四处可复核。几何与误触由浏览器实测补充。常规文字建议至少 4.5∶1，参考 [WCAG 文本对比度指引](https://www.w3.org/WAI/WCAG22/Understanding/contrast-minimum.html)。

[工作区](verification/desktop-review-20261216-pm/ui/detect-workspace.json)与[阅读器](verification/desktop-review-20261216-pm/ui/detect-reader.json)的独立扫描有 71 和 77 条候选，包含背景元素。阅读器 6 处侧边线提示本身不能定为问题。[实际抽样](verification/desktop-review-20261216-pm/ui/metrics.json)显示暗色主张对比度由上午 1.18∶1 提升至 13∶1，首条主张从 y=2264 提前至 y=426。200% 缩放样本的工具栏溢出已消失。浅色编辑器“有证据支持”样本仍为 11px、3.18∶1。

建议先 $impeccable harden 处理授权和旧响应，再用 $impeccable clarify、$impeccable layout 和 $impeccable typeset 调整内容、节奏与两稿阅读，复跑 $impeccable audit，最后 $impeccable polish。

评审用三条问题检验结果。第一次打开是否知道下一步？作者能否看见自己哪次修改形成了偏好？选择后能否说清正文、授权和长期规则分别发生了什么变化？

Questions skipped: read-only review
