export type Notebook = { id: string; name: string; description: string; archived: boolean; created_at: string; updated_at: string; source_count: number; note_count: number }
export type Source = { id: string; title: string; kind: 'text' | 'pdf' | 'markdown' | 'web'; url: string | null; status: 'ready' | 'failed'; chunk_count: number; content_hash: string; created_at: string; notebook_ids: string[] }
export type Chunk = { id: string; source_id: string; source_title: string; content: string; page: number | null; ordinal: number; start_char: number; end_char: number; content_hash: string; score?: number }
export type Note = { id: string; notebook_id: string; title: string; content: string; kind: 'manual' | 'answer' | 'transformation'; created_at: string; updated_at: string }
export type Session = { id: string; notebook_id: string; title: string; created_at: string; updated_at: string }
export type Citation = { label: number; chunk_id: string; source_id: string; source_title: string; page: number | null; content: string; content_hash: string }
export type Message = { id: string; session_id: string; role: 'user' | 'assistant'; content: string; citations: Citation[]; created_at: string }
export type Provider = { id: string; name: string; kind: 'openai' | 'anthropic' | 'ollama'; base_url: string; chat_model: string; embedding_model: string; has_key: boolean; is_default: boolean }
export type Job = { id: string; kind: string; status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled'; error: string | null; source_id: string | null; notebook_id: string | null; created_at: string; updated_at: string }
export type Transformation = { id: string; name: string; prompt: string }
export type Workspace = { notebook: Notebook; sources: Source[]; notes: Note[]; sessions: Session[]; jobs: Job[] }
export type SourceDetail = { source: Source; content: string; chunks: Chunk[] }
export type Runtime = { state: 'ready' | 'error' | 'starting'; version: string; error?: string; key_storage: 'encrypted' | 'memory' }
export type HttpMethod = 'GET' | 'POST' | 'PATCH' | 'DELETE'
export interface DesktopBridge {
  request<T>(method: HttpMethod, path: string, body?: unknown): Promise<T>
  importFiles(notebookId: string): Promise<{ imported: Source[]; errors: { name: string; error: string }[]; warnings?: { name: string; error: string }[] }>
  exportNotebook(notebookId: string): Promise<boolean>
  importNotebook(): Promise<Notebook | null>
  runtime(): Promise<Runtime>
}

declare global { interface Window { notebook?: DesktopBridge } }
