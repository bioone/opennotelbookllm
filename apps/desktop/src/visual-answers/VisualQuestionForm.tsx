import { useEffect, useState, type FormEvent } from 'react'
import { Image, Loader2, Send } from 'lucide-react'
import { errorMessage, request } from '../api'
import type { Provider, Source } from '../types'
import { PdfVisualSelection } from './PdfVisualSelection'
import type { PdfVisualSnapshot } from './pdf-snapshot'
import { VisualImage } from './VisualImage'
import { selectionLabel, type VisualImageData, type VisualQuestion } from './contracts'

export function VisualQuestionForm({ notebookId, source, kind, initialPage, providers, question, onQuestion, busy, onSend }: {
  notebookId: string; source: Source; kind: 'image' | 'pdf'; initialPage?: number | null; providers: Provider[]
  question: string; onQuestion: (question: string) => void; busy: boolean; onSend: (input: VisualQuestion) => void
}) {
  const visionModels = providers.filter(item => (item.kind === 'openai' || item.kind === 'gemini') && item.chat_model.trim())
  const [modelId, setModelId] = useState(visionModels.find(item => item.is_default)?.id ?? visionModels[0]?.id ?? '')
  const model = visionModels.find(item => item.id === modelId)
  const [original, setOriginal] = useState<VisualImageData | null>(null)
  const [verified, setVerified] = useState<string | null>(null)
  const [pdf, setPdf] = useState<PdfVisualSnapshot | null>(null)
  const [displayedPdf, setDisplayedPdf] = useState<PdfVisualSnapshot | null>(null)
  const [snapshotError, setSnapshotError] = useState('')
  const [loadError, setLoadError] = useState('')
  const [retry, setRetry] = useState(0)
  useEffect(() => {
    if (kind !== 'image') return
    let live = true
    setOriginal(null); setVerified(null); setLoadError('')
    request<VisualImageData>('GET', `/api/notebooks/${notebookId}/sources/${source.id}/visual-original`)
      .then(data => { if (live) setOriginal(data) }).catch(cause => { if (live) setLoadError(errorMessage(cause)) })
    return () => { live = false }
  }, [kind, notebookId, source.id, retry])
  const ready = !busy && !!question.trim() && !!model && (kind === 'image' ? !!original && verified === original.sha256 : !!pdf && pdf === displayedPdf)
  const frame = kind === 'image' ? original : pdf
  function send(e: FormEvent) {
    e.preventDefault()
    if (!ready || !model) return
    const input: VisualQuestion = { question: question.trim(), provider_id: model.id }
    if (kind === 'pdf') {
      if (!pdf) return
      Object.assign(input, { page: pdf.page, region: pdf.region, image_base64: pdf.image_base64, original_sha256: pdf.original_sha256 })
    }
    onSend(input)
  }
  return <div className="va-compose">
    <header><h3>{source.title}</h3></header>
    {kind === 'pdf' ? <PdfVisualSelection key={source.id} sourceId={source.id} notebookId={notebookId} initialPage={initialPage} disabled={busy}
      onSnapshot={next => { setPdf(next); setDisplayedPdf(null); setSnapshotError('') }} />
      : <section className="va-original" aria-label="提问用原图">
        {original && <VisualImage image={original} alt="提问用原图" onVerified={() => setVerified(original.sha256)}
          onError={message => { setVerified(null); setLoadError(message) }} />}
        {!original && !loadError && <p role="status">正在读取已关联的原图…</p>}
        {!original && loadError && <p role="alert" className="va-error">{loadError}</p>}
        {loadError && <button type="button" className="text-button" onClick={() => setRetry(n => n + 1)}>重试读取原图</button>}
      </section>}
    {kind === 'pdf' && pdf && <figure className="va-confirmed"><figcaption>已确认的发送画面 · 第 {pdf.page} 页</figcaption>
      <img src={`data:${pdf.mime_type};base64,${pdf.image_base64}`} alt="本次发送的 PDF 画面" width={pdf.width} height={pdf.height}
        onLoad={e => {
          if (e.currentTarget.naturalWidth === pdf.width && e.currentTarget.naturalHeight === pdf.height) setDisplayedPdf(pdf)
          else { setDisplayedPdf(null); setSnapshotError('画面尺寸发生变化，请重新确认选区。') }
        }} onError={() => { setDisplayedPdf(null); setSnapshotError('无法显示选区快照，请重新确认选区。') }} />
      {snapshotError && <p role="alert" className="va-error">{snapshotError}</p>}
    </figure>}
    <form onSubmit={send} className="va-form">
      <label>视觉模型<select value={model?.id ?? ''} disabled={busy || !visionModels.length} onChange={e => setModelId(e.target.value)}>
        {!model && <option value="">{visionModels.length ? '请选择视觉模型' : '尚未配置可接收图像的连接'}</option>}
        {visionModels.map(item => <option key={item.id} value={item.id}>{item.name} · {item.chat_model}</option>)}</select></label>
      <label>关于图像的问题<textarea rows={3} required value={question} disabled={busy} onChange={e => onQuestion(e.target.value)}
        placeholder="例如：两组柱形中，哪一组更高？" /></label>
      {!model && <p className="va-hint">请在「模型与设置」中配置支持图像输入的 OpenAI 兼容或 Gemini 模型。</p>}
      <div className="va-send"><div><Image size={15} /><p>{kind === 'image'
        ? selectionLabel('image') : pdf ? selectionLabel('pdf', pdf.page, pdf.region) : '请先确认要发送的页面或选区。'}
        {frame && <small>{frame.width} × {frame.height} 像素</small>}</p></div>
        {model && <p className="va-hint">点击发送后，问题和上述画面将交给 {model.name} 的 {model.chat_model}。</p>}
        <button type="submit" className="button primary" disabled={!ready}>{busy ? <Loader2 size={14} className="spin" /> : <Send size={14} />}
          {busy ? '正在读取画面…' : '发送视觉问题'}</button>
      </div>
    </form>
  </div>
}
