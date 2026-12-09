import { useEffect, useRef, useState } from 'react'

export type SheetCell = { sheet: string; coordinate: string; raw: string; unit: string | null; missing: boolean }

export function TableSheet({ cells, initialCell }: { cells: SheetCell[]; initialCell?: Pick<SheetCell, 'sheet' | 'coordinate'> }) {
  const initialKey = initialCell ? `${initialCell.sheet}!${initialCell.coordinate}` : null
  const [selected, setSelected] = useState<string | null>(initialKey)
  const initialButton = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    initialButton.current?.scrollIntoView({ block: 'center', inline: 'nearest' })
  }, [initialKey])
  const current = cells.find(cell => `${cell.sheet}!${cell.coordinate}` === selected)
  const sheets = [...new Set(cells.map(cell => cell.sheet))]
  return <div className="table-sheet">
    <p className="form-hint" data-testid="cell-location">{current ? `已定位到 ${current.sheet}!${current.coordinate}` : '单击单元格回到它在表格中的位置'}</p>
    {sheets.map(sheet => {
      const sheetCells = cells.filter(cell => cell.sheet === sheet)
      return <section key={sheet}>
        <h3>{sheet}</h3>
        <div className="table-grid">
          {sheetCells.map(cell => {
            const key = `${cell.sheet}!${cell.coordinate}`
            return <button key={key} ref={initialKey === key ? initialButton : undefined} type="button" className={selected === key ? 'active' : ''} aria-pressed={selected === key} aria-label={`${key}${cell.missing ? ' 空单元格' : ''}`} onClick={() => setSelected(key)}>
              <small>{cell.coordinate}</small>
              <strong>{cell.missing ? '空' : cell.raw}</strong>
              {cell.unit && <small>{cell.unit}</small>}
            </button>
          })}
        </div>
      </section>
    })}
  </div>
}
