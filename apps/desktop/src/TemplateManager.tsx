import { useEffect, useState, type FormEvent, type ReactNode } from 'react'
import { errorMessage, request } from './api'
import type { Provider, Transformation } from './types'

const path = '/api/transformations'
const providerLabel = (p: Provider) => `${p.name} · ${p.chat_model}`

export function templateProvider(template: Transformation, providers: Provider[]) {
  return template.provider_id
    ? providers.find(provider => provider.id === template.provider_id)
    : providers.find(provider => provider.is_default) ?? providers[0]
}

function ModelOptions({ providers }: { providers: Provider[] }) {
  return providers.map(provider => <option key={provider.id} value={provider.id}>{providerLabel(provider)}</option>)
}

type View = { kind: 'list' } | { kind: 'edit' | 'preview'; template?: Transformation } | { kind: 'delete'; template: Transformation }
type Props = {
  templates: Transformation[]
  providers: Provider[]
  onBusy: (busy: boolean) => void
  onSaved: (item: Transformation) => void
  onDeleted: (id: string) => void
  renderMarkdown: (text: string) => ReactNode
}

export function TemplateManager({ templates, providers, onBusy, onSaved, onDeleted, renderMarkdown }: Props) {
  const [view, setView] = useState<View>({ kind: 'list' })
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  function list() { setError(''); setView({ kind: 'list' }) }
  async function perform(action: () => Promise<void>) {
    if (busy) return
    setBusy(true); onBusy(true); setError('')
    try { await action() }
    catch (e) { setError(errorMessage(e)) }
    finally { setBusy(false); onBusy(false) }
  }
  const failure = error && <p className="error-box" role="alert">{error}</p>
  if (view.kind === 'edit') {
    return <TemplateEditor template={view.template} providers={providers} busy={busy} error={failure} onBack={list}
      onSave={fields => void perform(async () => {
        const saved = await request<Transformation>(view.template ? 'PATCH' : 'POST', view.template ? `${path}/${view.template.id}` : path, fields)
        onSaved(saved); list()
      })} />
  }
  if (view.kind === 'preview' && view.template) {
    return <Playground template={view.template} providers={providers} busy={busy} error={failure} onBack={list}
      perform={perform} renderMarkdown={renderMarkdown} />
  }
  if (view.kind === 'delete') {
    const { template } = view
    return <div className="modal-body">
      <p className="confirm-description">删除「{template.title}」会从所有笔记本的模板列表中移除它。已生成的洞见和笔记不受影响。</p>
      {failure}
      <div className="modal-actions"><span className="flex-spacer" />
        <button className="button secondary" disabled={busy} onClick={list}>返回模板列表</button>
        <button className="button destructive" disabled={busy} onClick={() => void perform(async () => {
          await request('DELETE', `${path}/${template.id}`)
          onDeleted(template.id); list()
        })}>确认删除模板</button>
      </div>
    </div>
  }
  return <div className="modal-body template-manager">
    <DefaultPrompt busy={busy} perform={perform} />
    <div className="template-toolbar"><h3>可用模板</h3><button className="button primary" onClick={() => setView({ kind: 'edit' })}>创建分析模板</button></div>
    {!templates.length && <p className="form-hint">还没有分析模板。创建一个模板后可试运行或生成洞见。</p>}
    {templates.map(template => {
      const provider = templateProvider(template, providers)
      return <article className="template-entry" key={template.id}>
        <div className="template-entry-info">
          <h4>{template.title}</h4>
          {template.apply_default && <span className="studio-badge">默认勾选</span>}
          {template.id.startsWith('builtin-') && <span className="studio-badge">内置</span>}
          {template.description && <p>{template.description}</p>}
          <small>{template.name !== template.title ? `${template.name} · ` : ''}{template.provider_id
            ? provider ? providerLabel(provider) : '模型连接已删除'
            : '系统默认模型'}</small>
        </div>
        <div className="template-entry-actions">
          <button className="text-button" aria-label={`编辑 ${template.title}`} onClick={() => setView({ kind: 'edit', template })}>编辑</button>
          <button className="text-button" aria-label={`试运行 ${template.title}`} onClick={() => setView({ kind: 'preview', template })}>试运行</button>
          <button className="text-button danger" aria-label={`删除 ${template.title}`} onClick={() => setView({ kind: 'delete', template })}>删除</button>
        </div>
      </article>
    })}
  </div>
}

function DefaultPrompt({ busy, perform }: { busy: boolean; perform: (action: () => Promise<void>) => Promise<void> }) {
  const [prompt, setPrompt] = useState('')
  const [loaded, setLoaded] = useState(false)
  const [saved, setSaved] = useState(false)
  useEffect(() => {
    let live = true
    request<{ default_prompt: string }>('GET', `${path}/default-prompt`).then(value => {
      if (!live) return
      setPrompt(value.default_prompt)
      setLoaded(true)
    }).catch(() => { if (live) setLoaded(true) })
    return () => { live = false }
  }, [])
  return <form className="form" onSubmit={event => { event.preventDefault(); setSaved(false); void perform(async () => { await request('PUT', `${path}/default-prompt`, { default_prompt: prompt.trim() }); setSaved(true) }) }}>
    <label>全局附加要求<span className="optional">选填，会加在每个模板前面</span>
      <textarea rows={3} maxLength={10000} disabled={busy || !loaded} value={prompt} onChange={event => { setPrompt(event.target.value); setSaved(false) }} placeholder="例如：用中文回答，并区分事实与推断。" />
    </label>
    <div className="modal-actions"><span className="flex-spacer" />{saved && <span role="status">附加要求已保存。</span>}<button className="button secondary" disabled={busy || !loaded}>保存附加要求</button></div>
  </form>
}

