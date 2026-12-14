# 06　进程与存储选型

**主方案保留 Electron Main 管理的 Rust sidecar、已鉴权的 loopback HTTP、SSE，以及受限 preload IPC。** sidecar 是进程边界，HTTP/gRPC/stdio/管道是传输选择，Electron IPC 是 renderer 与 main 的另一段。几者可以组合。当前已实现健康握手、生命周期管道、随机端口、逐次令牌、分离流通道和桌面打包，切换整栈的收益尚未由延迟数据证明。

|方式|序列化、流与大文件|并发、边界与故障|调试、三端分发及本项目代价|
|---|---|---|---|
|现行 Rust sidecar + HTTP/SSE|JSON 对小命令够用。SSE 可传阶段与增量。当前原 PDF 单独 IPC 读成字节，读大页需减复制|进程故障可隔离；Main 关 stdin 触发退出；本机端口需令牌，业务服务必须只绑定环回|已有 Axum、模拟 HTTP 模型、集成测试与 builder。最少改动。优先测 DB/模型/UI，避免先改协议|
|N-API/napi-rs|可用原生缓冲区降低复制；流背压和 Abort 语义要自建|加载在主进程会扩大原生崩溃影响；计算要放线程池或独立 utility|多平台预构建/签名和 Electron 原生依赖测试；适合经剖析证明的窄编解码器|
|gRPC + sidecar|二进制、双向流、schema 明确。不能自动消除将整 PDF 载入的成本|可复用进程隔离，需解决取消、流控与版本|引入 protobuf、客户端与开发工具；多个外部客户端有刚需时再做|
|stdio 多路复用|无监听端口。需自建 request id、帧上限、stderr 隔离、背压和大文件旁路|并发工作可在 Rust 内实现；阻塞 stdout 会影响其他请求|三端都有；已有提取 worker 与 MCP 在用，仅将其局部复用|
|Named Pipe / Unix Domain Socket|仍可承载 HTTP/二进制；大文件仍应走专用 reader|OS 权限模型各异，重启清理、命名、并发客户端需实测|替换传输层但复用领域接口；Windows ACL、Unix 文件路径、已有 harness 需专项验证|
|Electron IPC 直接暴露底层服务|结构化克隆可送字节。通用文件系统/任意命令会让前端权限过大|保留可信窗口/主 frame 校验、显式 verb 与订阅清理|继续让 Main 持有令牌与系统凭据。只增资源句柄、明确路由与相应契约测试|

实证入口在 `apps/desktop/electron/core-process.cjs::CoreProcess`、`preload.cjs`、`policy.cjs::validateRequest/validateStream`、`crates/notebook-core/src/main.rs::run_server` 和 `live_chat.rs::stream_chat`。大文件应按 asset id 使用只读、限类型、范围读取的 app 协议，按页/瓦片定位；不得向 renderer 提供任意路径。协议授权要绑定工作区与来源，处理恢复后句柄失效；一次加载小文件继续兼容旧接口。

## 数据层的选择

|技术|适合的工作|成本与引入条件|决定|
|---|---|---|---|
|SQLite + 本地文件系统|笔记本、权限、消息、引用、元数据、任务、草稿、设置。不可变原件与媒体放受管理目录|单写连接和长事务会争锁；数据库事务不能自动覆盖文件操作，必须有暂存提交和启动对账|沿用 WAL、事务、现有 VACUUM INTO 备份；引入版本表、索引代际、哈希与垃圾回收|
|SQLite FTS5|本地持久化 lexical 索引、词项过滤和 BM25|默认 unicode61 对混合中文、基因名、带连字符标识的行为需金标题验证。优先 tokenize 后建索引，保留原文偏移。验证 bundled SQLite 的实际编译选项|首选 A/B 原型，先 SQL 范围下推，比较 P95 和 Recall|
|Tantivy|更灵活的分析器、字段、增量倒排与大集合检索|新索引文件、备份重建、删除一致性与原生打包|FTS5 难以达成中文/结构化检索目标时再并测|
|LanceDB|本机列式向量检索、大语料候选|新依赖体积，向量过滤、版本切换、删档泄漏与重建成本需检验|只作为可重建派生索引，先和 SQLite 精确扫描同库对照|
|Qdrant|多客户端共享的专用向量服务|常驻服务、端口、升级、备份和普通桌面部署复杂度|作为未来显式远程插件；单机首发省去额外服务|
|DuckDB|宽表分组、统计、离线查询 Parquet/CSV|嵌入式分析引擎；若开放 SQL，必须限制文件、扩展、网络、时间和输出|数据表任务引入只读快照分析器，初期用允许的聚合计划|
|SurrealDB|统一图/文档查询；也可嵌入 Rust|已有业务和迁移是 SQLite，换库要重做引用与备份；上游使用 SurrealDB server 不代表嵌入不可行|保留数据交换适配；暂不更换本地事务底座|

**恢复协议。** 元数据是真值，原件内容寻址。写临时文件、校验大小与哈希，原子安装后事务发布引用；异常残留由启动扫描对账，先标记，再在无引用且超过保留期后清理。构建新索引 generation，与来源版本/模型 fingerprint 对齐，事务切换 active 指针；错误时旧代继续查询。老备份没有原件时明确保持 `snapshot_only`。自动备份以空闲/配额策略调度现有一致性快照，恢复必须覆盖附件、旧引用、静默掉电等场景。

技术资料核实于 2026-12-07。[Electron 安全边界](https://www.electronjs.org/docs/latest/tutorial/security) · [SQLite FTS5](https://www.sqlite.org/fts5.html) · [SQLite 快照](https://www.sqlite.org/backup.html) · [Tantivy](https://docs.rs/tantivy/latest/tantivy/) · [DuckDB](https://duckdb.org/docs/stable/) · [LanceDB](https://github.com/lancedb/lancedb) · [Qdrant](https://qdrant.tech/documentation/quickstart/) · [SurrealDB 嵌入式](https://surrealdb.com/docs/reference/rust/embedding)。
