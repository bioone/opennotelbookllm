import { useMemo, useState, type ReactNode } from 'react'
import { Check, Copy } from 'lucide-react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import type { Citation, SourceExcerptCitation } from './types'

const GREEK: Record<string, string> = {
  alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ε', varepsilon: 'ε', zeta: 'ζ', eta: 'η',
  theta: 'θ', iota: 'ι', kappa: 'κ', lambda: 'λ', mu: 'μ', nu: 'ν', xi: 'ξ', pi: 'π', rho: 'ρ',
  sigma: 'σ', tau: 'τ', upsilon: 'υ', phi: 'φ', varphi: 'ϕ', chi: 'χ', psi: 'ψ', omega: 'ω',
  Gamma: 'Γ', Delta: 'Δ', Theta: 'Θ', Lambda: 'Λ', Xi: 'Ξ', Pi: 'Π', Sigma: 'Σ', Phi: 'Φ', Psi: 'Ψ', Omega: 'Ω',
  infty: '∞', partial: '∂', nabla: '∇', pm: '±', mp: '∓', times: '×', cdot: '·', div: '÷',
  leq: '≤', le: '≤', geq: '≥', ge: '≥', neq: '≠', ne: '≠', approx: '≈', equiv: '≡', sim: '∼', propto: '∝',
  in: '∈', notin: '∉', subset: '⊂', subseteq: '⊆', cup: '∪', cap: '∩', emptyset: '∅',
  forall: '∀', exists: '∃', to: '→', rightarrow: '→', leftarrow: '←', Rightarrow: '⇒', iff: '⇔',
  sum: '∑', prod: '∏', int: '∫', ldots: '…', cdots: '⋯',
}

function escapeXml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/** Lightweight LaTeX -> browser-native MathML converter (zero external fonts or network calls). */
function latexToMathMl(src: string, display: boolean): string {
  let i = 0
  const s = src.trim()

  function skipWs() {
    while (i < s.length && /\s/.test(s[i])) i++
  }

  function readGroup(): string {
    skipWs()
    if (i >= s.length) return '<mrow></mrow>'
    if (s[i] === '{') {
      i++
      const inner = parseExpr('}')
      if (s[i] === '}') i++
      return `<mrow>${inner}</mrow>`
    }
    return parseAtom()
  }

  function parseAtom(): string {
    skipWs()
    if (i >= s.length) return ''
    const ch = s[i]
    if (ch === '{') return readGroup()
    if (ch === '\\') {
      i++
      let cmd = ''
      while (i < s.length && /[A-Za-z]/.test(s[i])) cmd += s[i++]
      if (!cmd && i < s.length) {
        const esc = s[i++]
        return `<mo>${escapeXml(esc)}</mo>`
      }
      if (cmd === 'frac' || cmd === 'dfrac' || cmd === 'tfrac') {
        const num = readGroup()
        const den = readGroup()
        return `<mfrac>${num}${den}</mfrac>`
      }
      if (cmd === 'sqrt') {
        skipWs()
        if (s[i] === '[') {
          i++
          const root = parseExpr(']')
          if (s[i] === ']') i++
          const base = readGroup()
          return `<mroot>${base}<mrow>${root}</mrow></mroot>`
        }
        return `<msqrt>${readGroup()}</msqrt>`
      }
      if (cmd === 'text' || cmd === 'textrm' || cmd === 'mathrm' || cmd === 'operatorname') {
        skipWs()
        if (s[i] === '{') {
          i++
          let raw = ''
          let depth = 1
          while (i < s.length && depth > 0) {
            if (s[i] === '{') depth++
            else if (s[i] === '}') {
              depth--
              if (depth === 0) { i++; break }
            }
            raw += s[i++]
          }
          return `<mtext>${escapeXml(raw)}</mtext>`
        }
      }
      if (cmd === 'mathbf' || cmd === 'boldsymbol' || cmd === 'mathbb') {
        const variant = cmd === 'mathbb' ? 'double-struck' : 'bold'
        return `<mstyle mathvariant="${variant}">${readGroup()}</mstyle>`
      }
      if (cmd === 'hat' || cmd === 'bar' || cmd === 'vec' || cmd === 'tilde') {
        const accent = cmd === 'hat' ? '^' : cmd === 'bar' ? '¯' : cmd === 'vec' ? '→' : '~'
        return `<mover>${readGroup()}<mo>${accent}</mo></mover>`
      }
      if (cmd === 'left' || cmd === 'right') {
        skipWs()
        if (i < s.length) {
          const delim = s[i] === '\\' ? (i++, s[i++] || '') : s[i++]
          return delim === '.' ? '' : `<mo>${escapeXml(delim)}</mo>`
        }
        return ''
      }
      if (cmd in GREEK) {
        const sym = GREEK[cmd]
        return /^[α-ωΑ-Ω∂∇∞]$/.test(sym) ? `<mi>${sym}</mi>` : `<mo>${sym}</mo>`
      }
      return `<mi>${escapeXml(cmd)}</mi>`
    }
    if (/[0-9]/.test(ch)) {
      let num = ''
      while (i < s.length && /[0-9.]/.test(s[i])) num += s[i++]
      return `<mn>${num}</mn>`
    }
    i++
    if (/[A-Za-z]/.test(ch)) return `<mi>${ch}</mi>`
    return `<mo>${escapeXml(ch)}</mo>`
  }

  function parseExpr(stopChar?: string): string {
    const out: string[] = []
    while (i < s.length) {
      skipWs()
      if (i >= s.length || (stopChar && s[i] === stopChar)) break
      let base = parseAtom()
      if (!base) break
      skipWs()
      let sub = ''
      let sup = ''
      while (i < s.length && (s[i] === '_' || s[i] === '^')) {
        const kind = s[i++]
        const target = readGroup()
        if (kind === '_') sub = target
        else sup = target
        skipWs()
      }
      if (sub && sup) base = `<msubsup>${base}${sub}${sup}</msubsup>`
      else if (sub) base = `<msub>${base}${sub}</msub>`
      else if (sup) base = `<msup>${base}${sup}</msup>`
      out.push(base)
    }
    return out.join('')
  }

  const body = parseExpr()
  return `<math xmlns="http://www.w3.org/1998/Math/MathML"${display ? ' display="block"' : ''}><mrow>${body}</mrow></math>`
}

