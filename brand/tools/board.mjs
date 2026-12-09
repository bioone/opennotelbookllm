// Assembles the brand sheet: one HTML page inlining the real shipped SVGs and the
// real exported PNGs, so the sheet cannot drift from the assets it documents.
// Rendered to PNG by brand/tools/capture.cjs (Electron, 2x device scale).
//
// Two things this file has to get right:
//
//  * SVG <style> is document-scoped, and so are <defs> ids. Inlined naively, the
//    last inline wins for the whole page and the mono / icon tiles quietly render
//    the colour artwork instead of their own. Every inline therefore goes through
//    `inline()` below, which prefixes its rules with a private scope class and
//    renames its gradient id. This bug was live in the three-candidate board.
//
//  * The sheet is read on screen (design studio + PNG) as well as exported, so
//    nothing sits below 12px and no grey falls under 4.5:1.
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chrome, palette, paletteOrder } from './palette.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const brand = resolve(here, '..')
const assets = join(brand, 'assets')
const read = file => readFileSync(file, 'utf8')
const png = file => `data:image/png;base64,${readFileSync(join(assets, file)).toString('base64')}`
const ico = file => `data:image/x-icon;base64,${readFileSync(join(assets, file)).toString('base64')}`

// Fold the real Inter outlines' typeface into the sheet, so its headings are set
// in the same face as the wordmark instead of falling back to a system font.
const interFont = readFileSync(join(brand, 'fonts', 'Inter-SemiBold.ttf')).toString('base64')

