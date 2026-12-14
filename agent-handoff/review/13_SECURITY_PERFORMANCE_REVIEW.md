# 安全、性能与产品化

## 已有安全边界

Electron renderer关闭nodeIntegration，使用contextIsolation与sandbox；preload暴露有限操作，主进程检查可信frame，资源协议限制路径/MIME/大小和CSP。Rust core绑定loopback随机端口与会话token；凭据在可信侧用safeStorage，不能加密时仅内存保存。默认local_only、typed外发channel、重定向/代理策略已有。

这些事实来自本轮main/policy/key-vault/lib/egress读取和相关测试；不能扩写成“所有安全边界已通过审计”。[Electron官方安全建议](https://www.electronjs.org/docs/latest/tutorial/security)仍应作为新增页面与worker的约束。未来任意HTML/代码不能继承业务preload或凭据。

## 已确认的数据正确性风险

报告发布缺少SQL事务；证据与stamp跨读取；候选批准指向旧正文；跨模态旧旁白配新依据。这些直接影响用户信任，应优先修复。TTS预检遗漏会产生可避免的外部调用；本轮实际调用为环回fixture，未花费真实语音费用。

项目已有读池、spawn_blocking和单写连接，不把mutex称事务，也不把单写设计本身当缺陷。用户资料中的prompt或候选网页都不能提升外发、工具、执行或共享权限。

## 性能证据

提交者随包提供release marker检索基准，12个唯一标记查询。该基准不是语义召回质量，也不是本轮独立重复测量：

| 分块规模 | Recall@12 | P50 | P95 | 记录的RSS |
|---|---:|---:|---:|---:|
| 10,000 | 1.0 | 519.2ms | 564.7ms | 39.5MB |
| 50,000 | 1.0 | 1929.1ms | 2265.3ms | 240.5MB |
| 100,000 | 1.0 | 3872.9ms | 4059.7ms | 453.4MB |

源测试在project/crates/notebook-core/tests/retrieval_scale.rs，原日志在project/agent-handoff/verification中。需同硬件固定数据区分冷暖、单用户/并发、构建索引开销与查询延迟。拟议100k查询P95≤250ms是待验证目标，绝非已经达到。

当前BM25全量tokenize/DF/sort可用持久倒排索引优化。FTS5要核验中文tokenizer和external-content一致性；[官方文档](https://www.sqlite.org/fts5.html)说明触发器、rebuild等要求。Tantivy作为对照，别因为语言匹配就引入额外事实存储。

## 发布与长期可靠性

前端build通过但有大chunk提示，不能据此断言卡顿。真实UI门禁有隐藏窗口计时问题需要对照。安装物必须检验core路径/协议/平台架构/资源hash、数据迁移、损坏包、磁盘不足、升级失败和回滚；本轮未产出真实Windows/macOS安装验收。

源码回执155项绑定中93与当前包相同、62不同，历史后续编辑可造成差异。解决办法是最终产物和源树绑定新manifest，而非指控旧测试无效或每次无限重跑历史全部用例。
