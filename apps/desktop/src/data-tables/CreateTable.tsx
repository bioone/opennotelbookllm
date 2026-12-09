import { useState, type FormEvent } from 'react'
import { Plus, X } from 'lucide-react'
import type { Source } from '../types'

type Range = { source_id: string; sheet: string; range: string }

function parseRange(input: string) {
  const match = /^\$?([A-Z]{1,3})\$?([1-9]\d{0,6})(?:\s*:\s*\$?([A-Z]{1,3})\$?([1-9]\d{0,6}))?$/.exec(input.trim().toUpperCase())
  if (!match) return null
  const [, left, top, right = left, bottom = top] = match
  const number = (letters: string) => [...letters].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0)
  const first = number(left), last = number(right)
  if (first > last || Number(top) > Number(bottom) || last > 16384 || Number(bottom) > 1048576) return null
  return { range: `${left}${top}:${right}${bottom}`, width: last - first + 1 }
}

export function CreateTable({ sources, busy, onCreate }: {
  sources: Source[]; busy: boolean; onCreate: (title: string, ranges: Range[]) => void
}) {
  const workbooks = sources.filter(source => source.table_sheets?.length)
  const [title, setTitle] = useState('')
  const [sourceId, setSourceId] = useState(workbooks[0]?.id ?? '')
  const [sheetName, setSheetName] = useState('')
  const [input, setInput] = useState('')
  const [ranges, setRanges] = useState<Range[]>([])
  const [problem, setProblem] = useState('')
  const source = workbooks.find(item => item.id === sourceId) ?? workbooks[0]
  const sheets = source?.table_sheets ?? []
  const sheet = sheets.includes(sheetName) ? sheetName : sheets[0] ?? ''

  function addRange() {
    const parsed = parseRange(input)
    if (!source || !sheet) return
    if (!parsed) { setProblem('请输入有效的单元格或矩形区域，例如 A1:C3。'); return }
    if (ranges.length && parsed.width !== parseRange(ranges[0].range)?.width) {
      setProblem('各区域会依次追加为新行，请选择列数相同的区域。'); return
    }
    setRanges(current => [...current, { source_id: source.id, sheet, range: parsed.range }])
    setInput(''); setProblem('')
  }
  function create(event: FormEvent) {
    event.preventDefault()
    if (input.trim()) { setProblem('当前区域尚未添加。请先添加区域，或清空输入框。'); return }
    if (!busy && title.trim() && ranges.length) onCreate(title.trim(), ranges)
  }
  if (!workbooks.length) return <p className="dt-empty">本笔记本还没有可读取单元格的来源。请先导入 Excel 工作簿，再创建数据表。</p>
  return <form className="dt-create" onSubmit={create}>
    <label>数据表标题<input required disabled={busy} value={title} onChange={e => setTitle(e.target.value)} placeholder="例如：各站点监测结果" /></label>
    <fieldset disabled={busy}><legend>选取来源区域</legend>
      <div className="dt-range-fields">
        <label>来源资料<select value={source?.id ?? ''} onChange={e => { setSourceId(e.target.value); setSheetName(''); setProblem('') }}>
          {workbooks.map(book => <option key={book.id} value={book.id}>{book.title}</option>)}
        </select></label>
        <label>工作表<select value={sheet} onChange={e => setSheetName(e.target.value)}>
          {sheets.map(name => <option key={name} value={name}>{name}</option>)}
        </select></label>
        <label>单元格区域<input value={input} placeholder="A1:C3" spellCheck={false} onChange={e => { setInput(e.target.value); setProblem('') }}
          onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); addRange() } }} /></label>
        <button className="button secondary" type="button" disabled={!input.trim() || !sheet} onClick={addRange}><Plus size={14} />添加区域</button>
      </div>
      <p className="dt-hint">各区域按添加顺序纵向排列，列数须一致。</p>
      {ranges.length > 0 && <ol className="dt-range-list">{ranges.map((range, i) => <li key={i}>
        <span>{sources.find(item => item.id === range.source_id)?.title ?? '来源已移除'}</span>
        <code>{range.sheet}!{range.range}</code>
        <button type="button" className="icon-button small" aria-label={`移除区域 ${i + 1}`}
          onClick={() => { setRanges(items => items.filter((_, index) => i !== index)); setProblem('') }}><X size={14} /></button>
      </li>)}</ol>}
      {problem && <p className="task-center-error" role="alert">{problem}</p>}
    </fieldset>
    <div className="dt-actions"><button className="button primary" disabled={busy || !title.trim() || ranges.length === 0}>创建数据表</button></div>
  </form>
}