function inline(file, scope) {
  return read(join(assets, file))
    .replace(/<\?xml[^>]*\?>/, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<title>[\s\S]*?<\/title>/, '')
    .replace('<svg', `<svg aria-hidden="true" class="${scope}"`)
    .replace(/<style>([\s\S]*?)<\/style>/, (match, css) => `<style>${css.replace(
      /([^{}]+)\{([^}]*)\}/g,
      (rule, selectors, body) =>
        `${selectors.trim().split(',').map(s => `.${scope} ${s.trim()}`).join(', ')} { ${body.trim()} }`
    )}</style>`)
    .replace(/id="field"/g, `id="field-${scope}"`)
    .replace(/url\(#field\)/g, `url(#field-${scope})`)
}

const human = bytes => (bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`)

// The shipping manifest is read off the directory, so it cannot go stale.
const files = readdirSync(assets).sort().map(name => ({ name, bytes: statSync(join(assets, name)).size }))
const pick = names => names.map(name => files.find(file => file.name === name)).filter(Boolean)
const manifest = [
  ['手写源文件', pick(['symbol.svg'])],
  ['由它派生的矢量', pick(['lockup.svg', 'appicon.svg', 'appicon-square.svg', 'mono-ink.svg', 'mono-paper.svg'])],
  ['PNG 导出', files.filter(file => /\.png$/.test(file.name))],
  ['图标容器', pick(['icon.ico', 'icon.icns'])],
].map(([title, group]) => ({ title, group, bytes: group.reduce((sum, file) => sum + file.bytes, 0) }))

const tiles = [
  { label: '图形标志', className: 'box96', body: inline('symbol.svg', 's-mark') },
  { label: '横版组合', className: 'wide box56', body: inline('lockup.svg', 's-lockup') },
  { label: '应用图标', className: 'box96 dark', body: inline('appicon.svg', 's-appicon') },
  { label: 'Windows · icon.ico', className: 'box64', body: `<img src="${ico('icon.ico')}" width="64" height="64" alt="">`, note: '含 16 / 24 / 32 / 48 / 64 / 128 / 256 七档' },
  { label: 'macOS · icon.icns', className: 'box64', body: `<img src="${png('appicon-512.png')}" width="64" height="64" alt="">`, note: '含 32 到 1024px，预览为其中的 512px' },
  { label: '单色 · 浅底', className: 'box96', body: inline('mono-ink.svg', 's-mono-ink') },
  { label: '单色 · 深底', className: 'box96 dark', body: inline('mono-paper.svg', 's-mono-paper') },
].map(tile => `
        <div class="tile ${tile.className}"><span class="label">${tile.label}</span>
          <div class="hold">${tile.body}</div>${tile.note ? `<span class="note">${tile.note}</span>` : ''}
        </div>`).join('')

const stress = [48, 32, 24, 16].map(size => `
            <figure class="px"><img src="${png(`appicon-${size}.png`)}" width="${size}" height="${size}" alt=""><figcaption>${size}</figcaption></figure>`).join('') + `
            <figure class="px mag"><img src="${png('appicon-16.png')}" width="80" height="80" alt=""><figcaption>16px 放大 5×</figcaption></figure>`

const mock = (mark, caption) => `
      <div class="app-mock">
        <div class="brand">
          <div class="brand-symbol">${mark}</div>
          <div class="brand-text"><strong>Open Notebook</strong><span>你的个人研究空间</span></div>
        </div>
        <div class="mock-nav">
          <span class="mock-new">＋　新建笔记本</span>
          <span class="mock-item">全局资料库</span>
          <span class="mock-item active">我的笔记本</span>
        </div>
        <div class="mock-caption">${caption}</div>
      </div>`

const lucide = '<svg viewBox="0 0 24 24" width="23" height="23" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M12 7v14"/><path d="M3 18a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h5a4 4 0 0 1 4 4 4 4 0 0 1 4-4h5a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1h-6a3 3 0 0 0-3 3 3 3 0 0 0-3-3z"/></svg>'

const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>Open Notebook · 品牌标识</title>
<style>
  @font-face {
    font-family: Inter; font-style: normal; font-weight: 600; font-display: block;
    src: url(data:font/ttf;base64,${interFont}) format('truetype');
  }
  :root {
    --green: ${palette.green.hex}; --green-deep: ${palette.greenDeep.hex}; --green-light: ${palette.greenLight.hex};
    --amber: ${palette.amber.hex}; --amber-light: ${palette.amberLight.hex};
    --ink: ${palette.ink.hex}; --paper: ${palette.paper.hex}; --mist: ${palette.mist.hex};
    --line: ${chrome.line}; --muted: ${chrome.muted}; --body: ${chrome.body};
  }
  * { box-sizing: border-box; }
  body {
    margin: 0; width: 1600px; padding: 64px 72px 80px; background: var(--paper); color: var(--ink);
    font-family: Inter, "Segoe UI", "Microsoft YaHei", sans-serif; -webkit-font-smoothing: antialiased;
  }
  h1, h2, h3, p, ul, figure { margin: 0; }
  ul { padding: 0; list-style: none; }

  .eyebrow { font-size: 12px; letter-spacing: 2.2px; color: var(--muted); }
  header { border-bottom: 1px solid var(--line); padding-bottom: 26px; margin-bottom: 34px; }
  header h1 { font-size: 46px; letter-spacing: -1.2px; font-weight: 600; margin: 14px 0 12px; }
  .lede { font-size: 16px; color: var(--body); max-width: 720px; line-height: 1.65; }
  .lede strong { color: var(--green); font-weight: 600; }
  .meta { margin-top: 18px; font-size: 12px; color: var(--muted); letter-spacing: .3px; line-height: 1.7; }

  .card {
    display: grid; grid-template-columns: 342px 1fr; gap: 40px;
    background: #fff; border: 1px solid var(--line); border-radius: 16px;
    padding: 34px 36px; margin-bottom: 22px;
  }
  .tag { display: flex; align-items: baseline; gap: 10px; }
  .letter {
    width: 27px; height: 27px; border-radius: 8px; background: var(--green); color: #fff;
    font-size: 14px; font-weight: 600; display: grid; place-items: center; align-self: center;
  }
  .name { font-size: 21px; font-weight: 600; letter-spacing: -.3px; }
  .latin { font-size: 12px; letter-spacing: 1.4px; color: var(--muted); }
  .concept { font-size: 13px; line-height: 1.75; color: var(--body); margin: 16px 0 18px; }
  .card-left ul { display: grid; gap: 9px; }
  .card-left li { font-size: 12px; line-height: 1.65; color: var(--body); padding-left: 15px; position: relative; }
  .card-left li::before { content: ""; position: absolute; left: 0; top: 6px; width: 5px; height: 5px; border-radius: 50%; background: var(--amber); }
  .verdict { margin-top: 20px; border-top: 1px solid var(--line); padding-top: 16px; display: grid; gap: 8px; }
  .verdict p { font-size: 12px; line-height: 1.6; color: var(--body); }
  .verdict strong { color: var(--green); font-weight: 600; margin-right: 8px; }

  .card-right { display: grid; grid-template-columns: repeat(4, 1fr); gap: 14px; }
  .tile {
    border: 1px solid var(--line); border-radius: 11px; background: var(--paper);
    padding: 13px 15px 15px; display: flex; flex-direction: column; gap: 12px; min-height: 0;
  }
  .tile.dark { background: var(--green-deep); border-color: var(--green-deep); }
  .tile.dark .label { color: #BFCDBF; }
  .tile.dark .note { color: #BFCDBF; }
  .label { font-size: 12px; letter-spacing: 1.1px; color: var(--muted); text-transform: uppercase; }
  .note { font-size: 12px; letter-spacing: .2px; color: var(--muted); line-height: 1.5; }
  .hold { flex: 1; display: flex; align-items: center; justify-content: center; }
  .hold svg { display: block; width: 100%; height: 100%; }
  .tile.box96 .hold { width: 96px; height: 96px; margin: 0 auto; }
  .tile.box64 .hold { height: 96px; }
  .tile.wide { grid-column: span 2; }
  .tile.wide .hold svg { width: 100%; height: auto; max-height: 56px; }
  .tile.stress-tile { grid-column: span 4; }
  .stress { display: flex; align-items: flex-end; gap: 22px; padding: 8px 0 2px; }
  .px { display: flex; flex-direction: column; align-items: center; gap: 9px; }
  .px img { display: block; }
  .px.mag img { image-rendering: pixelated; }
  .px figcaption { font-size: 12px; color: var(--muted); letter-spacing: .4px; }

  h2.section { font-size: 12px; letter-spacing: 2px; color: var(--muted); font-weight: 500; margin: 44px 0 20px; text-transform: uppercase; }

  .context { display: grid; grid-template-columns: repeat(2, 1fr); gap: 22px; }
  .app-mock { background: ${chrome.mockSurface}; border: 1px solid var(--line); border-radius: 14px; padding: 28px 15px 0; overflow: hidden; }
  .brand { display: flex; gap: 10px; align-items: center; padding: 0 5px 30px; }
  .brand-symbol { width: 36px; height: 38px; display: grid; place-items: center; color: #426c4e; background: ${palette.mist.hex}; border-radius: 10px 10px 10px 3px; }
  .brand-symbol svg { width: 23px; height: 23px; display: block; }
  .brand-text { display: flex; flex-direction: column; gap: 5px; white-space: nowrap; }
  .brand-text strong { font-size: 13px; font-weight: 600; letter-spacing: -.25px; color: var(--ink); }
  /* Reproduced at the app's own 9px on purpose: this mock is a 1:1 crop of the
     real sidebar, so scaling the type up here would misrepresent it. */
  .brand-text span { font-size: 9px; letter-spacing: .5px; color: #889183; }
  .mock-nav { border-top: 1px solid #E0E5D9; padding-top: 16px; display: grid; gap: 6px; }
  .mock-new { border: 1px solid #CFDAC8; border-radius: 8px; min-height: 39px; font-size: 12px; font-weight: 600; background: #FFFFFFA3; color: #456A4D; text-align: center; padding: 11px; }
  .mock-item { font-size: 12px; color: var(--body); padding: 10px; border-radius: 7px; }
  .mock-item.active { background: #E3EAD9; color: #416046; font-weight: 600; }
  .mock-caption { font-size: 12px; color: var(--body); text-align: center; padding: 16px 0; letter-spacing: .3px; }

  .specs { display: grid; grid-template-columns: 1.2fr 1fr; gap: 22px; }
  .panel { background: #fff; border: 1px solid var(--line); border-radius: 14px; padding: 26px 28px; }
  .panel h3 { font-size: 13px; font-weight: 600; margin: 0 0 18px; letter-spacing: .2px; }
  .swatches { display: grid; gap: 13px; }
  .sw { display: grid; grid-template-columns: 40px 104px 82px 82px 1fr; gap: 14px; align-items: center; }
  .chip { width: 40px; height: 40px; border-radius: 9px; border: 1px solid #0000000F; }
  .sw b { font-size: 12px; font-weight: 600; }
  .sw code { font-size: 12px; color: var(--muted); font-family: Consolas, monospace; }
  .sw .was { text-decoration: line-through; color: var(--muted); }
  .sw .kept { color: var(--muted); }
  .sw span { font-size: 12px; color: var(--body); line-height: 1.5; }
  .rules { display: grid; gap: 14px; }
  .rule { display: grid; grid-template-columns: 118px 1fr; gap: 14px; font-size: 12px; color: var(--body); line-height: 1.6; }
  .rule b { font-weight: 600; color: var(--green); }
  .rule code { font-family: Consolas, monospace; font-size: 12px; color: var(--muted); }

  .manifest { display: grid; grid-template-columns: repeat(2, 1fr); gap: 22px; }
  .manifest h4 { font-size: 12px; font-weight: 600; margin: 0 0 12px; color: var(--green); letter-spacing: .3px; }
  .manifest ul { display: grid; gap: 6px; }
  .manifest li { display: flex; justify-content: space-between; gap: 12px; font-size: 12px; color: var(--body); }
  .manifest li code { font-family: Consolas, monospace; color: var(--ink); }
  .manifest li span { color: var(--muted); font-variant-numeric: tabular-nums; }

  .record { margin-top: 26px; background: var(--green-deep); color: #DCE4DA; border-radius: 16px; padding: 30px 34px; display: grid; grid-template-columns: 1fr 240px; gap: 34px; align-items: center; }
  .record h3 { font-size: 17px; font-weight: 600; color: #fff; margin: 0 0 12px; }
  .record p { font-size: 13px; line-height: 1.8; color: #C3D0C1; }
  .record b { color: var(--amber-light); font-weight: 600; }
  .record .pick { display: flex; align-items: center; gap: 18px; justify-content: flex-end; }
  .record .pick .hold { width: 84px; height: 84px; }
  .record .pick .hold svg { width: 100%; height: 100%; }
  .record .pick .lock { width: 200px; }
  .record .pick .lock svg { width: 100%; height: auto; }
</style>
</head>
<body>
  <header>
    <div class="eyebrow">品牌标识 · BRAND SHEET · 方向 A（已定）</div>
    <h1>Open Notebook</h1>
    <p class="lede">三枚标识都指向同一句话：<strong>每一条结论，都能回到原文那一句。</strong>方向 A 选择由「被折起的那一页」来说这句话 —— 折角是读书人沿用了几百年的标记动作。</p>
    <div class="meta">2026-12-09 · open-notebook-rust 桌面端 · 色板 v2（莫兰蒂）· 字标为 Inter SemiBold（SIL OFL 1.1）的真实字形轮廓 · 全部为手写矢量 SVG</div>
  </header>

  <article class="card">
    <div class="card-left">
      <div class="tag"><span class="letter">A</span><span class="name">折角的那一页</span><span class="latin">DOG-EAR</span></div>
      <p class="concept">折角是读书人沿用了几百年的标记动作：「这一句，我记住了。」标识把这一个动作变成产品本身。</p>
      <ul>
        <li>绿色书页 = 导入的原文，页内文字线 = 正文。</li>
        <li>赭色折角 = 被标出的那一句，全标识唯一暖色。</li>
        <li>整枚只有一个实体剪影，缩到 16px 仍是一页纸。</li>
      </ul>
      <div class="verdict">
        <p><strong>正面</strong>与产品主张是同一个动作，也是三版里 16px 最稳的一枚。</p>
        <p><strong>代价</strong>「文档」形在软件里很常见，靠折角与配色区分。</p>
      </div>
    </div>
    <div class="card-right">${tiles}
      <div class="tile stress-tile"><span class="label">小尺寸 · 真实像素</span><div class="stress">${stress}</div></div>
    </div>
  </article>

  <h2 class="section">同一位置 · 应用侧边栏左上角品牌区（1:1 尺寸）</h2>
  <div class="context">
    ${mock(lucide, '替换前 · lucide BookOpen 占位图标')}
    ${mock(inline('symbol.svg', 's-sidebar'), '替换后 · 方向 A 的图形标志')}
  </div>

  <h2 class="section">色彩与规格</h2>
  <div class="specs">
    <div class="panel">
      <h3>配色 · v2 只动了三个角色</h3>
      <div class="swatches">
        ${paletteOrder.map(key => {
          const token = palette[key]
          return `
        <div class="sw"><span class="chip" style="background:${token.hex}"></span><b>${token.name}</b><code>${token.hex}</code>${token.unchanged ? '<code class="kept">沿用</code>' : `<code class="was">${token.was}</code>`}<span>${token.role}</span></div>`
        }).join('')}
      </div>
    </div>
    <div class="panel">
      <h3>使用规则</h3>
      <div class="rules">
        <div class="rule"><b>安全边距</b><span>图形四周至少留出图形宽度的 1/4；字标左侧与图形间距不小于图形宽度的 0.4 倍。</span></div>
        <div class="rule"><b>最小尺寸</b><span>可用到 16px；任务栏与托盘直接用 <code>appicon-16.png</code>，不要临场缩放彩色版。</span></div>
        <div class="rule"><b>深色界面</b><span>统一使用 <code>mono-paper</code>（纯白）；要在深底保留暖色，改用证据赭·亮 <code>${palette.amberLight.hex}</code>。</span></div>
        <div class="rule"><b>正负形</b><span>彩色版用于浅底；绿色底与深底请用应用图标版或单色版。</span></div>
        <div class="rule"><b>应用图标</b><span>Windows 用 <code>icon.ico</code>（取自 <code>appicon-square.svg</code>）；macOS / Linux 用 <code>icon.icns</code> 与圆角 PNG。</span></div>
        <div class="rule"><b>字标授权</b><span>轮廓取自 Inter SemiBold，SIL OFL 1.1，可随产品分发；授权原文见 <code>brand/fonts/Inter-OFL.txt</code>。</span></div>
      </div>
    </div>
  </div>

  <h2 class="section">出货清单 · brand/assets</h2>
  <div class="panel">
    <div class="manifest">
      ${manifest.map(section => `
      <div>
        <h4>${section.title} · ${section.group.length} 个文件 · ${human(section.bytes)}</h4>
        <ul>${section.group.map(file => `<li><code>${file.name}</code><span>${human(file.bytes)}</span></li>`).join('')}</ul>
      </div>`).join('')}
    </div>
  </div>

  <div class="record">
    <div>
      <h3>决策记录：方向 A，B 与 C 已删除</h3>
      <p>三个方向都做成了可直接使用的矢量资产，最后定在 A：<b>折角与产品主张是同一个动作</b> —— 用户要的不是「又一个笔记软件」，而是能指出原句在哪。B（引号框）识别度更高、最小尺寸更稳，但表层不含「笔记本」意象，要靠字标说明品类；C（摊开的笔记本）最亲和，代价是 16px 下两页会糊成一块。本轮同时把色板从 v1 换到 v2 的莫兰蒂取值，并把字标从不可分发的 Segoe UI Semibold 换成 Inter SemiBold。</p>
    </div>
    <div class="pick">
      <div class="hold">${inline('symbol.svg', 's-record')}</div>
      <div class="lock">${inline('lockup.svg', 's-record-lockup')}</div>
    </div>
  </div>
</body>
</html>
`

writeFileSync(join(brand, 'build', 'board.html'), html)
console.log('board.html written:', html.length, 'bytes')