type MermaidNode = { id: string; label: string; shape: 'rect' | 'round' | 'diamond' }
type MermaidEdge = { from: string; to: string; label: string; dashed: boolean }

function renderMermaidSvg(source: string): ReactNode | null {
  const lines = source
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(l => l && !l.startsWith('%%'))
  if (!lines.length) return null
  const header = lines[0]

  if (/^sequenceDiagram\b/i.test(header)) {
    const actors: string[] = []
    const actorLabels = new Map<string, string>()
    const steps: { from: string; to: string; text: string; dashed: boolean }[] = []
    const ensureActor = (id: string, label?: string) => {
      if (!actorLabels.has(id)) {
        actors.push(id)
        actorLabels.set(id, label || id)
      } else if (label) actorLabels.set(id, label)
    }
    for (const line of lines.slice(1)) {
      const pMatch = line.match(/^(?:participant|actor)\s+([A-Za-z0-9_-]+)(?:\s+as\s+(.+))?$/i)
      if (pMatch) {
        ensureActor(pMatch[1], pMatch[2]?.trim())
        continue
      }
      const mMatch = line.match(/^([A-Za-z0-9_-]+)\s*(--?>?>|->>|->|-->)\s*([A-Za-z0-9_-]+)\s*:\s*(.+)$/)
      if (mMatch) {
        ensureActor(mMatch[1])
        ensureActor(mMatch[3])
        steps.push({ from: mMatch[1], to: mMatch[3], text: mMatch[4].trim(), dashed: mMatch[2].startsWith('--') })
      }
    }
    if (!actors.length) return null
    const colW = 156
    const width = Math.max(320, actors.length * colW + 40)
    const height = 96 + steps.length * 46
    const xOf = (id: string) => 20 + actors.indexOf(id) * colW + colW / 2
    return (
      <svg className="mermaid-svg" viewBox={`0 0 ${width} ${height}`} role="img" aria-label="序列图">
        <defs>
          <marker id="m-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
            <path d="M 0 1 L 10 5 L 0 9 z" fill="currentColor" />
          </marker>
        </defs>
        {actors.map(id => {
          const cx = xOf(id)
          return (
            <g key={id}>
              <line x1={cx} y1={44} x2={cx} y2={height - 20} className="mermaid-lifeline" />
              <rect x={cx - 60} y={12} width={120} height={32} rx={6} className="mermaid-node" />
              <text x={cx} y={32} textAnchor="middle" className="mermaid-label">{actorLabels.get(id)}</text>
            </g>
          )
        })}
        {steps.map((st, idx) => {
          const x1 = xOf(st.from)
          const x2 = xOf(st.to)
          const y = 76 + idx * 46
          return (
            <g key={idx}>
              <line x1={x1} y1={y} x2={x2} y2={y} className={st.dashed ? 'mermaid-edge dashed' : 'mermaid-edge'} markerEnd="url(#m-arrow)" />
              <text x={(x1 + x2) / 2} y={y - 7} textAnchor="middle" className="mermaid-edge-label">{st.text}</text>
            </g>
          )
        })}
      </svg>
    )
  }

  const flowMatch = header.match(/^(?:flowchart|graph)\s*(TD|TB|LR|RL)?/i)
  if (!flowMatch) return null
  const horizontal = /^(LR|RL)$/i.test(flowMatch[1] || '')
  const nodes = new Map<string, MermaidNode>()
  const edges: MermaidEdge[] = []

  function parseNodeToken(raw: string): string {
    const token = raw.trim()
    const rect = token.match(/^([A-Za-z0-9_]+)\[(.+)\]$/)
    if (rect) {
      nodes.set(rect[1], { id: rect[1], label: rect[2].replace(/^"|"$/g, ''), shape: 'rect' })
      return rect[1]
    }
    const round = token.match(/^([A-Za-z0-9_]+)\((.+)\)$/)
    if (round) {
      nodes.set(round[1], { id: round[1], label: round[2].replace(/^\(|\)$|^"|"$/g, ''), shape: 'round' })
      return round[1]
    }
    const diamond = token.match(/^([A-Za-z0-9_]+)\{(.+)\}$/)
    if (diamond) {
      nodes.set(diamond[1], { id: diamond[1], label: diamond[2].replace(/^"|"$/g, ''), shape: 'diamond' })
      return diamond[1]
    }
    const bare = token.match(/^([A-Za-z0-9_]+)$/)
    if (bare) {
      if (!nodes.has(bare[1])) nodes.set(bare[1], { id: bare[1], label: bare[1], shape: 'rect' })
      return bare[1]
    }
    return token
  }

  for (const line of lines.slice(1)) {
    if (/^(subgraph|end|style|classDef|class)\b/i.test(line)) continue
    const edgeMatch = line.match(/^(.+?)\s*(-->|-\.->|==>|---)\s*(?:\|([^|]+)\|\s*)?(.+)$/)
    if (edgeMatch) {
      const from = parseNodeToken(edgeMatch[1])
      const to = parseNodeToken(edgeMatch[4])
      edges.push({ from, to, label: (edgeMatch[3] || '').trim(), dashed: edgeMatch[2].includes('.') })
    } else {
      parseNodeToken(line)
    }
  }
  if (!nodes.size) return null

  const rank = new Map<string, number>()
  for (const id of nodes.keys()) rank.set(id, 0)
  for (let pass = 0; pass < nodes.size; pass++) {
    for (const edge of edges) {
      const next = (rank.get(edge.from) ?? 0) + 1
      if (next > (rank.get(edge.to) ?? 0) && next <= nodes.size) rank.set(edge.to, next)
    }
  }
  const layers = new Map<number, MermaidNode[]>()
  for (const node of nodes.values()) {
    const r = rank.get(node.id) ?? 0
    const list = layers.get(r) ?? []
    list.push(node)
    layers.set(r, list)
  }
  const maxLayer = Math.max(...layers.keys(), 0)
  const maxBreadth = Math.max(...[...layers.values()].map(l => l.length), 1)
  const nodeW = 148
  const nodeH = 40
  const gapMain = horizontal ? 200 : 86
  const gapCross = horizontal ? 74 : 176
  const width = horizontal ? (maxLayer + 1) * gapMain + 40 : Math.max(280, maxBreadth * gapCross + 40)
  const height = horizontal ? Math.max(120, maxBreadth * gapCross + 40) : (maxLayer + 1) * gapMain + 24

  const pos = new Map<string, { x: number; y: number }>()
  for (const [layer, list] of layers.entries()) {
    list.forEach((node, idx) => {
      if (horizontal) {
        const totalH = (list.length - 1) * gapCross
        pos.set(node.id, { x: 24 + layer * gapMain + nodeW / 2, y: height / 2 - totalH / 2 + idx * gapCross })
      } else {
        const totalW = (list.length - 1) * gapCross
        pos.set(node.id, { x: width / 2 - totalW / 2 + idx * gapCross, y: 32 + layer * gapMain })
      }
    })
  }

  return (
    <svg className="mermaid-svg" viewBox={`0 0 ${width} ${height}`} role="img" aria-label="流程图">
      <defs>
        <marker id="flow-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
          <path d="M 0 1 L 10 5 L 0 9 z" fill="currentColor" />
        </marker>
      </defs>
      {edges.map((edge, idx) => {
        const a = pos.get(edge.from)
        const b = pos.get(edge.to)
        if (!a || !b) return null
        const x1 = horizontal ? a.x + nodeW / 2 : a.x
        const y1 = horizontal ? a.y : a.y + nodeH / 2
        const x2 = horizontal ? b.x - nodeW / 2 : b.x
        const y2 = horizontal ? b.y : b.y - nodeH / 2
        return (
          <g key={idx}>
            <line x1={x1} y1={y1} x2={x2} y2={y2} className={edge.dashed ? 'mermaid-edge dashed' : 'mermaid-edge'} markerEnd="url(#flow-arrow)" />
            {edge.label && <text x={(x1 + x2) / 2} y={(y1 + y2) / 2 - 5} textAnchor="middle" className="mermaid-edge-label">{edge.label}</text>}
          </g>
        )
      })}
      {[...nodes.values()].map(node => {
        const p = pos.get(node.id)
        if (!p) return null
        return (
          <g key={node.id}>
            {node.shape === 'diamond' ? (
              <polygon points={`${p.x},${p.y - 24} ${p.x + 76},${p.y} ${p.x},${p.y + 24} ${p.x - 76},${p.y}`} className="mermaid-node" />
            ) : (
              <rect x={p.x - nodeW / 2} y={p.y - nodeH / 2} width={nodeW} height={nodeH} rx={node.shape === 'round' ? 20 : 8} className="mermaid-node" />
            )}
            <text x={p.x} y={p.y + 4} textAnchor="middle" className="mermaid-label">
              {node.label.length > 18 ? `${node.label.slice(0, 17)}…` : node.label}
            </text>
          </g>
        )
      })}
    </svg>
  )
}

