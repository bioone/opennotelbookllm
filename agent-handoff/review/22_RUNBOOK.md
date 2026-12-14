# 重现、构建与接手命令

## 1. 先验证包

在解压后的根目录运行：

```bash
python checks/verify_delivery.py
```

它核对project原样源码、全包摘要、必需章节、JSON/CSV、任务ID/依赖、证据链接，不执行产品、不调用模型。编码后 `--structure-only` 只检查计划结构；不能再声称源码与原ZIP相同。

## 2. 建立工作环境

产品命令在project目录。依赖以两把锁与rust-toolchain为准。此次独立环境Node24.24.0/npm11.21.3/Rust1.100.1；脚本使用node:sqlite，过旧Node不能直接运行。需要已有ffmpeg等项目声明资源；不要求终端用户安装开发工具链。

```bash
cd project
npm ci --no-audit --fund=false
cargo build --locked -p open-notebook-core
npm run build:web
npm run test:desktop
npm run test:guards
npm run test:baseline
cargo test --locked --workspace --no-fail-fast
npm run test:integration
npm run test:release
```

npm的全UI串联会在首次失败后停止。本轮将package.json声明的31个脚本逐项独立跑完并保存日志，结果27/3/1。未声明的额外ui文件没有冒称全跑。具体某票优先运行受影响脚本和正常入口，避免为凑次数重复全部回归。

## 3. 诊断与正确验收

可在本包根目录运行：

```bash
python checks/run_diagnostics.py --project project --core project/target/debug/open-notebook-core
```

Windows的core参数需.exe。运行器复制诊断脚本到独立输出目录，设置项目/核心路径，保留包内原始证据。只用临时工作区与环回模型，不请求真实付费服务。它的exit0是反例观察成功，不能做修复后验收。

修复后将对应断言改成正确契约，在产品tests中保存回归；原诊断保留历史。ScopeStamp并发窗口尚无完整API竞争用例，应新增确定性屏障后才能声称动态证明。

## 4. 已知环境限制

Linux受控环境无法发现非环回接口，导致5 Rust/7集成失败；不通过绕过SSRF或注入假网卡把它们写绿。Windows安装harness在Linux为NotRun；需要真实目标机。

项目已有headless/offscreen harness绕过测试单实例锁，生产安全设置未改。隐藏窗口rAF计时与可见桌面不同；像素需要真实render完成，不能白底alpha就绪。播客测试要记录实际暂停时间和所在台词。UI仍有open gate，见第12/18章。

## 5. 实施记录

每票写源码摘要/环境/准确命令/退出码/日志/断言范围。先发外部请求再发现输入无效的负例，用本地provider计数验证0次；不能花真实费用做这些测试。真实模型基线先修grader再授权运行，费用和资料外发条件沿既有用户指令。
