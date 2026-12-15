import { BookOpenCheck, History, RotateCcw } from 'lucide-react'
import type { QuizAttemptSummary, QuizDetail } from '../types'

export function QuizOverview({ quiz, busy, onStart, onRegenerate, onOpen, onOpenBook }: {
  quiz: QuizDetail; busy: boolean; onStart: () => void; onRegenerate: () => void; onOpen: (id: string) => void
  onOpenBook: () => void
}) {
  const current = quiz.attempts.filter(item => item.revision === quiz.revision)
  const next = current.some(item => item.status === 'answering') ? '继续作答' : current.length ? '重新测验' : '开始作答'
  const chronological = [...quiz.attempts].sort((a, b) => a.revision - b.revision || a.updated_at.localeCompare(b.updated_at) || a.id.localeCompare(b.id))
  function outcome(item: QuizAttemptSummary) {
    return item.status === 'submitted' ? `得分 ${item.correct ?? '—'} / ${item.total}` : `已答 ${item.answered} / ${item.total}`
  }
  return <><header className="quiz-overview"><h3>{quiz.title}</h3><p>第 {quiz.revision} 版 · {quiz.question_count} 题</p>
    <div><button type="button" className="button primary" disabled={busy} onClick={onStart}>{next}</button>
      <button type="button" className="button secondary" disabled={busy} onClick={onRegenerate}><RotateCcw size={14} />重新出题</button>
      <button type="button" className="button secondary" disabled={busy} onClick={onOpenBook}><BookOpenCheck size={14} />错题本</button></div>
  </header>
  <section aria-label="作答记录" className="quiz-history"><h4><History size={15} />作答记录</h4>
    {!chronological.length && <p>还没有作答记录。</p>}
    {chronological.map((item, index) => ({ item, number: index + 1 })).reverse().map(({ item, number }) =>
      <button type="button" key={item.id} aria-label={`查看第 ${number} 次作答`} disabled={busy} onClick={() => onOpen(item.id)}>
        <strong>第 {number} 次作答</strong><span>第 {item.revision} 版 · {item.status === 'submitted' ? '已交卷' : '进行中'}</span><b>{outcome(item)}</b>
      </button>)}
  </section></>
}
