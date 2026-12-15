// Draft protection for the learning journal.
//
// The preview/entry on the server is the source of truth for what is SAVED,
// but the editor can hold an unsaved edit. This module keeps the two facts
// apart:
//   - `baseline` remembers the last server-known revision and saved body;
//   - `draft` is exactly what the user sees in the textarea;
//   - `dirty` means `draft` differs from `baseline.savedBody`.
//
// Every load/refresh/regenerate folds through `loadJournalEntry`, which never
// overwrites a dirty draft; the caller drops responses for a previous
// notebook/day by comparing the response key before folding.

export type JournalEntryView = {
  body: string
  generated_body?: string
  user_edited?: boolean
  exists?: boolean
  updated_at?: string | null
}

export type JournalBaseline = {
  revision: string
  savedBody: string
  userEdited: boolean
  exists: boolean
}

export type JournalDraftState = {
  key: string
  baseline: JournalBaseline | null
  draft: string
  dirty: boolean
  /** Latest draft-protection status for this key ('' when there is none). */
  notice: string
}

export type JournalLoad = { state: JournalDraftState; preservedDraft: boolean }

export type JournalLoadSource = 'initial' | 'refresh' | 'regenerate'

const KEY_SEPARATOR = '\u0000'

/** Identity of the panel state: one journal form per notebook and local day. */
export function journalKey(notebookId: string, day: string): string {
  return `${notebookId}${KEY_SEPARATOR}${day}`
}

/** FNV-1a over the body: enough to notice a changed saved text. */
function digest(text: string): string {
  let hash = 0x811c9dc5
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, '0')
}

/** Revision marker of a server view: persisted state, update time and body. */
export function journalRevision(entry: JournalEntryView): string {
  return `${entry.exists ? 'saved' : 'preview'}:${entry.updated_at ?? ''}:${digest(entry.body)}`
}

function baselineOf(entry: JournalEntryView): JournalBaseline {
  return {
    revision: journalRevision(entry),
    savedBody: entry.body,
    userEdited: entry.user_edited ?? false,
    exists: entry.exists ?? false,
  }
}

export function initialJournalState(notebookId: string, day: string): JournalDraftState {
  return { key: journalKey(notebookId, day), baseline: null, draft: '', dirty: false, notice: '' }
}

function preservedNotice(source: JournalLoadSource): string {
  if (source === 'regenerate') return '已按今日活动刷新生成稿；你有未保存的修改，编辑框内容已保留。'
  if (source === 'initial') return '日志已载入；你有未保存的修改，编辑框内容已保留。'
  return '今日安排已刷新；日志有未保存的修改，编辑框内容已保留。'
}

/**
 * Fold one server response into the editor state. A dirty draft always wins;
 * the saved baseline is still updated so the refresh is not lost work.
 */
export function loadJournalEntry(
  state: JournalDraftState,
  entry: JournalEntryView,
  source: JournalLoadSource = 'refresh',
): JournalLoad {
  if (state.dirty) {
    return {
      state: { ...state, baseline: baselineOf(entry), notice: preservedNotice(source) },
      preservedDraft: true,
    }
  }
  return {
    state: { ...state, baseline: baselineOf(entry), draft: entry.body, dirty: false, notice: '' },
    preservedDraft: false,
  }
}

/** Local keystrokes: recompute dirtiness against the known saved body. */
export function editJournalDraft(state: JournalDraftState, body: string): JournalDraftState {
  const saved = state.baseline
  const dirty = saved ? body !== saved.savedBody : body !== ''
  return { ...state, draft: body, dirty, notice: '' }
}

/** A successful PUT: the editor and the baseline agree again. */
export function markJournalSaved(state: JournalDraftState, entry: JournalEntryView): JournalDraftState {
  return { ...state, baseline: baselineOf(entry), draft: entry.body, dirty: false, notice: '' }
}

/** A failed PUT leaves `draft` and `dirty` untouched on purpose. */

export function isJournalStateFor(state: JournalDraftState, notebookId: string, day: string): boolean {
  return state.key === journalKey(notebookId, day)
}
