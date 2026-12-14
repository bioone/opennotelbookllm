import { useEffect, useId, useRef, type ReactNode } from 'react'
import { AlertCircle, Loader2, X } from 'lucide-react'

export function Spinner({ label }: { label?: string }) {
  return <span className="loading-inline"><Loader2 size={16} className="spin" />{label}</span>
}
export function ErrorBox({ children }: { children: ReactNode }) {
  return <div className="error-box" role="alert"><AlertCircle size={17} /><span>{children}</span></div>
}

export function Modal({ title, subtitle, children, onClose, wide = false, locked = false, restoreFocus = true }: { title: string; subtitle?: string; children: ReactNode; onClose: () => void; wide?: boolean; locked?: boolean; restoreFocus?: boolean }) {
  const titleId = useId()
  const panel = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null
    const focusTimer = setTimeout(() => panel.current?.querySelector<HTMLElement>('input, textarea, select, button')?.focus(), 40)
    // Readers returning to a conversation restore its caret and scroll position.
    return () => { clearTimeout(focusTimer); if (restoreFocus) previous?.focus() }
  }, [restoreFocus])
  useEffect(() => {
    function keydown(event: KeyboardEvent) {
      if (event.key === 'Escape' && !locked) onClose()
      if (event.key !== 'Tab') return
      const nodes = Array.from(panel.current?.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), a[href], [tabindex="0"]') ?? [])
        .filter(node => !node.closest('[hidden]'))
      if (!nodes?.length) return
      const first = nodes[0], last = nodes[nodes.length - 1]
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus() }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus() }
    }
    document.addEventListener('keydown', keydown)
    return () => document.removeEventListener('keydown', keydown)
  }, [onClose, locked])
  return <div className="modal-backdrop" onMouseDown={e => { if (e.target === e.currentTarget && !locked) onClose() }}>
    <div ref={panel} className={`modal ${wide ? 'modal-wide' : ''}`} role="dialog" aria-modal="true" aria-labelledby={titleId}>
      <header className="modal-heading"><div><h2 id={titleId}>{title}</h2>{subtitle && <p>{subtitle}</p>}</div><button className="icon-button" aria-label="关闭窗口" disabled={locked} onClick={onClose}><X size={19} /></button></header>
      {children}
    </div>
  </div>
}
