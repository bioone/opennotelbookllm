# 开源采用与分发清单

本章是源码许可事实和工程检查范围，不能代替对具体商业分发场景的法律结论。目标是让agent在采用代码/组件时有可追溯来源，发布时不把顶层LICENSE当全部依赖许可。

## 已核实的上游

[DeepTutor LICENSE](https://github.com/HKUDS/DeepTutor/blob/9fb92e0e84b9c5bebf684438964a3750c2a4ec5d/LICENSE)为Apache-2.0；[Open Notebook LICENSE](https://github.com/lfnovo/open-notebook/blob/6590c0514ab57cfccad6b3a72ba63d6da474b164/LICENSE)为MIT。固定blob SHA在upstream_refs.json。

独立实现架构思路、直接移植实质代码、安装第三方二进制、分发模型/声音/素材应分别记录。直接采用时保留适用版权/许可/NOTICE与修改说明；顶层MIT/Apache不能自动覆盖依赖、模型权重或远端服务条款。

## 当前项目的改进和缺口

本版DISTRIBUTED_COMPONENTS从单组件扩到9项，包含Electron/Chromium/React、Tesseract/OCR数据和Symphonia等，并增加源码供给说明与负例。应认可R2-T23的进展。

但该清单是人工声明投影，未从实际installer/asar/resources枚举所有组件和transitive依赖。Chromium版本使用Electron版本值，不能当实际Chromium版本。还没有本轮目标平台成品与源码绑定的完整分发验收。

具体版本、路径与许可证必须由build实际产物导出，不在报告中臆测所用FFmpeg编译选项或将系统ffmpeg当产品分发物。字体、OCR训练数据、媒体encoder和未来可选Python/Manim依赖都需按实际采用记录。

## 发行验收

R3-T22要求：构建环境与锁、源码树摘要、installer/核心二进制/resource摘要、实际组件名版本、许可证文件和源码供给一一对应。缺一组件声明/许可或需要的对应源码时门禁失败。

干净目标机安装→启动core→导入资料→引用/成果读取→升级/回滚→卸载分别保存回执。自动更新参考DeepTutor manifest协议/签名/平台架构/摘要/staging，但必须测试本产品自己的产物，不能复用上游发布成功证据。

未来模型服务、外部工具或发布站点还有各自授权和服务条件。未采用的依赖无需现在捆绑；主产品可以保持无Python必需运行时。
