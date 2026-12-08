# 在 Windows x64 上构建桌面安装包

在 Windows x64 上从源码构建，输出包含 Electron、React 界面和 Rust 服务的 NSIS 安装程序。安装包构建完成后，使用者无需单独安装 Node.js、Rust 或 SQLite。

## 构建环境

| 工具 | 本项目使用方式 |
| --- | --- |
| Node.js 24.22.3 x64 与附带的 npm | 这个版本与项目开发验证环境和 Windows 工作流一致。`npm ci` 根据 `package-lock.json` 安装 Electron、React、Vite 和 electron-builder。 |
| Rust 1.100.1 x64 MSVC | 使用 rustup 管理，工具链名称为 `1.100.1-x86_64-pc-windows-msvc`。 |
| Visual Studio 2022 Build Tools | 安装“使用 C++ 的桌面开发”工作负载，包含 MSVC x64 工具和 Windows SDK。Rust 依赖会编译随包提供的 SQLite 和 AWS-LC 原生代码。可同时选择 C++ CMake tools，以便使用 CMake 构建环境。 |
| NASM 或 AWS-LC 的预编译汇编对象 | 使用下面的环境变量时，锁定的 `aws-lc-sys` 可在 Windows x64 非 FIPS 构建中使用包内预编译对象。机器已有 NASM 时，构建脚本优先调用 NASM。 |

安装入口和依赖说明见 [Node.js](https://nodejs.org/en/download)、[rustup](https://rustup.rs/)、[Visual Studio Build Tools](https://visualstudio.microsoft.com/visual-cpp-build-tools/) 和 [AWS-LC Windows 构建要求](https://aws.github.io/aws-lc-rs/requirements/windows)。

## 本机运行和打包

解压源码，进入包含根 `package.json` 和 `Cargo.toml` 的目录，打开 **Developer PowerShell for VS 2022**。首次构建需要联网获取 npm 包、Rust crates、Electron 运行时和 NSIS 打包工具。

```powershell
$env:RUSTUP_TOOLCHAIN = '1.100.1-x86_64-pc-windows-msvc'
rustup toolchain install $env:RUSTUP_TOOLCHAIN --profile minimal
$env:AWS_LC_SYS_PREBUILT_NASM = '1'
node --version
rustc -Vv
npm ci
cargo test --locked --workspace
npm run build
npm run test:desktop
$env:ON_CORE_BIN = (Resolve-Path 'target/release/open-notebook-core.exe').Path
npm run test:integration
npm run test:migration
npm start
```

测试使用本机临时数据和测试模型服务。`npm start` 启动应用，关闭窗口后回到终端，可以用刚构建好的发布版生成安装程序。

```powershell
$env:CSC_IDENTITY_AUTO_DISCOVERY = 'false'
npx --no-install electron-builder --config scripts/builder-config.cjs --win nsis --x64 --publish never
npm run test:packaged
node scripts/verify-bundled-licenses.mjs --package-dir release/win-unpacked --out release/license-check
Get-ChildItem 'release/*.exe'
Get-FileHash -Path 'release/*.exe' -Algorithm SHA256
```

安装程序位于 `release/` 目录。`npm run test:packaged` 使用临时用户目录启动 `release/win-unpacked/Open Notebook Rust.exe`，核对内置 Rust 核心的哈希，通过 Electron 导入一份有中文文件名和 GBK 字符映射的双页 PDF，检查页码、原件副本和重启后数据。文件选择结果由测试提供。此测试不安装或卸载 NSIS 程序，也不验证代码签名。

`node scripts/verify-bundled-licenses.mjs` 就地检查解包版里 tesseract.js 的版本、许可文件位置与其 SHA-256，缺件或字节不符时以非零退出码失败，无解包目录时以退出码 2 报 not_run 而不是通过。它只覆盖这一个组件，不生成 SBOM，也不校验许可证兼容性；未决缺口记在 `THIRD_PARTY_NOTICES.md` 与 `agent-handoff/review/19_OPEN_SOURCE_LICENSE_REVIEW.md`。

## GitHub Actions 构建

将源码放入自己的 GitHub 仓库后，可以在 **Actions → Windows desktop build → Run workflow** 手动运行。修改相关源码的 `main` 推送、拉取请求也会触发流程。工作流在 `windows-2025` 上运行 Rust、桌面、HTTP 集成、原版导入和 Electron 界面测试，再生成 NSIS 安装程序并启动未安装的打包版验收。

任务成功后，在该次运行的 **Artifacts** 下载 `open-notebook-rust-windows-x64`。压缩包里有 `.exe` 安装程序与 `SHA256SUMS.txt`。工作流使用仓库只读权限，产物保留 14 天，默认生成未签名的安装程序。以对应提交的 Actions 记录为准，不把本地通过当成远端 CI 通过。

工作流依赖说明见 [Windows runner 工具清单](https://github.com/actions/runner-images/blob/main/images/windows/Windows2025-Readme.md)、[electron-builder 26 的 NSIS 配置](https://www.electron.build/v26/docs/nsis/) 和 [GitHub Actions 构建产物](https://github.com/actions/upload-artifact)。
