# Open Notebook · 品牌标识资产

三个方向的标识提案，全部为手写矢量 SVG（无位图内嵌），可直接用于桌面端、安装包与对外材料。

**当前状态：三版均为候选，尚未替换应用内品牌区，也未接入打包配置。请先定方向。**

## 三个方向

| 方向 | 名称 | 一句话 | 正面 | 代价 |
| --- | --- | --- | --- | --- |
| **A** | 折角的那一页 `DOG-EAR` | 折角是读书人几百年的标记动作：「这一句，我记住了。」 | 与产品主张最贴合，16px 任务栏仍成立，最适合做应用图标 | 「文档」形在软件里常见，靠折角与配色区分 |
| **B** | 引号框 `QUOTE FRAME` | 凡引用，必加引号。把「」直接当作标识 | 识别度最高、最小尺寸最稳，学术与编辑气质 | 不含「笔记本」意象，需靠字标说明品类 |
| **C** | 摊开的笔记本 `OPEN SPREAD` | 两页摊开、中缝留一道纸色细缝，打开就能继续写 | 品类一眼可辨，最亲和 | 「打开的书」形最拥挤，16px 下细节会糊成色块 |

三版共用的叙事：**每一条结论，都能回到原文那一句。** 区别只在于由谁来说 —— 折起的那一页、引号本身，还是摊开的笔记本。

## 文件清单（每个方向结构相同）

```
candidates/<方向>/
  symbol.svg          图形标志主文件（viewBox 0 0 32 32，透明，可无限缩放）
  lockup.svg          横版组合：图形 + 字标（字标为真实字形轮廓，非 live text）
  appicon.svg         应用图标，圆角 115/512（macOS / Linux / 网页）
  appicon-square.svg  应用图标，全出血方版（供 Windows .ico 使用）
  mono-ink.svg        单色版，用于浅色底
  mono-paper.svg      单色版，用于深色底
  appicon-{16,24,32,48,64,128,256,512}.png
  symbol-256.png  lockup-2x.png  mono-ink-256.png  mono-paper-256.png
```

完整提案板：`brand/logo-proposal.png`（3202×5194，1600 CSS px @2x）

## 配色 · 只新增一个颜色

| 名称 | HEX | 用途 | 来源 |
| --- | --- | --- | --- |
| 品牌绿 | `#446B4F` | 主色 | 桌面端既有样式变量 `--green` |
| 正文墨色 | `#263A32` | 字标、单色版 | 桌面端既有 `--ink` |
| **证据琥珀** | `#D19A3E` | **唯一新增色**，只用于「被引用的那一处」 | 本次新增 |
| 暖白纸 | `#FBFCF8` | 画板与图标底色 | — |
| 浅灰绿 | `#E5ECDC` | 侧边栏品牌区底色 | 桌面端既有品牌区底色 |

## 使用规则

- **安全边距**：图形四周至少留出图形宽度的 1/4；字标与图形间距不小于图形宽度的 0.4 倍。
- **最小尺寸**：A / B 可用到 16px；C 建议不小于 24px。
- **深色界面**：统一用 `mono-paper`；不要直接把彩色版放在深色底上。
- **应用图标**：Windows 用 `appicon-square.svg` 生成 `.ico`；macOS / Linux / 网页用圆角版。

## ⚠️ 字标授权注意事项（发布前必须处理）

字标轮廓目前取自 **Segoe UI Semibold**（`C:\Windows\Fonts\seguisb.ttf`）。它是 Windows 系统字体，**不可随产品分发**。发布前请二选一：

1. 改用桌面端样式表里首选的 **Inter**（SIL OFL，可自由分发）重新生成轮廓：
   `python brand/tools/ttf-outline.py <Inter-SemiBold.ttf> "Open Notebook" -5 brand/build/wordmark-path.svg`，然后 `node brand/tools/build.mjs`；
2. 或在正式物料里把字标还原为 live text（`font-family: Inter, "Segoe UI", ...`）。

图形标志本身不含任何字体数据，可以自由使用。

## 重新生成

```powershell
# 1. 字标轮廓（依赖 Python 3，无需第三方库）
python brand/tools/ttf-outline.py C:\Windows\Fonts\seguisb.ttf "Open Notebook" -5 brand/build/wordmark-path.svg

# 2. 从手写 symbol.svg 生成全部变体与 PNG
node brand/tools/build.mjs

# 3. 小尺寸对照表
node brand/tools/contact-sheet.mjs

# 4. 提案板 HTML → PNG（Electron；注意本机需先清掉 ELECTRON_RUN_AS_NODE）
node brand/tools/board.mjs
$env:ELECTRON_RUN_AS_NODE = $null
& node_modules\electron\dist\electron.exe brand\tools\capture.cjs brand/build/board.html brand/logo-proposal.png 1600

# 5. 结构校验（尺寸 / 纸白 / 墨色 / 绿 / 琥珀覆盖率，无需看图）
node brand/tools/verify-board.mjs brand/logo-proposal.png
```

`symbol.svg` 是唯一需要手工编辑的源文件；其余全部由它派生，因此不会出现变体与主文件不一致的情况。

## 尚未完成（等方向确定后）

- 替换 `apps/desktop/src/App.tsx:607` 侧边栏品牌区的 lucide `BookOpen` 占位图标。
- 在 `scripts/builder-config.cjs` 中接入应用图标（目前未配置，打包产物用的是 Electron 默认图标）。
- 生成 `.ico` / `.icns`。
- 按选定方向裁掉另外两个方向，并把资产整理进最终目录。
