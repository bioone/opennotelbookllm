import { request } from './api'
import { reconcileTurn, useLiveTurn } from './LiveChat'
import type { ChatTurnResult, ContextPlan, Message, Session } from './types'

type Hooks = {
  onSession: (id: string) => void
  onMessages: (messages: Message[]) => void
  onDraft: (draft: string) => void
  onError: (error: string) => void
  // T06. The terminal event of a streamed turn already carries the context plan
  // (what this turn actually sent, measured in UTF-8 bytes). Hand it up so the
  // reader can say which sections were read; the core does not store it.
  onPlan: (messageId: string, plan: ContextPlan | undefined) => void
  refresh: (notebookId: string) => Promise<void>
}

export function useNotebookTurn(notebookId: string | null, ui: Hooks) {
  const live = useLiveTurn(notebookId)
  async function send(question: string, sessionId: string | null, context: object) {
    if (!notebookId) return
    await live.run(question, async turn => {
      let target = sessionId
      let confirmed = false
      const history = async () => (await request<{ messages: Message[] }>('GET', `/api/sessions/${target}`)).messages
      ui.onDraft(''); ui.onError('')
      try {
        if (!target) {
          const session = await request<Session>('POST', '/api/sessions', { notebook_id: notebookId, title: Array.from(question).slice(0, 44).join('') })
          target = session.id
          if (!turn.current()) return
          ui.onSession(target)
        }
        const receipt = await turn.send<ChatTurnResult>('/api/chat/stream', { ...context, session_id: target, message: question })
        confirmed = true
        if (turn.current()) ui.onPlan(receipt.message.id, receipt.context_plan)
        const messages = await history()
        if (turn.current()) {
          const outcome = receipt.message.answer_outcome ?? receipt.outcome
          ui.onMessages(outcome ? messages.map(message => message.id === receipt.message.id && message.answer_outcome == null
            ? { ...message, answer_outcome: outcome } : message) : messages)
        }
      } catch (error) {
        if (!turn.current()) return
        if (confirmed) ui.onError('回答已保存，但会话未能刷新；请重新打开会话，不要重复发送。')
        else {
          const result = await reconcileTurn(turn.id, async () => target ? history() : [], error)
          if (!turn.current()) return
          if (result.rows) ui.onMessages(result.rows)
          if (!result.saved) ui.onDraft(question)
          ui.onError(result.notice)
        }
      } finally { if (turn.current() && target) await ui.refresh(notebookId).catch(() => {}) }
    })
  }
  return { turn: live.turn, stop: live.stop, send }
}
