# Desktop native contract — 0.1.0

Upstream reference: lfnovo/open-notebook @ ef2ef536f0a22af363c03429333af699f0e643ca (1.16.0).
This is a new native desktop implementation. Its API is deliberately not wire compatible with all upstream APIs.

## Ownership

- Rust owns SQLite, notebooks, sources, chunks, notes, sessions/messages, provider configuration (except secrets at rest), retrieval and AI calls.
- Electron owns native file dialogs, PDF.js extraction, encrypted API-key vault, backend process lifecycle, and a restricted IPC proxy.
- React consumes the typed desktop bridge. No direct arbitrary IPC, filesystem or network access.
- Rust listens on 127.0.0.1:0, requires a random `ON_SESSION_TOKEN` bearer token on every /api request, and prints exactly one JSON ready line to stdout: `{ "event":"ready", "port":1234 }`.
- CLI: `open-notebook-core --data-dir <absolute-path>`; database `notebook.sqlite3` inside that directory. All other logs go to stderr.

## JSON conventions

All timestamps UTC RFC3339. IDs are opaque strings; user-owned entities usually use UUIDs, built-in transformations have stable IDs. Errors: non-2xx `{ "error": "actionable message", "code": "not_found|validation|provider|internal" }`. Successful delete: `{ "ok": true }`.

```ts
type Notebook = { id:string; name:string; description:string; archived:boolean; created_at:string; updated_at:string; source_count:number; note_count:number };
type Source = { id:string; title:string; kind:'text'|'pdf'|'markdown'|'web'; url:string|null; status:'ready'|'failed'; chunk_count:number; content_hash:string; created_at:string; notebook_ids:string[] };
type Chunk = { id:string; source_id:string; source_title:string; content:string; page:number|null; ordinal:number; start_char:number; end_char:number; content_hash:string; score?:number };
type Note = { id:string; notebook_id:string; title:string; content:string; kind:'manual'|'answer'|'transformation'; created_at:string; updated_at:string };
type Session = { id:string; notebook_id:string; title:string; created_at:string; updated_at:string };
type Citation = { label:number; chunk_id:string; source_id:string; source_title:string; page:number|null; content:string; content_hash:string };
type Message = { id:string; session_id:string; role:'user'|'assistant'; content:string; citations:Citation[]; created_at:string };
type Provider = { id:string; name:string; kind:'openai'|'anthropic'|'ollama'; base_url:string; chat_model:string; embedding_model:string; has_key:boolean; is_default:boolean };
type Job = { id:string; kind:string; status:'queued'|'running'|'completed'|'failed'|'cancelled'; error:string|null; source_id:string|null; notebook_id:string|null; created_at:string; updated_at:string };
type Transformation = { id:string; name:string; prompt:string };
```

## Endpoints (bearer authenticated)

