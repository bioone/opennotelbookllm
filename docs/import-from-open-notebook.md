# 把现有 Open Notebook 的资料、笔记迁入 Rust 桌面版

适用于可访问的原版 **1.16.0 REST API**。转换工具读取一个选定笔记本，把其中每份来源的 `full_text`、标题、URL 与笔记文本带到本地，生成 Rust 桌面版可以导入的 JSON 文件。它不会修改现有桌面数据库，不需提供 LLM 凭据、启动向量服务或重新调用模型。

## 操作

在本项目源码目录中，确保已经构建本机 Rust 核心（`npm run build:core`）。默认原版 API 地址为 `http://127.0.0.1:5055`。如果服务启用了密码保护，请让当前终端通过 `OPEN_NOTEBOOK_PASSWORD` 环境变量提供密码；不要把密码拼接到地址或命令行参数中。远程地址必须使用 HTTPS；`--url` 可指定原版 API 的地址或 `/api` 路径。

```bash
node scripts/import-upstream.mjs --list
node scripts/import-upstream.mjs --notebook "notebook:实际ID" --out migrated-notebook.json
```

可选：`--core` 指定当前操作系统的 `open-notebook-core` 可执行文件。没有指定时，先检查 `ON_CORE_BIN` 环境变量，再按照 `target/release`、`target/debug` 的顺序查找。`--list` 不传 `archived` 过滤条件，默认同时列出已归档和未归档笔记本。上游没有运行在默认地址时，在两条命令中都加 `--url`。

成功后，在 Rust 桌面端打开「导入备份」，选择生成的 JSON。系统创建一个新笔记本；输出工具拒绝覆盖已有文件。转换在独立临时数据库内运行，退出后删除临时数据库。输出用同目录临时文件和硬链接原子发布；目标文件系统必须支持普通文件硬链接（例如 NTFS/ext4/APFS）。

## 实际迁移范围

| 原版数据 | Rust 桌面版结果 |
| --- | --- |
| 笔记本名称、说明、归档标志 | 保留；原版 ID 及时间写入迁移记录，原生 ID 和数据库记录时间重新生成。 |
| 来源的已提取正文 | 使用原版的 `full_text`，中文和换行按原样送入 Rust 核心重新分块；不重新抓网页。 |
| 网页 URL、Markdown 文件名、其余文件 | 有 `asset.url` 的来源保留 URL，作为网页文本；Markdown 后缀作为 Markdown；PDF 等其它文件使用已提取的纯文本。**没有原 PDF 页码或坐标，不生成虚构页码。** |
| 人工笔记、AI 笔记 | 正文原样保留，分别映射为 `manual`、`answer`。空标题使用上游 ID，`null` 正文映射为空字符串；遇到这些字段或未知类型，在报告中标出。 |
| 来源标识、原显示名、URL、主题、原文件名及笔记标识 | 新增一条「Open Notebook · 迁移记录」笔记，可在重新导入后查阅。不写入原版文件系统的完整路径。相同正文与类型会被原生核心去重；每个原始来源的记录仍保留。 |
| 笔记本会话及资料洞见 | 通过可用的上游接口读取。对话按问答回合迁移，能匹配现有资料的引用重新生成。会话列表接口不可用时，迁移记录会注明。 |
| 模型设置、分析模板 | 迁移包携带脚本从上游成功转换的设置和模板。单本笔记本的普通导出不包含这两类工作区设置。 |
| 原始引用快照、向量、密钥、任务、播客、音视频及原文件附件 | 不迁移。原笔记中的旧 `[source:…]` 字符串保留原文。共享来源可在本次选中的笔记本使用。 |

来源详情必须存在、仍属于所选笔记本，且 `full_text` 非空。遇到分页重复、总数不一致、权限错误、资料还未处理完成、原生字段或容量超限时，**中止整个转换，不输出部分备份**。使用稳定的创建时间排序及 ID 次序分页；迁移期间请暂停编辑原版资料。所选笔记本最多 1,000 份来源、9,999 条用户笔记（另留一条迁移记录），最终原生 JSON 不超过桌面导出的 240 MiB 上限（原生备份导入上限 256 MiB；普通单次 `/api/sources` 写入上限仍是 32 MiB）。不会自动截断正文。

单本笔记本最多迁移 5,000 个会话，每个会话最多 10,000 轮。会话列表重复、超限，或列表中的会话无法读取时，该笔记本的转换会报错并且不生成备份。

## 原版服务读取的精确定义

脚本只向原版发送 GET，不调用增删改或执行模型的 API。原版 1.16.0 的 `GET /api/sources/{source_id}` 在返回 `full_text` 时，会在其服务端记录 `last_viewed_at`，因此原版「最近查看」顺序可能变化。若连这种元数据变动也不能接受，请对原版服务的备份副本执行转换。脚本通过 `GET /api/notebooks` 选取笔记本，不调用同样会更新最近查看时间的笔记本详情接口。

固定比对提交：[lfnovo/open-notebook@ef2ef53](https://github.com/lfnovo/open-notebook/tree/ef2ef536f0a22af363c03429333af699f0e643ca)。根据 [`api/auth.py`](https://github.com/lfnovo/open-notebook/blob/ef2ef536f0a22af363c03429333af699f0e643ca/api/auth.py)，可选认证为 `Authorization: Bearer <OPEN_NOTEBOOK_PASSWORD>`。[`notebooks.py`](https://github.com/lfnovo/open-notebook/blob/ef2ef536f0a22af363c03429333af699f0e643ca/api/routers/notebooks.py) 提供未分页的含计数笔记本列表；[`sources.py`](https://github.com/lfnovo/open-notebook/blob/ef2ef536f0a22af363c03429333af699f0e643ca/api/routers/sources.py) 使用 `notebook_id,limit,offset,sort_by,sort_order`，每次最多 100 条，再逐项读取详情；[`notes.py`](https://github.com/lfnovo/open-notebook/blob/ef2ef536f0a22af363c03429333af699f0e643ca/api/routers/notes.py) 按 `notebook_id` 返回含正文的完整笔记列表，不分页。所有 HTTP 重定向都被拒绝。

## 验证

```bash
cargo build -p open-notebook-core
node --test tests/upstream-import.test.mjs
```

测试在本机使用与固定上游契约一致的 HTTP fixture（不是运行中的上游 Python 实例），按 100 + 1 页读取 101 份来源，要求 Bearer 认证，并真实启动 Rust 核心生成原生备份，然后在第二个干净的 Rust 核心中重新导入。测试也检查无上游写请求、不生成 PDF 假页码、不持久化认证密码、遇到缺正文或计数不一致时不输出文件。
