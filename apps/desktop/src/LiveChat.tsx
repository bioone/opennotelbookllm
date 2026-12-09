import { useEffect, useRef, useState } from 'react'
import { errorMessage } from './api'
import { liveEvents } from './live-events'
import './live-chat.css'

type Preview = { question: string; text: string; phase: string }
type ChatEvent<T> =
  | { type: 'phase'; phase: string }
  | { type: 'delta'; content: string }
  | { type: 'complete'; result: T }
  | { type: 'error'; message: string }
type Run = {
  id: string
  current: () => boolean
  send<T>(path: string, body: object): Promise<T>
}
const phases: Record<string, string> = {
  retrieval: '正在读取所选证据…', answering: '正在生成回答…', publish: '正在核对引用并保存…',
  reconcile: '正在读取已保存的记录…', stopping: '正在停止接收…',
}

export function LivePreview({ turn }: { turn: Preview }) {
  return <><p className="form-hint" role="status">{phases[turn.phase] ?? '正在准备问答…'}</p>
    {turn.text && <><small className="form-hint">生成预览 · 引用待核验</small>
      <p className="live-answer" aria-label="尚未保存的回答">{turn.text}</p></>}</>
}

export function useLiveTurn(scope: string | null) {
  const key = useRef(scope)
  key.current = scope
  const active = useRef<{ scope: string; controller: AbortController } | null>(null)
  const [preview, update] = useState<(Preview & { scope: string }) | null>(null)
  useEffect(() => () => {
    if (active.current?.scope === scope) {
      active.current?.controller.abort()
      active.current = null
      update(previous => previous?.scope === scope ? null : previous)
    }
  }, [scope])

  async function run(question: string, operation: (run: Run) => Promise<void>) {
    if (!scope || active.current) return
    const controller = new AbortController()
    const item = { scope, controller }
    const id = crypto.randomUUID()
    active.current = item
    const current = () => active.current === item && key.current === scope
    update({ scope, question, phase: 'prepare', text: '' })
    try {
      await operation({ id, current, async send<T>(path: string, body: object) {
        try {
          for await (const event of liveEvents<ChatEvent<T>>('POST', path, { ...body, request_id: id }, controller.signal)) {
            if (!current()) throw new Error('已离开问答页面。')
            if (event.type === 'complete') return event.result
            if (event.type === 'error') throw new Error(event.message)
            if (event.type === 'phase') update(previous => previous && { ...previous, phase: event.phase })
            if (event.type === 'delta') update(previous => previous && { ...previous, text: previous.text + event.content })
          }
          throw new Error('连接在确认回答之前断开，未自动重发。')
        } finally {
          if (current()) update(previous => previous && { ...previous, phase: 'reconcile', text: '' })
        }
      } })
    } finally {
      if (active.current === item) {
        active.current = null
        update(null)
      }
    }
  }
  function stop() {
    const turn = active.current
    if (!turn || turn.scope !== scope) return
    update(previous => previous && { ...previous, phase: 'stopping', text: '' })
    turn.controller.abort(new Error('已停止接收。'))
  }
  const turn = preview?.scope === scope ? preview : null
  return { turn, run, stop }
}

export const canStopTurn = (turn: Preview) => !['stopping', 'reconcile'].includes(turn.phase)

export async function reconcileTurn<T extends { id: string }>(id: string, load: () => Promise<T[]>, failure: unknown) {
  try {
    const rows = await load()
    const saved = rows.some(item => item.id === id)
    return { rows, saved, notice: saved ? '已从会话记录恢复已保存的回答。' : `${errorMessage(failure)} 已重新读取会话；以保存记录为准。` }
  } catch {
    return { rows: null, saved: false, notice: `${errorMessage(failure)} 无法确认保存状态；请先重新打开会话查看，不要直接重复发送。` }
  }
}
