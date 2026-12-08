export type Notebook = { id: string; name: string; description: string; archived: boolean; created_at: string; updated_at: string; source_count: number; note_count: number }
export type Source = { id: string; title: string; kind: 'text' | 'pdf' | 'markdown' | 'web' | 'document' | 'audio'; url: string | null; status: 'ready' | 'failed'; chunk_count: number; insight_count: number; content_hash: string; created_at: string; updated_at: string; notebook_ids: string[]; topics: string[]
  // A public video yields a timed caption track or only its description. Only a
  // caption track may offer per-sentence time jumping.
  media_kind?: 'caption' | 'description' | null
  media_cues?: { start_ms: number; end_ms: number; text: string }[] | null }
export type SourceContextLevel = 'excluded' | 'insights' | 'full'
export type Chunk = { kind?: 'source'; id: string; source_id: string; source_title: string; content: string; page: number | null; ordinal: number; start_char: number; end_char: number; content_hash: string; score?: number }
export type NoteSearchHit = { kind: 'note'; id: string; note_id: string; note_title: string; content: string; content_hash: string; start_char: number; end_char: number; score?: number }
export type InsightSearchHit = { kind: 'insight'; id: string; insight_id: string; insight_title: string; source_id: string; source_title: string; content: string; score: number }
export type SearchHit = Chunk | NoteSearchHit | InsightSearchHit
export type Note = { id: string; notebook_id: string; title: string; content: string; kind: 'manual' | 'answer' | 'transformation'; created_at: string; updated_at: string; has_origin?: boolean }
// What a note saved from a committed answer keeps: that answer, and the evidence
// snapshots it actually carried. `body_matches_original` is false once the user
// has edited the body, so the original stays a separate read-only record.
export type NoteOrigin = { origin_message_id: string | null; original_answer: string; original_answer_hash: string; body_matches_original: boolean; save_request_id: string; snapshots: Citation[] }
export type NoteDetail = Note & { origin: NoteOrigin | null }
export type Session = { id: string; notebook_id: string; title: string; created_at: string; updated_at: string }
type CitationSnapshot = { label: number; content: string; content_hash: string }
export type SourceCitation = CitationSnapshot & { kind?: 'source'; chunk_id: string | null; source_id: string | null; source_title: string; page: number | null }
export type NoteCitation = CitationSnapshot & { kind: 'note'; note_id: string | null; note_title: string; note_revision: string; page: null }
export type InsightCitation = CitationSnapshot & { kind: 'insight'; source_id: string | null; source_title: string; insight_id: string | null; insight_title: string; page: null }
export type Citation = SourceCitation | NoteCitation | InsightCitation
// T08. What a turn could say about its own grounding. The core reports one of
// these per turn; the reader distinguishes them in the message list, so an
// uncited answer never looks like one that carried evidence.
export type AnswerOutcomeKind = 'cited' | 'model_omitted_citations' | 'insufficient_evidence'
export type AnswerOutcome = {
  kind: AnswerOutcomeKind; reason: string
  citation_count: number; evidence_items: number; matched_items: number; relevance_measured: boolean
}
// The marker the core writes into a saved answer when its own retrieval matched
// nothing (crates/notebook-core/src/evidence.rs: INSUFFICIENT_MARKER). Keeping it
// here means the reader can classify an already saved answer again after a
// restart, without trusting a transient response field.
export const INSUFFICIENT_MARKER = '> 依据不足：'
// Where the server proved the cited text sits on the current page. `exact` is a
// claim about that page's glyph boxes only: the box is normalized to the page as
// shown, so a renderer can hit it at any zoom.
export type CitationLocator = {
  page: number | null; exact: boolean
  phrase: string | null; occurrence: number | null
  box: { x: number; y: number; width: number; height: number } | null
  reason?: string
}
export type Message = { id: string; session_id: string; role: 'user' | 'assistant'; content: string; citations: Citation[]; created_at: string }
// T06. What the core says it actually sent on one turn: the window it used, the
// unit it measured in (UTF-8 bytes, one byte counted as one token — never a
// tokenizer count) and which parts of each document reached the model. Counts
// and positions only, never body text. A plan describes one run of the local
// core and is not stored with the answer, so it is only shown for the turn that
// has just happened.
export type ContextCoverageSection = {
  source_id: string; source_title: string
  kind: 'page' | 'heading' | 'segment' | 'document' | 'note' | 'insight'
  page: number | null; first_ordinal: number; last_ordinal: number
  chunks_total: number; chunks_selected: number; tail: boolean
}
export type ContextPlanCoverage = {
  mode: 'complete' | 'full_text' | 'ranked' | 'ranked_with_tail' | 'unmapped'
  sections_total: number; sections_covered: number; sections_truncated: boolean
  tails_total: number; tails_covered: number; tail_covered: boolean
  coverage_items: number; coverage_swaps: number
  trades: { dropped_chunk_id: string; added_chunk_id: string }[]
  sections: ContextCoverageSection[]
}
export type ContextPlan = {
  encoding: string; estimated: boolean
  window_tokens: number; output_reserve_tokens: number
  evidence_count: number; evidence_chunk_ids: string[]
  history_pairs_included: number; history_pairs_omitted: number; omitted_reason: string | null
  estimate: {
    unit: string; tokens_assumed_per_byte: number; exact: boolean
    input_budget_tokens: number; request_estimate_tokens: number
    evidence_estimate_tokens: number; history_estimate_tokens: number
    fixed_estimate_tokens: number; margin_estimate_tokens: number; note: string
  }
  coverage: ContextPlanCoverage
}
// The terminal event of one streamed turn. `context_plan` is missing only when
// an older core answered.
export type ChatTurnResult = { message: Message; context_plan?: ContextPlan }
export type Provider = { id: string; name: string; kind: 'openai' | 'anthropic' | 'ollama' | 'gemini'; base_url: string; chat_model: string; embedding_model: string; has_key: boolean; is_default: boolean; source_chat_context_tokens: number | null }
export type SourceExcerptCitation = CitationSnapshot & { kind: 'source_excerpt'; source_id: string; source_title: string; page: null }
export type SourceChatCitation = SourceExcerptCitation | InsightCitation
export type SourceChatSession = { id: string; source_id: string; title: string; provider_id: string | null; created_at: string; updated_at: string; turn_count: number }
export type SourceChatTurn = { id: string; question: string; answer: string; citations: SourceChatCitation[]; context_truncated: boolean; created_at: string }
export type Job = {
  id: string; kind: string; status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled'
  phase: 'legacy' | 'queued' | 'extract' | 'prepare' | 'fetch' | 'provider' | 'publish' | 'done' | 'scheduled'
  progress: { done: number; total: number }; error: string | null
  source_id: string | null; notebook_id: string | null; created_at: string; updated_at: string
  retryable: boolean; retry_of: string | null; result: { changed?: boolean; digest_id?: string; artifact_id?: string; reused_steps?: string[] } | null
  resumable: boolean; remote_state: 'none' | 'unknown'; not_before: string | null
  step_summary?: { total: number; completed: number; unknown_remote: number }; last_event_id?: number
}
export type JobStep = {
  id: string; job_id: string; step_key: string; attempt: number
  kind: 'local_deterministic' | 'remote_idempotent' | 'remote_unknown'
  state: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled' | 'unknown_remote'
  input_digest: string; output: unknown; external_request_key: string | null
  error: string | null; started_at: string; updated_at: string
}
export type JobEvent = { seq: number; job_id: string; step_key: string | null; kind: string; payload: unknown; created_at: string }
export type TaskCenterResponse = { jobs: Job[] }
export type ArtifactKind = 'report' | 'study_guide' | 'faq'
export type ArtifactSummary = {
  id: string; notebook_id: string; kind: ArtifactKind; title: string
  current_revision_id: string | null; created_at: string; updated_at: string
  revision_number: number; origin: string; section_count: number; evidence_count: number
}
export type ArtifactEvidence = {
  evidence_id: string; section_id: string; label: number; kind: string
  source_id: string | null; source_version_id: string | null; chunk_id: string | null
  source_title: string; page: number | null; content: string; content_hash: string
}
export type ArtifactSectionView = {
  id: string; heading: string; body: string; edited_by_user: boolean; status: string
  evidence_ids: string[]; evidence: ArtifactEvidence[]
}
export type ArtifactRevisionSummary = { id: string; revision_number: number; parent_revision_id: string | null; origin: string; title: string; model_name: string | null; created_at: string }
export type ArtifactDetail = {
  artifact: { id: string; notebook_id: string; kind: ArtifactKind; title: string; current_revision_id: string | null; created_at: string; updated_at: string }
  revision: { id: string; revision_number: number; parent_revision_id: string | null; origin: string; template_id: string | null; provider_id: string | null; model_name: string | null; title: string; created_at: string }
  sections: ArtifactSectionView[]
  evidence: ArtifactEvidence[]
  revisions: ArtifactRevisionSummary[]
}
export type ImportJob = Omit<Job, 'result'> & {
  batch_id: string; position: number; label: string;
  result: { source_id: string; created: boolean } | null
}
export type EmbeddingMode = 'ask' | 'always' | 'never'
export type ImportSettings = { default_embedding_option: EmbeddingMode }
export type FileSelection = { id: string; names: string[] }
export type ImportOptions = { notebook_ids: string[]; transformation_ids: string[]; embed: boolean; title?: string }
export type Transformation = { id: string; name: string; title: string; description: string; prompt: string; apply_default: boolean; provider_id: string | null }
export type SourceInsight = { id: string; source_id: string; title: string; content: string; created_at: string }
// One block of a PDF page, in normalized visible-page space (0..1 from the
// top-left, y downward) so a highlight lands in the same place at any zoom.
// `ordinal` is the reading order inside the page; `column` counts the column
// cuts above the block and `column_index` says which side it came from.
export type DocBlock = {
  id: string; page: number; ordinal: number
  kind: 'title' | 'paragraph' | 'list_item'
  text: string; quality: string; line_count: number
  column: number; column_index: number
  x: number; y: number; width: number; height: number
}
export type LearningDeckSummary = { id: string; title: string; position: number; updated_at: string; card_count: number }
export type Workspace = { notebook: Notebook; sources: Source[]; notes: Note[]; sessions: Session[]; jobs: Job[]; artifacts: ArtifactSummary[]; decks: LearningDeckSummary[] }
export type SourceDetail = { source: Source; content: string; chunks: Chunk[] }
export type Runtime = { state: 'ready' | 'error' | 'starting'; version: string; error?: string; key_storage: 'encrypted' | 'memory' }
export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
export interface DesktopBridge {
  request<T>(method: HttpMethod, path: string, body?: unknown): Promise<T>
  openStream(method: 'GET' | 'POST', path: string, body?: unknown): Promise<string>
  readStream(handle: string): Promise<string | null>
  closeStream(handle: string): Promise<void>
  pickImportFiles(): Promise<FileSelection | null>
  dropImportFiles(files: File[]): Promise<FileSelection | null>
  importFiles(selection: string, options: ImportOptions): Promise<ImportJob[]>
  readSourcePdf(sourceId: string): Promise<Uint8Array | null>
  readPodcastAudio(episodeId: string): Promise<Uint8Array | null>
  exportNotebook(notebookId: string): Promise<boolean>
  backupWorkspace(): Promise<boolean>
  restoreWorkspace(): Promise<boolean>
  importNotebook(): Promise<Notebook | null>
  runtime(): Promise<Runtime>
}

declare global { interface Window { notebook?: DesktopBridge } }

