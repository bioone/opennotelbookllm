// T20-A. A citation opened from a conversation records where it came from, so
// the reader can be put back on the same answer with the same unsent question.
//
// The record is deliberately smaller than a navigation stack: it names the
// message, the reading position inside the thread, and the draft. Restoring is
// by anchor rather than by a stored pixel offset, because the conversation can
// be re-laid out (window resize, panel change) while the evidence is open.
export type EvidenceReturn = {
  kind: 'chat'
  sessionId: string | null
  messageId: string
  // Viewport offset of the answer inside the thread at the moment it was opened.
  offset: number
  draft: string
}

export type EvidenceRestore = {
  // True only when the recorded answer was found in the thread it belongs to.
  anchored: boolean
  // The unsent question to put back, or null when the record belongs elsewhere.
  draft: string | null
}

const anchor = (messageId: string) => `[data-message-id="${messageId.replace(/["\\]/g, '\\$&')}"]`

export function captureEvidenceReturn(thread: HTMLElement | null, messageId: string, sessionId: string | null, draft: string): EvidenceReturn | null {
  const message = thread?.querySelector<HTMLElement>(anchor(messageId))
  if (!thread || !message) return null
  return {
    kind: 'chat',
    sessionId,
    messageId,
    offset: message.getBoundingClientRect().top - thread.getBoundingClientRect().top,
    draft,
  }
}

export function restoreEvidenceReturn(target: EvidenceReturn | null | undefined, thread: HTMLElement | null, sessionId: string | null): EvidenceRestore {
  // A draft belongs to the session it was written in, and a message that is no
  // longer in the open thread must not move the reader somewhere else.
  if (!target || target.kind !== 'chat' || target.sessionId !== sessionId) return { anchored: false, draft: null }
  const message = thread?.querySelector<HTMLElement>(anchor(target.messageId))
  if (thread && message) {
    const delta = message.getBoundingClientRect().top - thread.getBoundingClientRect().top - target.offset
    // Sub-pixel drift is not a move the reader could see, and writing it back
    // would fight the browser's own rounding.
    if (Math.abs(delta) >= 1) thread.scrollTop += delta
  }
  return { anchored: Boolean(thread && message), draft: target.draft || null }
}