- GET /api/health → `{status:'ok',version:'0.1.0',storage:'sqlite',runtime:'rust'}`
- GET /api/notebooks → `Notebook[]`
- POST /api/notebooks `{name,description?}` → `Notebook`
- PATCH /api/notebooks/:id `{name?,description?,archived?}` → `Notebook`
- DELETE /api/notebooks/:id → `{ok:true}`; unlink sources, delete notebook-owned notes and sessions only; shared sources survive.
- GET /api/notebooks/:id/workspace → `{notebook:Notebook,sources:Source[],notes:Note[],sessions:Session[],jobs:Job[]}`
- POST /api/sources `{notebook_id,title,kind?,content?,pages?:{page:number,text:string}[],url?}` → `Source`; URL fetch if kind web and content absent. Duplicate content links existing source into notebook. Ingest chunking is Unicode-safe; no synthetic page numbers for text.
- GET /api/sources/:id → `{source:Source,content:string,chunks:Chunk[]}`
- DELETE /api/notebooks/:notebook_id/sources/:source_id → `{ok:true}`; removes this association only.
- POST /api/notebooks/:notebook_id/sources/:source_id → `Source`; links existing source.
- POST /api/search `{notebook_id,query,source_ids?:string[],mode?:'text'|'hybrid',limit?:number}` → `{results:Chunk[],mode:string}`; omitted source_ids = all notebook sources; empty list = none; never cross notebook scope. Hybrid may explicitly fall back to text when no embedding provider/index.
- POST /api/sources/:id/embed `{notebook_id,provider_id?}` → `Job`; background indexing persists model fingerprint and dimensions. GET /api/jobs/:id → Job. Cancel POST /api/jobs/:id/cancel.
- POST /api/notes `{notebook_id,title,content,kind?}` → `Note`
- PATCH /api/notes/:id `{title?,content?}` → `Note`
- DELETE /api/notes/:id → `{ok:true}`
- POST /api/sessions `{notebook_id,title?}` → `Session`
- GET /api/sessions/:id → `{session:Session,messages:Message[]}`
- DELETE /api/sessions/:id → `{ok:true}`
- POST /api/chat `{session_id,message,source_ids?:string[],provider_id?,mode?:'retrieval'|'context'}` → `{message:Message,usage?:object}`. Retrieval mode uses relevant chunks; context mode includes selected sources under explicit character budget. No evidence returns an actionable refusal without hallucinating. Save user+assistant atomically only after success. Only citations actually referenced as [n] by model are included; unrecognized references must be flagged/rejected, not silently treated as validated.
- GET /api/providers → `Provider[]`; never expose API keys.
- POST /api/providers `{id?,name,kind,base_url,chat_model,embedding_model?,is_default?,api_key?}` → `Provider`; supplied key held in Rust memory only. Electron intercepts key, stores encrypted via safeStorage if available, strips from renderer replies, rehydrates on launch. Without safeStorage key remains memory-only.
- DELETE /api/providers/:id → `{ok:true}`
- GET /api/transformations → `Transformation[]` (summary, study guide, compare + custom).
- POST /api/transformations `{name,prompt}` → `Transformation`
- POST /api/transformations/:id/run `{notebook_id,source_ids?:string[],provider_id?}` → `Note` (persist only on success; budgeted selected context).
- GET /api/notebooks/:id/export → JSON `{format:'open-notebook-rs',version:1,notebook,sources:[{source,content,chunks}],notes,sessions:[{session,messages}]}`; exclude credentials and vectors; restore creates new notebook/note/session/message IDs and rewrites citations; identical sources may be reused, and linked:false historical evidence does not broaden retrieval scope. The exporter uses a 240 MiB cap; /api/import accepts up to 256 MiB.
- POST /api/import `{bundle:object}` → `Notebook`; only accept documented native bundle, not claim upstream backup compatibility.

## Desktop bridge

`window.notebook.request<T>(method,path,body?)` request with allowlisted verbs/paths.
`window.notebook.importFiles(notebookId)` native file picker + extract PDF/TXT/MD, returns `{imported:Source[], errors:{name:string,error:string}[], warnings?:{name:string,error:string}[]}`.
`window.notebook.exportNotebook(notebookId)` save JSON dialog, returns boolean.
`window.notebook.importNotebook()` open JSON dialog, returns Notebook|null.
`window.notebook.runtime()` → `{state:'ready'|'error'|'starting',version:string,error?:string,key_storage:'encrypted'|'memory'}`.
Chat is non-streaming in 0.1.0; there is no fake streaming/cancel API.

## Limits and first-release boundaries

The desktop first release includes native text/PDF ingestion, sources/notebooks/notes, scope-aware retrieval, real configured-provider calls, persistence, transformation templates, export/import, encrypted desktop key storage. OCR, audio/video transcription, podcast synthesis, full upstream API/backup compatibility and 20+ provider parity are not claimed. There is no fake model response or mock data in production. No benchmark speedup is claimed without measurement.
