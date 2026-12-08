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
export type Message = { id: string; session_id: string; role: 'user' | 'assistant'; content: string; citations: Citation[]; created_at: string }
export type Provider = { id: string; name: string; kind: 'openai' | 'anthropic' | 'ollama' | 'gemini'; base_url: string; chat_model: string; embedding_model: string; has_key: boolean; is_default: boolean; source_chat_context_tokens: number | null }
export type SourceExcerptCitation = CitationSnapshot & { kind: 'source_excerpt'; source_id: string; source_title: string; page: null }
export type SourceChatCitation = SourceExcerptCitation | InsightCitation
export type SourceChatSession = { id: string; source_id: string; title: string; provider_id: string | null; created_at: string; updated_at: string; turn_count: number }
export type SourceChatTurn = { id: string; question: string; answer: string; citations: SourceChatCitation[]; context_truncated: boolean; created_at: string }
export type Job = {
  id: string; kind: string; status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled'
  phase: 'legacy' | 'queued' | 'extract' | 'prepare' | 'fetch' | 'provider' | 'publish' | 'done'
  progress: { done: number; total: number }; error: string | null
  source_id: string | null; notebook_id: string | null; created_at: string; updated_at: string
  retryable: boolean; retry_of: string | null; result: { changed?: boolean } | null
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
export type Workspace = { notebook: Notebook; sources: Source[]; notes: Note[]; sessions: Session[]; jobs: Job[] }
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