const KEYWORDS = new Set([
  'fn', 'let', 'mut', 'pub', 'impl', 'struct', 'enum', 'trait', 'match', 'if', 'else', 'for', 'while', 'loop', 'return', 'async', 'await', 'use', 'mod', 'where', 'const', 'static', 'type',
  'function', 'var', 'import', 'export', 'from', 'default', 'class', 'interface', 'extends', 'implements', 'new', 'try', 'catch', 'finally', 'throw', 'typeof', 'in', 'of',
  'def', 'elif', 'lambda', 'with', 'as', 'yield', 'pass', 'raise', 'True', 'False', 'None', 'true', 'false', 'null', 'undefined',
  'SELECT', 'FROM', 'WHERE', 'JOIN', 'LEFT', 'INNER', 'INSERT', 'INTO', 'VALUES', 'UPDATE', 'SET', 'DELETE', 'CREATE', 'TABLE', 'INDEX', 'ORDER', 'BY', 'GROUP', 'LIMIT', 'AND', 'OR', 'NOT',
])

function highlightCode(code: string): ReactNode[] {
  const tokenRe = /(\/\/[^\n]*|#[^\n]*|--[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b\d+(?:\.\d+)?\b|\b[A-Za-z_][A-Za-z0-9_]*\b)/g
  const parts: ReactNode[] = []
  let last = 0
  let key = 0
  let m: RegExpExecArray | null
  while ((m = tokenRe.exec(code)) !== null) {
    if (m.index > last) parts.push(code.slice(last, m.index))
    const tok = m[0]
    let cls = ''
    if (tok.startsWith('//') || tok.startsWith('#') || tok.startsWith('--')) cls = 'tok-comment'
    else if (tok.startsWith('"') || tok.startsWith("'") || tok.startsWith('`')) cls = 'tok-string'
    else if (/^\d/.test(tok)) cls = 'tok-number'
    else if (KEYWORDS.has(tok)) cls = 'tok-keyword'
    parts.push(cls ? <span key={key++} className={cls}>{tok}</span> : tok)
    last = m.index + tok.length
  }
  if (last < code.length) parts.push(code.slice(last))
  return parts
}

function CodeBlock({ language, code }: { language: string; code: string }) {
  const [copied, setCopied] = useState(false)
  const [showRaw, setShowRaw] = useState(false)
  const isMermaid = language.toLowerCase() === 'mermaid'
  const diagram = useMemo(() => (isMermaid ? renderMermaidSvg(code) : null), [isMermaid, code])

  async function copy() {
    try {
      await navigator.clipboard.writeText(code)
      setCopied(true)
      setTimeout(() => setCopied(false), 1600)
    } catch { /* clipboard unavailable */ }
  }

  if (isMermaid && diagram) {
    return (
      <div className="rich-diagram-block">
        <div className="code-block-header">
          <span>Mermaid 图表</span>
          <div className="code-block-actions">
            <button type="button" onClick={() => setShowRaw(v => !v)}>{showRaw ? '查看图表' : '查看源码'}</button>
            <button type="button" onClick={() => void copy()}>{copied ? <Check size={12} /> : <Copy size={12} />}{copied ? '已复制' : '复制'}</button>
          </div>
        </div>
        {showRaw ? <pre className="rich-code-pre"><code>{code}</code></pre> : <div className="mermaid-stage">{diagram}</div>}
      </div>
    )
  }

  return (
    <div className="rich-code-block">
      <div className="code-block-header">
        <span>{language || 'code'}</span>
        <div className="code-block-actions">
          <button type="button" onClick={() => void copy()}>{copied ? <Check size={12} /> : <Copy size={12} />}{copied ? '已复制' : '复制'}</button>
        </div>
      </div>
      <pre className="rich-code-pre"><code>{highlightCode(code)}</code></pre>
    </div>
  )
}

export function RichMarkdown<C extends Citation | SourceExcerptCitation = Citation>({
  children,
  citations = [],
  onCitation,
  citationTitle,
}: {
  children: string
  citations?: C[]
  onCitation?: (c: C) => void
  citationTitle: (c: C) => string
}) {
  const { processed, mathMap } = useMemo(() => {
    const labels = new Set(citations.map(c => c.label))
    const mathEntries = new Map<string, { tex: string; display: boolean }>()
    let seq = 0
    const nextId = (tex: string, display: boolean) => {
      const id = `math-${++seq}`
      mathEntries.set(id, { tex, display })
      return display ? `\n\n\`\`\`math-block\n${id}\n\`\`\`\n\n` : `[MATH](${id})`
    }

    const transformed = children
      .split(/(```[\s\S]*?```|`[^`\n]*`)/g)
      .map((part, idx) => {
        if (idx % 2 === 1) return part
        let segment = part
          .replace(/\$\$([\s\S]+?)\$\$/g, (_m, tex: string) => nextId(tex, true))
          .replace(/\\\[([\s\S]+?)\\\]/g, (_m, tex: string) => nextId(tex, true))
          .replace(/\\\(([^\n]+?)\\\)/g, (_m, tex: string) => nextId(tex, false))
          .replace(/(?<![\\$\w])\$([^\s$][^$\n]*?[^\s$]|[A-Za-z0-9])\$(?![\d$])/g, (_m, tex: string) => nextId(tex, false))
        segment = segment.replace(/\[(\d+)\](?!\()/g, (match, n: string) =>
          labels.has(Number(n)) ? `[${n}](#citation-${n})` : match
        )
        return segment
      })
      .join('')

    return { processed: transformed, mathMap: mathEntries }
  }, [children, citations])

  // R2-T26: the custom renderers must keep one identity per content, otherwise
  // every parent re-render (a notification poll changes App state) hands
  // ReactMarkdown new component types and remounts the citation buttons and
  // code blocks instead of updating them. Kept in a memo keyed on the real
  // inputs, including a stable onCitation from the caller.
  const components = useMemo(() => ({
    a: ({ href, children: linkChildren }: { href?: string; children?: ReactNode }) => {
      if (href && mathMap.has(href)) {
        const item = mathMap.get(href)!
        return <span className="math-inline" dangerouslySetInnerHTML={{ __html: latexToMathMl(item.tex, false) }} />
      }
      const citation = citations.find(c => href === `#citation-${c.label}`)
      if (citation) {
        return (
          <button
            className="inline-citation"
            onClick={() => onCitation?.(citation)}
            aria-label={`查看引用 ${citation.label}：${citationTitle(citation)}`}
          >
            {linkChildren}
          </button>
        )
      }
      return <a href={href} target="_blank" rel="noopener noreferrer">{linkChildren}</a>
    },
    pre: ({ children: preChildren }: { children?: ReactNode }) => <>{preChildren}</>,
    code: ({ className, children: codeChildren }: { className?: string; children?: ReactNode }) => {
      const raw = String(codeChildren).replace(/\n$/, '')
      const langMatch = /language-([A-Za-z0-9_-]+)/.exec(className || '')
      if (langMatch?.[1] === 'math-block') {
        const item = mathMap.get(raw.trim())
        if (item) {
          return <div className="math-block" dangerouslySetInnerHTML={{ __html: latexToMathMl(item.tex, true) }} />
        }
      }
      if (langMatch || raw.includes('\n')) {
        return <CodeBlock language={langMatch?.[1] || ''} code={raw} />
      }
      return <code className="inline-code">{codeChildren}</code>
    },
    img: ({ alt }: { alt?: string }) => <span className="image-placeholder">[图片：{alt || '未载入外部图片'}]</span>,
  }), [mathMap, citations, onCitation, citationTitle])

  return (
    <div className="markdown">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={components}
      >
        {processed}
      </ReactMarkdown>
    </div>
  )
}
