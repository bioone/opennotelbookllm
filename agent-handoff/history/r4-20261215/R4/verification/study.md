# 学习长文样稿与拟议契约验证

2026-12-15。验证对象为本包独立 [Study.html](../Study.html)、[ArticleSpec/v1](../contracts/article_schema.json) 与 [三块样例](../examples/article.json)。没有修改桌面生产代码。这两个验证脚本彼此独立，HTML 样稿没有通过该 JSON 生成。

## 已执行

系统默认 Chromium 启动器缺少实际二进制，改用隔离目录安装的 `@sparticuz/chromium@158.0.1`。Python 3.12、Playwright Python、jsonschema Draft 2020-12。用临时目录的 Headless Chromium 从 file URL 打开，离线模式，未加载第三方资源。可在解压后的评审包根目录运行。

```bash
python verification/check_study.py /path/to/chromium
python verification/check_article.py
```

若已装 Playwright 自带浏览器，可省略第一条的路径参数。复跑请保留 HTML 原始 LF 字节，页面 SHA-256 用于核对样稿身份。环境和字体不同会改变打印字节数。下列为本次运行输出。

```text
Study.html sha256 72a430eaa046e4bda21822d0a9024eb6b1174c821ea643447178802830bae8ca
PASS script + style hashes
Playwright 1.62.0 Chromium 158.0.8127.0
PASS widths 320,375,720,910,911,1024,1155,1231,1280,1400,1728 px
PASS strategies × folds, all 50 cells, scores, overlap
PASS depth keyboard, anchor links, evidence, 3 transfer responses
PASS notes download as text, print job returned PDF bytes 784544
PASS no-JS fallback, no console errors or automatic network requests
PASS 1 valid example and 10 negative cases
```

- 浏览器检查包含两种分折 × 五个测试折、50 格对应位置、训练测试重叠、10 条的准确率、键盘展开与收起、引用跳转、3 种迁移反馈、文本笔记下载、重新打开无笔记和禁用 JS 时的正文与文献回退。11 档宽度检查整体和主要交互区无水平溢出，人工另看过宽屏及窄屏截屏。正文侧注有意在宽屏栏外展示，几何测试按整体页面宽度判断。
- 运行中监听的页面网络请求没有出现 HTTP、HTTPS 或 WebSocket 外连。没有点击外部文献链接。页面在浏览器中选择外部文献会联网，界面已标明。
- 契约检查包含未知块、额外属性、错误组数、演示误绑论文、失联的主张或证据、事实缺出处、重复 ID、空回退和越界答案。没有检验科研主张蕴含、真实数据库归属或受保护内容发布。

## Not Run

未做真人学习效果、读屏器、跨操作系统和其他浏览器、Electron 宿主集成、任意不可信输入的安全认证、产品级 PDF 分页及视觉对比。只检查浏览器能产出 PDF 字节。独立页没有模型或线上服务，不支持跨次自动续读、原 PDF 框选、持续保存、证据变动发现、自动改写与回退。产品版所需接口见 [设计章](../10_INTERACTIVE_LEARNING_WEB.md)。
