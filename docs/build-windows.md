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
Get-ChildItem 'release/*.exe'
Get-FileHash -Path 'release/*.exe' -Algorithm SHA256
```

安装程序位于 `release/` 目录。`release/win-unpacked/resources/core/open-notebook-core.exe` 是同包分发的 Rust 服务。安装并打开应用后，新建笔记本，导入文本，搜索一个原文关键词并打开命中的片段。然后关闭并重启应用，验证刚创建的资料仍然存在。配置可访问的模型服务后，可以进一步验证带引用的问答。

## GitHub Actions 构建

将源码与 `.github/workflows/desktop-build.yml` 放入自己的 GitHub 仓库后，在 **Actions → Windows desktop build → Run workflow** 手动运行。相关代码的拉取请求也会触发流程。工作流在 `windows-2025` 的 x64 MSVC 环境运行 Rust、桌面、HTTP 集成和上游导入测试，然后构建 NSIS 安装程序，并核对打包后的 Rust 二进制与参与集成测试的发布版哈希相同。

任务成功后，在该次运行的 **Artifacts** 下载 `open-notebook-rust-windows-x64`。压缩包里有 `.exe` 安装程序与 `SHA256SUMS.txt`。工作流使用仓库只读权限，产物保留 14 天，默认生成未签名的安装程序。当前随源码提供的是工作流定义，这次交付未在 GitHub 托管的 Windows runner 上执行。

工作流依赖说明见 [Windows runner 工具清单](https://github.com/actions/runner-images/blob/main/images/windows/Windows2025-Readme.md)、[electron-builder 26 的 NSIS 配置](https://www.electron.build/v26/docs/nsis/) 和 [GitHub Actions 构建产物](https://github.com/actions/upload-artifact)。
