# 当前代码审查与真实进展

本轮输入746文件、15,979,869字节；较R2 56新增/88修改/602相同/0删除。逐文件摘要与差异在 evidence/source_inventory.json、baseline_delta.json。结构清点170个Rust文件、70个TSX、24个TS、153个MJS、14个CJS；清点不是逐行审完。

## 现有主干资产

- Electron受限preload/IPC、可信frame校验、sandbox/contextIsolation、自定义资源协议与本地core启动。
- Rust统一HTTP/状态；AppState::db 使用spawn_blocking和单写连接锁，db_read有只读池；当前缺陷是特定发布处没事务，不是整个项目没有读写设计。
- SQLite保存来源、版本、chunks/DocBlocks、笔记与原答、引用快照、jobs/events、测验与成果；文件系统保存原件和媒体。
- BM25+dense cosine+RRF、scope过滤与预算已有；重复全量词法物化仍是规模瓶颈。
- 学习概览已经连接三类活动，测验已有草稿/修订/不可变提交，卡片有自评状态。

## 从上轮到本轮的主要改进

来源链：URL身份、网页媒体、EPUB备份和解绑历史交换。
问答链：纯文本unverified分类、Ask resolver、单资料相关段落、最终撤回拒答。
研究链：预算、typed证据、前置running记录、异步执行、列表重开、候选与bundle22。
成果链：历史恢复CAS、指定revision导出、幻灯片重开、显式资料范围、TTS页/文本预检和临时清理。
界面链：窄窗名称修复已独立通过；渲染稳定性虽有代码改进，当前回归仍未全过。

## 当前问题定位

20项登记中包括7项动态生产行为缺陷、1项静态并发窗口、能力边界、评测器/交接问题和质量/发布缺口。核心与Studio报告提供函数/行号/摘要/输入/观察/预期，不把缺陷计数当质量分数。

详见 [核心报告](../evidence/contributions/core/core_audit.md)、[Studio报告](../evidence/contributions/studio/studio_audit.md)、[issue_register.json](issue_register.json)。R2任务验收条件本轮对照未见被修改，仅status/evidence变化；应指出具体残留而非否定整轮修复。

## 大文件与拆分原则

video.rs约2844行、store.rs约2415行、artifacts.rs约2119行、providers.rs约2059行、App.tsx约1933行，是维护耦合的观察信号，不能仅凭行数判性能或质量坏。按事务/证据/场景/策略职责抽取，在修复纵向流程时拆；不先做全仓文件搬家。第16章提供映射。
