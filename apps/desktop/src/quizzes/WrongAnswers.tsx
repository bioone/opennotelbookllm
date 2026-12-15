// The wrong-answer book. Every row is a derived projection of one committed
// attempt: the original answer, the correct answer, the graded explanation and
// the evidence at grading time. The note is the only editable part; the
// resolution state is server-derived and only an independent pass sets it.
import { useEffect, useState } from 'react'
import { CheckCircle2, CircleHelp, Quote, RotateCcw, Save } from 'lucide-react'
import { errorMessage, request } from '../api'
import { StudioSourceCitation } from '../StudioSourceCitation'
import type { SavedCitationResolution, SourceCitation, WrongAnswerBook, WrongAnswerEntry, WrongAnswerNote } from '../types'
import './wrong-answers.css'

const kindLabels: Record<WrongAnswerEntry['kind'], string> = {
  single_choice: '单选题', multiple_choice: '多选题', fill_blank: '填空题',
}
const stepLabels: Record<string, string> = { hint: '提示', evidence: '关键证据', reasoning: '解题思路', answer: '答案' }

export function WrongAnswers({ notebookId, onPractice, onOpenCitation, onClose, busy }: {
  notebookId: string
  onPractice: (entry: WrongAnswerEntry) => void
  onOpenCitation: (citation: SourceCitation, resolution: SavedCitationResolution) => void
  onClose: () => void
  busy: boolean
}) {
  const base = `/api/notebooks/${notebookId}/wrong-answers`
  const [book, setBook] = useState<WrongAnswerBook | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [quizFilter, setQuizFilter] = useState('')
  const [sourceFilter, setSourceFilter] = useState('')
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const [saving, setSaving] = useState('')
  const [picked, setPicked] = useState<{ attemptId: string; questionId: string; label: number } | null>(null)
  const [retry, setRetry] = useState(0)

  useEffect(() => {
    let live = true
    setLoading(true)
    setError('')
    request<WrongAnswerBook>('GET', base)
      .then(data => { if (live) setBook(data) })
      .catch(cause => { if (live) setError(errorMessage(cause)) })
      .finally(() => { if (live) setLoading(false) })
    return () => { live = false }
  }, [base, retry])

  const key = (entry: WrongAnswerEntry) => entry.attempt_id + ':' + entry.question_id
  const entries = (book?.entries ?? []).filter(entry =>
    (!quizFilter || entry.quiz_id === quizFilter) &&
    (!sourceFilter || entry.citations.some(citation => citation.source_id === sourceFilter)))

  async function saveNote(entry: WrongAnswerEntry) {
    const identity = key(entry)
    const note = drafts[identity] ?? entry.note ?? ''
    setSaving(identity); setError(''); setNotice('')
    try {
      const saved = await request<WrongAnswerNote>('PUT',
        `${base}/${entry.attempt_id}/questions/${entry.question_id}/note`, { note })
      setBook(old => old && {
        ...old,
        entries: old.entries.map(item => key(item) === identity
          ? { ...item, note: saved.note, note_updated_at: saved.note_updated_at } : item),
      })
      setDrafts(old => { const next = { ...old }; delete next[identity]; return next })
      setNotice('备注已保存。')
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setSaving('')
    }
  }

  return <section className="wrong-book" aria-label="错题本">
    <header className="wrong-head">
      <div><h3>错题本</h3>
        <p>每次交卷中被判错的题目各收一条；再次做错会新增一条，原来的记录不会被改写。</p></div>
      <button type="button" className="text-button" disabled={busy} onClick={onClose}>返回测验</button>
    </header>
    <div className="wrong-filters">
      <label>按测验筛选<select aria-label="按测验筛选" value={quizFilter} onChange={event => setQuizFilter(event.target.value)}>
        <option value="">全部测验</option>{(book?.quizzes ?? []).map(quiz => <option key={quiz.id} value={quiz.id}>{quiz.title}</option>)}
      </select></label>
      <label>按资料筛选<select aria-label="按资料筛选" value={sourceFilter} onChange={event => setSourceFilter(event.target.value)}>
        <option value="">全部资料</option>{(book?.sources ?? []).map(source => <option key={source.id} value={source.id}>{source.title}</option>)}
      </select></label>
      <span>{loading ? '正在读取…' : `共 ${entries.length} 条`}{book?.truncated && '（仅显示最近的记录）'}</span>
    </div>
    <p className="form-hint" role="note"><CircleHelp size={13} aria-hidden="true" />只有再次作答时独立答对（没有看任何提示或步骤）才算通过；提示记录和卡片自评分开保留，都不会把错题算作已完成。</p>
    {error && <div className="quiz-error" role="alert"><p>{error}</p>
      <button className="text-button" type="button" disabled={busy} onClick={() => setRetry(value => value + 1)}>重新读取错题本</button></div>}
    {notice && <p className="quiz-notice" role="status"><CheckCircle2 size={14} />{notice}</p>}
    {!loading && !entries.length && <p>还没有错题。交卷后，判错的题目会出现在这里。</p>}
    {entries.map(entry => {
      const identity = key(entry)
      const citation = picked?.attemptId === entry.attempt_id && picked.questionId === entry.question_id
        ? entry.citations.find(item => item.label === picked.label) : undefined
      const gradedAt = entry.graded_at.replace('T', ' ').slice(0, 19)
      return <article className="wrong-entry" key={identity} aria-label={`错题：${entry.prompt}`}>
        <header><strong>{entry.prompt}</strong>
          <span className={entry.resolution.state === 'resolved_independent' ? 'wrong-resolved' : 'wrong-open'}>
            {entry.resolution.state === 'resolved_independent' ? '已独立通过' : '待独立通过'}
          </span></header>
        <p className="wrong-meta">{entry.quiz_title} · 第 {entry.revision} 版 · 第 {entry.question_index} 题 · {kindLabels[entry.kind]} · 交卷于 {gradedAt}</p>
        <dl className="wrong-answers">
          <dt>你的原答</dt><dd>{entry.original_answer.text}</dd>
          <dt>正确答案</dt><dd>{entry.correct_answer.join('、') || '—'}</dd>
          <dt>解析</dt><dd>{entry.explanation}</dd>
        </dl>
        {entry.help.steps.length > 0 && <p className="wrong-signals">已记录的提示：{entry.help.steps.map(step => stepLabels[step.kind] ?? step.kind).join('、')}</p>}
        {entry.retries.length > 0 && <details className="wrong-retries"><summary>复答记录（{entry.retries.length}）</summary>
          <ul>{entry.retries.map(item => <li key={item.attempt_id}>
            {item.answered_at.replace('T', ' ').slice(0, 19)} · {item.correct ? '答对' : '答错'}{item.help_used ? '（用了提示）' : '（未用提示）'} · 复答：{item.answer.text}
          </li>)}</ul></details>}
        <div className="quiz-cites">{entry.citations.map(item =>
          <button type="button" key={item.label} aria-label={`核对错题引用 ${item.label} ${item.source_title}`}
            aria-pressed={citation?.label === item.label}
            onClick={() => setPicked({ attemptId: entry.attempt_id, questionId: entry.question_id, label: item.label })}>
            <Quote size={12} aria-hidden="true" />[{item.label}] {item.source_title}{item.page != null && ` · 第 ${item.page} 页`}</button>)}</div>
        {citation && <StudioSourceCitation key={`${identity}:${citation.label}`} citation={citation}
          path={`/api/notebooks/${notebookId}/quizzes/${entry.quiz_id}/attempts/${entry.attempt_id}/questions/${entry.question_id}/citations/${citation.label}/resolve`}
          title="题目引用快照" versionLabel="查看出题时的解析段落" className="quiz-citation"
          onOpen={onOpenCitation} />}
        <div className="wrong-note">
          <label>错因备注<textarea aria-label="错题备注" rows={2} maxLength={500} disabled={busy || saving === identity}
            value={drafts[identity] ?? entry.note ?? ''} placeholder="例如：把实验条件看反了。"
            onChange={event => setDrafts(old => ({ ...old, [identity]: event.target.value }))} /></label>
          <button type="button" className="button secondary" disabled={busy || saving === identity} onClick={() => void saveNote(entry)}>
            <Save size={14} />{saving === identity ? '正在保存…' : '保存备注'}</button>
        </div>
        <footer className="wrong-actions">
          <button type="button" className="button primary" disabled={busy} onClick={() => onPractice(entry)}>
            <RotateCcw size={14} />再练一次</button>
          <span>只练这道已经收集的题；原始作答保持不变。</span>
        </footer>
      </article>
    })}
  </section>
}