type Draft = Omit<Transformation, 'id'>
function TemplateEditor({ template, providers, busy, error, onBack, onSave }: {
  template?: Transformation; providers: Provider[]; busy: boolean; error: ReactNode; onBack: () => void; onSave: (fields: Draft) => void
}) {
  const [draft, setDraft] = useState<Draft>(() => template ? {
    name: template.name, title: template.title, description: template.description, prompt: template.prompt,
    provider_id: template.provider_id, apply_default: template.apply_default,
  } : { name: '', title: '', description: '', prompt: '', provider_id: null, apply_default: false })
  const field = <K extends keyof Draft,>(key: K, value: Draft[K]) => setDraft(previous => ({ ...previous, [key]: value }))
  const valid = draft.name.trim() && draft.prompt.trim()
  function submit(event: FormEvent) {
    event.preventDefault()
    if (valid && !busy) onSave(draft)
  }
  return <form className="modal-body form" onSubmit={submit}>
    <div className="form-two-columns">
      <label>模板名称<input required maxLength={200} disabled={busy} value={draft.name} onChange={e => field('name', e.target.value)} /></label>
      <label>显示标题<input maxLength={200} disabled={busy} placeholder="留空时使用模板名称" value={draft.title} onChange={e => field('title', e.target.value)} /></label>
    </div>
    <label>描述<textarea rows={2} maxLength={4000} disabled={busy} value={draft.description} onChange={e => field('description', e.target.value)} /></label>
    <label>分析要求<textarea required rows={6} maxLength={20000} disabled={busy} value={draft.prompt} onChange={e => field('prompt', e.target.value)} /></label>
    <label>模板模型<select disabled={busy} value={draft.provider_id ?? ''} onChange={e => field('provider_id', e.target.value || null)}>
      <option value="">系统默认模型</option>
      {draft.provider_id && !providers.some(provider => provider.id === draft.provider_id) && <option value={draft.provider_id}>原模型连接已删除（可更换）</option>}
      <ModelOptions providers={providers} />
    </select></label>
    <label className="check-label"><input type="checkbox" disabled={busy} checked={draft.apply_default} onChange={e => field('apply_default', e.target.checked)} />添加资料时默认勾选</label>
    {error}
    <div className="modal-actions"><span className="flex-spacer" />
      <button type="button" className="button secondary" disabled={busy} onClick={onBack}>返回模板列表</button>
      <button className="button primary" disabled={busy || !valid}>{busy ? '保存中…' : '保存模板'}</button>
    </div>
  </form>
}

function Playground({ template, providers, busy, error, onBack, perform, renderMarkdown }: {
  template: Transformation; providers: Provider[]; busy: boolean; error: ReactNode; onBack: () => void
  perform: (action: () => Promise<void>) => Promise<void>; renderMarkdown: (text: string) => ReactNode
}) {
  const [input, setInput] = useState(''), [model, setModel] = useState(''), [output, setOutput] = useState('')
  const recipient = model ? providers.find(provider => provider.id === model) : templateProvider(template, providers)
  function run(event: FormEvent) {
    event.preventDefault()
    if (busy || !input.trim() || !recipient) return
    setOutput('')
    void perform(async () => {
      const result = await request<{ output: string }>('POST', `${path}/${template.id}/preview`, { input_text: input, ...(model ? { provider_id: model } : {}) })
      setOutput(result.output)
    })
  }
  return <form className="modal-body form" onSubmit={run}>
    <h3>试运行：{template.title}</h3>
    <label>试运行模型<select disabled={busy} value={model} onChange={e => { setModel(e.target.value); setOutput('') }}>
      <option value="">按模板设置</option><ModelOptions providers={providers} />
    </select></label>
    <label>试运行输入<textarea required rows={7} maxLength={50000} disabled={busy} value={input} onChange={e => { setInput(e.target.value); setOutput('') }} /></label>
    <p className="form-hint">{recipient ? `仅将模板指令和粘贴的文字发给 ${providerLabel(recipient)}。` : '没有可用的试运行模型，请更换或先在「模型与设置」中配置。'}应用不会保存试运行的输入或输出。</p>
    {error}
    {output && <section className="template-preview" aria-label="试运行结果">{renderMarkdown(output)}</section>}
    <div className="modal-actions"><span className="flex-spacer" />
      <button type="button" className="button secondary" disabled={busy} onClick={onBack}>返回模板列表</button>
      <button className="button primary" disabled={busy || !input.trim() || !recipient}>{busy ? '试运行中…' : '运行试验'}</button>
    </div>
  </form>
}
