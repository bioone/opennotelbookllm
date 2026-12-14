# 19　开源资产、商业再分发与发布证据

核实日为 **2026-12-07**。把参考设计、复制进仓库的文本/测试、最终随安装包交付的二进制和权重分别核对。法律条件依据下列许可证原文，本次结论的范围是已读源码、manifest、lockfile 和打包配置；没有取得三端最终安装物，不能给整个依赖树作已完成合规的认证。

## 已能核实的归属

| 对象 | 固定证据 | 交付动作 |
|---|---|---|
| Open Notebook | 冻结 `ef2ef536…` 的 LICENSE 是 MIT，版权人为 Luis Novo（2024）。上传包的 `LICENSE`、`migration/text-utils/LICENSE-UPSTREAM` 与上游许可证逐字节 SHA-256 均为 `5262176eef0dc9e46c8825249000585f115b7ef5fab500bf1f530717bf2ce0b9`。[LICENSE](https://github.com/lfnovo/open-notebook/blob/ef2ef536f0a22af363c03429333af699f0e643ca/LICENSE) | 可复制、修改、合并、再许可、出售副本。分发副本或实质部分时保留版权与许可通知。对实质复制或翻译的模板、测试与移植代码，建立上游 SHA、原路径、修改摘要以及随包声明。[MIT 正文](https://opensource.org/license/mit) |
| 迁移工具和夹带源码 | 上传包 `migration/text-utils/upstream.json` 的 `text_utils.py` SHA-256 为 `d79dab560c9575cd8e98797cf24b9a7742892fd337892a87e4a0cd3fe629ec59`，本次与公开提交的文件及本地副本均相符。根 Cargo 实际链接该目录的 native Rust crate。包内 notices 记录 rust-anything 5.1.1 是迁移工具。[text_utils.py](https://github.com/lfnovo/open-notebook/blob/ef2ef536f0a22af363c03429333af699f0e643ca/open_notebook/utils/text_utils.py) | 固定 Python 输入和行为回放证据有价值。运行 CLI 生成代码与分发 CLI 本体的交付范围不同；对生成物内保留的上游表达/模板继续按实际来源署名。 |
| 上游调用的 Python 库 | 以 uv.lock 的具体版本查 PyPI，content-core 2.3.0、esperanto 2.28.0、podcast-creator 0.13.1、surreal-commands 1.3.1 各自公开标注 MIT。[uv.lock](https://github.com/lfnovo/open-notebook/blob/ef2ef536f0a22af363c03429333af699f0e643ca/uv.lock) | 行为映射和 Rust 重写可先行。若实际打包 Python 扩展，按 wheel 原件和转依赖采集 license、NOTICE、本地模型条款。 [content-core](https://pypi.org/project/content-core/2.3.0/) · [Esperanto](https://pypi.org/project/esperanto/2.28.0/) · [podcast-creator](https://pypi.org/project/podcast-creator/0.13.1/) · [surreal-commands](https://pypi.org/project/surreal-commands/1.3.1/) |
| SurrealDB | 上游 Compose 采用 `surrealdb/surrealdb:v2`。引擎与 SDK 的许可分别定义；官方说明核心使用 BSL 1.1，SDK 为各自项目的 Apache 2.0 或 MIT。[docker-compose.yml](https://github.com/lfnovo/open-notebook/blob/ef2ef536f0a22af363c03429333af699f0e643ca/docker-compose.yml) | 如改为嵌入或再分发，须锁镜像 digest/引擎版本，再查该版本 LICENSE、Additional Use Grant、Change Date、用途。当前 Rust 客户端实际使用 bundled SQLite；SQLite 引擎本身为 public domain，Rust binding 仍按自身许可证。[SurrealDB 许可](https://surrealdb.com/license) · [SQLite 版权](https://www.sqlite.org/copyright.html) |
| Rust 文档/音频 | `crates/notebook-doc-import/Cargo.toml` 依赖 office_oxide，lock 为 0.1.17，可选 MIT 或 Apache-2.0；`licenses/office_oxide-MIT.txt` 已附版权。音频 crate 用 hound 3.5.1（Apache-2.0）、symphonia-core/bundle-mp3 0.6.1（MPL-2.0）。 | 采用 MIT 分支的 office_oxide 保留已附声明。对 MPL 覆盖文件的可执行分发，告知接收方可如何取得相应源代码并按 MPL 提供其修改；MPL 文件级边界允许与其他许可代码组成较大作品。对 Hound 随附 Apache 许可及适用 notice。[office_oxide](https://github.com/yfedoseev/office_oxide) · [Hound](https://github.com/ruuda/hound) · [Symphonia](https://github.com/pdeljanov/Symphonia) · [Mozilla MPL FAQ](https://www.mozilla.org/en-US/MPL/2.0/FAQ/) |
| Electron、Chromium、React、PDF.js、Lucide | 上传 lock 记录 Electron 45.6.1、React 19.3.1、@napi-rs/canvas 1.2.1 为 MIT，pdfjs-dist 6.5.438 为 Apache-2.0，lucide-react 1.87.0 为 ISC。Chromium 内含多个第三方组件。 | 使用已下载的实际发布物清单保留 Electron、Chromium、Node/vendored 库与 native canvas 的第三方 notices。JS 经 Vite 打成 bundle 后，最终安装包同样需要可查的归属。Apache-2.0 分发时附许可、保留应保留的声明、修改文件注明变更；若上游含适用 NOTICE 按第 4 条处理。[Electron LICENSE](https://github.com/electron/electron/blob/main/LICENSE) · [PDF.js LICENSE](https://github.com/mozilla/pdf.js/blob/master/LICENSE) · [Apache 第 4 条](https://www.apache.org/licenses/LICENSE-2.0) |
| OCR 引擎与权重 | JS 与 WASM 核心包声明 Apache-2.0。lock 里 `@tesseract.js-data/{eng,chi_sim}@1.0.0` 的 npm 包元信息为 MIT；`electron/ocr.mjs:76` 复制其中 `4.0.0_best_int` traineddata，`THIRD_PARTY_NOTICES.md` 引到 Tesseract 数据项目的 Apache-2.0。 | 包装代码与内含数据的权利来源要分列。为实际随包的两份模型建立文件哈希、上游精确来源、许可及 NOTICE；仅有 npm 包单行 SPDX 不能证明训练数据授权链。未在本次实际安装物逐字节核实该数据与权重上游的对应。[Tesseract.js LICENSE](https://github.com/naptha/tesseract.js/blob/master/LICENSE.md) · [tessdata_best LICENSE](https://github.com/tesseract-ocr/tessdata_best/blob/main/LICENSE) |
| 未来媒体渲染、模型服务 | FFmpeg 的许可证与具体编译/链接方式、可选 GPL 组件及 nonfree 配置相关。模型权重/音色、云模型 API 合同和用户导入文献图表各有自己的分发权利。 | FFmpeg 若随包，记录 build config、依赖、对应源码与交付方式；先确认拟使用编码器的分发条件。外部模型服务给出供应商、输入/输出及费用，模型和字体按版本建清单。上游 MIT 对 Google 品牌标识和用户上传论文配图没有授予权利。[FFmpeg 官方说明](https://ffmpeg.org/legal.html) |

## 本仓库可定位的发布缺口

`scripts/builder-config.cjs:6–12` 将应用根目录设为 `apps/desktop`，files 列出 dist、electron、package.json；extraResources 明列 Rust 可执行、office_oxide MIT 与 tesseract Apache 文件。根目录 `LICENSE`、`THIRD_PARTY_NOTICES.md`、Symphonia 对应版本源代码取得说明，没有出现在该显式复制清单。electron-builder 自带/其他依赖默认纳入哪些 notices 尚需对实际解包结果确认。该结论针对打包配置，可据此修复；未将未经检查的 installer 定性为已侵权。

根 `package-lock.json` 的 packages 有 **482** 个路径键（含根、workspace、可选平台和开发依赖），Cargo.lock 有 **287** 个 package 条目。这两个数不能加总作为实际分发组件数。npm 中以 MPL-2.0 标记的 12 项均为 lightningcss 及其平台包，lock 中标 dev；Rust 音频对 Symphonia 有生产路径。应按打包对象确定需要支持的源码/声明，避免对所有平台和构建工具一律作运行时分发判断。

## 可验收的发布步骤

1. 以安装包平台/架构为单位生成 manifest。Rust 从实际编译 target 的 cargo metadata、features 以及 crate 中原始 LICENSE/NOTICE 出发；JS 从生产依赖、renderer bundle、asar/unpacked、native 模块出发；另外枚举 Chromium、WASM、字库、模型和随附独立二进制。
2. 为每个实际分发项目记录 `component,version,source,license_expression,files,notices,corresponding_source`；处理多许可的实际选项。保留上游历史版权与本项目新增贡献的归属。对未能识别的许可证记录待核并由发布负责人处理。
3. 通过打包配置把聚合 notices、项目和上游许可、MPL 源码访问说明放入安装包的可浏览目录，增加“关于/第三方许可”入口。优先用固定源码归档或受维护的长期地址；若修改 MPL 文件，所给来源包含实际修改版。确认每个需保留的 NOTICE 和实际交付版本一致。
4. CI 解包三端成品，验证 notices/模型哈希与 manifest，抽查一份原生依赖和一份模型可从界面追到许可证。保存 Windows/macOS/Linux 各自分发物哈希、平台、版本和证据，作为每次发布可复验的输入。

目前有上游许可正文和迁移来源链，适合继续开发。履行到“成品可验证”仍取决于实际安装包、最终功能组合与模型授权范围。
