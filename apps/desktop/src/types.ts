export type ChatSettings = { style: 'default' | 'study' | 'custom'; length: 'short' | 'default' | 'long'; custom_role?: string }
export type Notebook = { id: string; name: string; description: string; archived: boolean; created_at: string; updated_at: string; source_count: number; note_count: number; chat_settings?: ChatSettings | null }
export type Source = { id: string; title: string; kind: 'text' | 'pdf' | 'markdown' | 'web' | 'document' | 'audio'; url: string | null; status: 'ready' | 'failed'; chunk_count: number; insight_count: number; content_hash: string; created_at: string; updated_at: string; notebook_ids: string[]; topics: string[]; table_sheets?: string[]
  // G22: the labels the library route attaches, each with its own basis. A
  // workspace response carries no labels, so a source there may omit them.
  tags?: SourceTag[]
  // A public video yields a timed caption track or only its description. Only a
  // caption track may offer per-sentence time jumping.
  media_kind?: 'caption' | 'description' | null
  image_mime?: 'image/png' | 'image/jpeg' | null
  version_id?: string | null
  media_cues?: { start_ms: number; end_ms: number; text: string }[] | null
  /** Why a video's text is what it is when a caption expectation failed. */
  media_note?: string | null }
export type SourceContextLevel = 'excluded' | 'insights' | 'full'
/** Who gave this label, when, and whether it is still in force. */
export type SourceTag = { tag: string; provenance: string; state: 'proposed' | 'confirmed' | 'dismissed'; confidence: number | null; created_at: string }
export type Chunk = { kind?: 'source'; id: string; source_id: string; source_title: string; content: string; page: number | null; ordinal: number; start_char: number; end_char: number; content_hash: string; score?: number }
export type NoteSearchHit = { kind: 'note'; id: string; note_id: string; note_title: string; content: string; content_hash: string; start_char: number; end_char: number; score?: number }
export type InsightSearchHit = { kind: 'insight'; id: string; insight_id: string; insight_title: string; source_id: string; source_title: string; content: string; score: number }
export type SearchHit = Chunk | NoteSearchHit | InsightSearchHit
export type Note = {
  id: string; notebook_id: string; title: string; content: string; kind: 'manual' | 'answer' | 'transformation'
  created_at: string; updated_at: string; has_origin?: boolean; current_revision_id: string | null
}
// An Ask note's initial body can include an evidence appendix beyond its answer.
export type NoteOrigin = { origin_message_id: string | null; original_answer: string; original_answer_hash: string; body_matches_original: boolean; body_matches_saved?: boolean; save_request_id: string; snapshots: SavedCitation[] }
export type NoteDetail = Note & { origin: NoteOrigin | null }
export type Session = { id: string; notebook_id: string; title: string; created_at: string; updated_at: string }
type CitationSnapshot = { label: number; content: string; content_hash: string }
export type EpubChapter = { ordinal: number; title: string; start_char: number; end_char: number }
export type SourceCitation = CitationSnapshot & { kind?: 'source'; chunk_id: string | null; source_id: string | null; source_title: string; page: number | null; version_id?: string | null; excerpt_anchor?: { record_hash: string; start_char: number } }
export type NoteCitation = CitationSnapshot & { kind: 'note'; note_id: string | null; note_title: string; note_revision: string; page: null }
export type InsightCitation = CitationSnapshot & { kind: 'insight'; source_id: string | null; source_title: string; insight_id: string | null; insight_title: string; page: null; excerpt_anchor?: SourceExcerptAnchor }
export type Citation = SourceCitation | NoteCitation | InsightCitation
// T08. What a turn could say about its own grounding. The core reports one of
// these per turn; the reader distinguishes them in the message list, so an
// uncited answer never looks like one that carried evidence.
export type AnswerOutcomeKind = 'cited' | 'legacy_unverified' | 'model_omitted_citations' | 'insufficient_evidence' | 'partial_evidence' | 'conflicting_evidence'
export type AnswerOutcome = {
  kind: AnswerOutcomeKind; reason: string
  citation_count: number; evidence_items: number; matched_items: number; relevance_measured: boolean
}
export type SourceAnswerStatus = 'answered' | 'insufficient' | 'partial' | 'conflict'
export type StoredAnswerOutcome = AnswerOutcome | AnswerOutcomeKind | SourceAnswerStatus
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
export type SavedCitationResolution = {
  status: 'unavailable' | 'snapshot_only' | 'current_text_match' | 'verified_original'
  reason?: string; generation_proven?: boolean; verified_original?: boolean; open_current: boolean; locator?: CitationLocator
  source_id?: string; chunk_id?: string; open_version?: boolean; version_chunk?: Chunk
  epub_chapter?: EpubChapter; version_id?: string | null; current_version_id?: string; source_start_char?: number
}
export type Message = { id: string; session_id: string; role: 'user' | 'assistant'; content: string; citations: Citation[]; created_at: string; answer_outcome?: StoredAnswerOutcome | null; chat_settings?: ChatSettings | null }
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
export type ChatTurnResult = { message: Message; context_plan?: ContextPlan; outcome?: AnswerOutcome }
export type Provider = { id: string; name: string; kind: 'openai' | 'anthropic' | 'ollama' | 'gemini'; base_url: string; chat_model: string; embedding_model: string; has_key: boolean; is_default: boolean; source_chat_context_tokens: number | null }
export type SourceExcerptAnchor = { start_char: number; record_hash: string; record_chars?: number }
export type SourceExcerptCitation = CitationSnapshot & {
  kind: 'source_excerpt'; source_id: string | null; source_title: string; page: null; source_content_hash?: string
  version_id?: string | null; excerpt_anchor?: SourceExcerptAnchor
  epub_chapter?: EpubChapter; source_start_char?: number
}
export type SourceChatCitation = SourceExcerptCitation | InsightCitation
export type SavedCitation = Citation | SourceExcerptCitation
export type SourceChatSession = { id: string; source_id: string; title: string; provider_id: string | null; created_at: string; updated_at: string; turn_count: number }
export type SourceChatTurn = {
  id: string; question: string; answer: string; citations: SourceChatCitation[]; context_truncated: boolean; created_at: string
  answer_outcome?: StoredAnswerOutcome | null
  epub_chapter?: EpubChapter; chapter_version_id?: string
}
export type JobResultRef = { kind: string; id: string; revision_id?: string | null }
export type Job = {
  id: string; kind: string; status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled'
  phase: 'legacy' | 'queued' | 'extract' | 'prepare' | 'planning' | 'retrieval' | 'fetch' | 'provider' | 'answering' | 'synthesis' | 'publish' | 'done' | 'scheduled'
  progress: { done: number; total: number }; error: string | null
  source_id: string | null; notebook_id: string | null; created_at: string; updated_at: string
  retryable: boolean; retry_of: string | null; result: { report_id?: string; episode_id?: string; timeline_id?: string; result_ref?: JobResultRef; changed?: boolean; digest_id?: string; artifact_id?: string; revision_id?: string; reused_steps?: string[] } | null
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
export type JobNotification = {
  job_id: string; kind: string; status: 'completed' | 'failed' | 'cancelled'
  notebook_id: string | null; updated_at: string; read_at: string | null; error: string | null
  result: { artifact_id: string; revision_id: string } | null
}
export type JobNotificationsResponse = { notifications: JobNotification[]; unread_count: number }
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
  text_ranges?: [number, number][] | null
  table?: { start_page: number; continued: boolean; repeated_header: boolean } | null
  includes_ocr?: boolean
  kind: 'title' | 'paragraph' | 'list_item' | 'caption' | 'equation' | 'table_row'
  inferred_role?: boolean
  version_id?: string | null
  text: string; quality: string; line_count: number
  column: number; column_index: number
  x: number; y: number; width: number; height: number
}
export type LearningDeckSummary = { id: string; title: string; position: number; updated_at: string; card_count: number }
export type CellCitation = {
  source_id: string | null; source_title: string; source_version_id: string | null
  sheet: string; coordinate: string; raw: string; unit: string | null; missing: boolean; content_hash: string
}
export type DataTableCell = {
  value: string | null; unit: string | null; origin: 'source' | 'missing' | 'manual'; citation: CellCitation | null
}
export type DataTableSummary = {
  id: string; notebook_id: string; title: string; current_revision_id: string; revision_number: number
  row_count: number; column_count: number; updated_at: string
}
export type DataTableRevision = {
  id: string; revision_number: number; origin: 'generated' | 'manual_edit' | 'restored'; created_at: string
}
export type DataTableDetail = { table: DataTableSummary; revision: DataTableRevision; revisions: DataTableRevision[]; rows: DataTableCell[][] }
export type MindMapNode = {
  id: string; title: string; summary: string; edited: boolean; citations: SourceCitation[]; children: MindMapNode[]
}
export type MindMapSummary = { id: string; notebook_id: string; title: string; revision: number; node_count: number; updated_at: string }
export type MindMapDetail = MindMapSummary & { root: MindMapNode }
export type QuizKind = 'single_choice' | 'multiple_choice' | 'fill_blank'
export type QuizQuestion = { id: string; kind: QuizKind; prompt: string; hint: string; options: { id: string; text: string }[] }
export type QuizAnswer = { question_id: string; selected_ids?: string[]; text?: string }
export type QuizFeedback = {
  question_id: string; correct: boolean; correct_option_ids?: string[]; accepted_answers?: string[]
  explanation: string; citations: SourceCitation[]
}
export type QuizSummary = { id: string; notebook_id: string; title: string; revision: number; question_count: number; updated_at: string }
export type QuizAttemptSummary = {
  id: string; revision: number; version: number; status: 'answering' | 'submitted'
  answered: number; total: number; correct?: number; updated_at: string
}
export type QuizAttempt = QuizAttemptSummary & {
  quiz_id: string; notebook_id: string; questions: QuizQuestion[]; answers: QuizAnswer[]; result?: { correct: number; total: number; feedback: QuizFeedback[] }
}
export type QuizDetail = QuizSummary & { attempts: QuizAttemptSummary[] }
export type OverviewActivityKind = 'mind_map' | 'flashcards' | 'quiz'
export type OverviewActivityLink = { chapter_id: string; kind: OverviewActivityKind; artifact_id: string }
export type LearningOverviewSummary = { id: string; title: string; chapter_count: number; completed_count: number; updated_at: string }
export type LearningOverviewChapter = { id: string; title: string; body: string; question?: string; citations: SourceCitation[]; recommended: OverviewActivityKind[] }
export type LearningOverviewDetail = LearningOverviewSummary & {
  created_at: string; chapters: LearningOverviewChapter[]; progress: {
    version: number; current_chapter_id: string; completed_chapter_ids: string[]; activities: OverviewActivityLink[]
  }
}
export type Workspace = { artifact_catalog?: import('./artifact-library/catalog').CatalogSupplement; notebook: Notebook; sources: Source[]; notes: Note[]; sessions: Session[]; jobs: Job[]; artifacts: ArtifactSummary[]; decks: LearningDeckSummary[]; data_tables: DataTableSummary[]; mind_maps: MindMapSummary[]; quizzes: QuizSummary[]; learning_overviews: LearningOverviewSummary[]; short_videos: { id: string; title: string }[]; infographics: { id: string; title: string }[]; cinematic_videos: { id: string; title: string }[]; visual_answers: { id: string; question: string; source_title: string }[]; slides: { id: string; title: string; page_count: number; updated_at: string; video_id?: string | null }[] }
export type SourceDetail = { source: Source; content: string; chunks: Chunk[]; visual_kind?: 'image' | 'pdf'; chapters?: EpubChapter[] }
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
  // An address that served a PDF is staged by the core, so the main process has
  // to be told an item is waiting for extraction. It takes no arguments and
  // returns nothing: the asset key never reaches the renderer.
  reconcileImportExtractions(): Promise<void>
  readSourcePdf(sourceId: string, notebookId?: string): Promise<Uint8Array | null>
  readPodcastAudio(episodeId: string): Promise<Uint8Array | null>
  readPodcastAudio(episodeId: string, notebookId: string, timelineId: string | null): Promise<Uint8Array | null>
  armPodcastMicrophone(): Promise<void>
  exportNotebook(notebookId: string): Promise<boolean>
  backupWorkspace(): Promise<boolean>
  restoreWorkspace(): Promise<boolean>
  getDesktopNotificationPreference?(): Promise<boolean>
  setDesktopNotificationPreference?(enabled: boolean): Promise<boolean>
  onDesktopNotificationOpen?(callback: (jobId: string) => void): () => void
  importNotebook(): Promise<Notebook | null>
  runtime(): Promise<Runtime>
}

declare global { interface Window { notebook?: DesktopBridge } }

