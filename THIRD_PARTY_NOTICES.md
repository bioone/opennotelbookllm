# 来源与许可

本项目是非官方的独立桌面实现。上游是 [lfnovo/open-notebook](https://github.com/lfnovo/open-notebook/tree/ef2ef536f0a22af363c03429333af699f0e643ca)，提交 `ef2ef536f0a22af363c03429333af699f0e643ca`，版本 1.16.0。上游版权为 Copyright (c) 2024 Luis Novo，使用 MIT 许可，完整许可保存在 `LICENSE` 和 `migration/text-utils/LICENSE-UPSTREAM`。项目没有宣称与 Google 或上游维护者存在官方合作或背书。

`migration/text-utils/text_utils.py` 是上游 `open_notebook/utils/text_utils.py` 的固定版本，用于行为对照；源文件路径和 SHA-256 见 `migration/text-utils/upstream.json`。已迁移 Rust 逻辑、生成的回放工程和验证范围见该目录 `README.md`。生产核心只编译其中的纯 Rust crate。

迁移工具为 [erkamyaman/rust-anything](https://github.com/erkamyaman/rust-anything)，本次使用 5.1.1，工具按 MIT 或 Apache-2.0 授权。源码包包含项目的迁移证据和生成的 harness，不包含 CLI 自身的可执行文件。

本地 DOC、PPT、XLS 二进制文本提取使用 [office_oxide](https://github.com/yfedoseev/office_oxide)（MIT 或 Apache-2.0）。本项目随桌面包分发其 [MIT 许可及版权声明](licenses/office_oxide-MIT.txt)；不包含 Microsoft Office、WPS 或 LibreOffice。本地 WAV/MP3 音频归一化预处理（`notebook-audio-preprocess`）使用 [Hound](https://github.com/ruuda/hound)（Apache-2.0）与 [Symphonia](https://github.com/pdeljanov/Symphonia)（MPL-2.0）。

Electron、React、PDF.js、Lucide、Rust crates 与 npm 依赖各自保留自己的许可。完整版本见 `Cargo.lock` 与 `package-lock.json`。本文是项目来源说明，不替代第三方依赖自带的许可和 notices。桌面分发的 Electron/Chromium notices 应随所用平台的打包结果一并保留。

R2-T23：随包分发的机器可读组件清单见 [`licenses/DISTRIBUTED_COMPONENTS.json`](licenses/DISTRIBUTED_COMPONENTS.json)（组件、版本来源、许可、分发位置、notice 与摘要），MPL-2.0 对应源码的获取方式见 [`licenses/CORRESPONDING_SOURCE.md`](licenses/CORRESPONDING_SOURCE.md)；`scripts/verify-bundled-licenses.mjs` 在 `npm run test:release` 中逐组件核验，缺 notice 或 notice 字节被改都会使门禁失败。

扫描件 OCR 使用 [Tesseract.js](https://github.com/naptha/tesseract.js) 及其 WebAssembly 核心（Apache-2.0）。应用随附 [Tesseract 语言训练数据](https://github.com/tesseract-ocr/tessdata_best) 的英文与简体中文模型，并在本机处理图像。桌面包在 `licenses/` 中分发 OCR 的 Apache-2.0 许可。
