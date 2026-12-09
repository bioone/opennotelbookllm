import { useState } from 'react'
import { ArrowUpRight, Plus } from 'lucide-react'
import type { OverviewActivityItem, OverviewActivityKind, OverviewActivityLink } from './contracts'
import './chapter-activities.css'

const kinds: OverviewActivityKind[] = ['mind_map', 'flashcards', 'quiz']
const labels: Record<OverviewActivityKind, string> = { mind_map: '思维导图', flashcards: '学习卡片', quiz: '测验' }

type Props = {
  recommended: OverviewActivityKind[]
  linked: OverviewActivityLink[]
  items: OverviewActivityItem[]
  busy: boolean
  onAttach: (kind: OverviewActivityKind, id: string) => void
  onDetach: (kind: OverviewActivityKind, id: string) => void
  onOpen: (kind: OverviewActivityKind, id?: string) => void
  active?: { kind: OverviewActivityKind; artifactId?: string }
}

export function ChapterActivities(props: Props) {
  const [choices, setChoices] = useState<Partial<Record<OverviewActivityKind, string>>>({})
  if (!props.recommended.length) return null
  return <section aria-label="章节活动" className="chapter-activities">
    <h3>章节活动</h3>
    {kinds.filter(kind => props.recommended.includes(kind)).map(kind => {
      const label = labels[kind]
      const attached = props.linked.filter(link => link.kind === kind)
      const attachedIds = new Set(attached.map(link => link.artifact_id))
      const local = props.items.filter(item => item.kind === kind)
      const available = local.filter(item => !attachedIds.has(item.id))
      const selected = available.find(item => item.id === choices[kind])?.id ?? available[0]?.id
      const active = props.active?.kind === kind ? props.active : undefined
      return <section key={kind} aria-label={label} className="chapter-activity-group">
        <header><h4>{label}</h4>{props.recommended.includes(kind) && <span className="chapter-activity-recommended">推荐</span>}</header>
        {attached.length > 0 && <ul>{attached.map(link => {
          const item = local.find(candidate => candidate.id === link.artifact_id)
          return <li key={link.artifact_id}>
            <span className="chapter-activity-status">已加入</span>
            {item ? <button type="button" className="chapter-activity-open" disabled={props.busy}
              aria-current={active?.artifactId === item.id ? 'true' : undefined} aria-label={`打开${label} ${item.title}`}
              onClick={() => props.onOpen(kind, item.id)}>
              <span>{item.title}</span><ArrowUpRight size={14} aria-hidden="true" />
            </button> : <span className="chapter-activity-unavailable">当前笔记本中未找到活动 <code>{link.artifact_id}</code></span>}
            <button type="button" className="text-button chapter-activity-remove" disabled={props.busy}
              aria-label={`移除${label} ${item?.title ?? link.artifact_id}`}
              onClick={() => props.onDetach(kind, link.artifact_id)}>移除</button>
          </li>
        })}</ul>}
        <div className="chapter-activity-actions">
          {selected !== undefined && <>
            <label><span>加入已有{label}</span>
              <select aria-label={`加入已有${label}`} value={selected} disabled={props.busy}
                onChange={event => {
                  const id = event.currentTarget.value
                  setChoices(current => ({ ...current, [kind]: id }))
                }}>
                {available.map(item => <option key={item.id} value={item.id}>{item.title}</option>)}
              </select>
            </label>
            <button type="button" className="button secondary" disabled={props.busy}
              onClick={() => props.onAttach(kind, selected)}>添加{label}</button>
          </>}
          <button type="button" className="text-button chapter-activity-create" disabled={props.busy}
            aria-current={active && !active.artifactId ? 'true' : undefined} onClick={() => props.onOpen(kind)}>
            <Plus size={14} aria-hidden="true" />新建{label}
          </button>
          {attached.length > 0 && <small>加入其他{label}会替换本章关联，原作品仍保存在工作室。</small>}
        </div>
      </section>
    })}
  </section>
}
