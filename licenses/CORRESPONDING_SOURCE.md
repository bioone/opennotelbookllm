# 对应源码与第三方声明

本文件是桌面分发物中第三方组件的**对应源码（corresponding source）获取说明**与许可清单入口。
它伴随安装包分发（`resources/licenses/`），并由 `scripts/verify-bundled-licenses.mjs`
按 `licenses/DISTRIBUTED_COMPONENTS.json` 逐组件核验版本来源、notice 位置与字节摘要。

记录日期：2026-12-11。当前核验范围：Windows 解包版（`release/win-unpacked/` 或 `ON_PACKAGED_DIR`）；
macOS 与 Linux 安装物未验，另标 Not Run。

## Mozilla Public License 2.0（MPL-2.0）组件

Rust 核心静态链接了 Symphonia 的以下 crate，许可为 MPL-2.0：

| crate | 版本 | crates.io 对应源码 | 校验 |
|---|---|---|---|
| `symphonia-core` | 0.6.1 | https://crates.io/api/v1/crates/symphonia-core/0.6.1/download | Cargo.lock 的 `checksum` |
| `symphonia-bundle-mp3` | 0.6.1 | https://crates.io/api/v1/crates/symphonia-bundle-mp3/0.6.1/download | Cargo.lock 的 `checksum` |

获取方式（任选其一，均无需付费或注册）：

1. 用锁定版本还原源码：在仓库根目录运行
   `cargo fetch --locked`，随后源码位于
   `$CARGO_HOME/registry/src/*/symphonia-core-0.6.1/` 与
   `…/symphonia-bundle-mp3-0.6.1/`（Windows 默认 `%USERPROFILE%\.cargo\registry\src\`）。
2. 直接下载上表 crates.io 的 tarball；`sha256` 与 `Cargo.lock` 中对应 `checksum` 一致即同一份源码。
3. 上游仓库标签：https://github.com/pdeljanov/Symphonia/tree/v0.6.1

Symphonia 源码本身未做修改；本项目只以 Cargo 依赖形式编译。MPL-2.0 的完整文本见同目录的
`licenses/symphonia-MPL-2.0.txt`（也随包分发）。如需要上述源码的其他介质副本，可通过项目仓库
issue 提出，我们将以同等可获取的方式提供。

## 其他分发组件

每个分发组件的版本来源、归属、许可与 notice 位置见 `licenses/DISTRIBUTED_COMPONENTS.json`：

- `tesseract.js`（Apache-2.0，`licenses/tesseract-Apache-2.0.txt`）
- `@tesseract.js-data/eng`、`@tesseract.js-data/chi_sim`（OCR 模型，MIT，`licenses/tesseract-data-MIT.txt`）
- `symphonia-core`、`symphonia-bundle-mp3`（MPL-2.0，见上文与 `licenses/symphonia-MPL-2.0.txt`）
- `electron`（MIT，安装包根目录的 `LICENSE.electron.txt`，由 electron-builder 随包生成）
- `chromium`（BSD-3-Clause 等，安装包根目录的 `LICENSES.chromium.html`，随 Electron 捆绑）
- `react`、`react-dom`（渲染层依赖，MIT，`licenses/react-MIT.txt`、`licenses/react-dom-MIT.txt`）

`THIRD_PARTY_NOTICES.md` 是面向读者的项目来源说明；本文件与 SBOM 是随包分发、可机器核验的版本。
