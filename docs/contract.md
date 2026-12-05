# Desktop native contract — current development branch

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
type NoteHit = { kind:'note'; id:string; note_id:string; note_title:string; content:string; content_hash:string; start_char:number; end_char:number; score:number };
type Note = { id:string; notebook_id:string; title:string; content:string; kind:'manual'|'answer'|'transformation'; created_at:string; updated_at:string };
type Session = { id:string; notebook_id:string; title:string; created_at:string; updated_at:string };
type SourceCitation = { label:number; chunk_id:string; source_id:string; source_title:string; page:number|null; content:string; content_hash:string };
type NoteCitation = { label:number; kind:'note'; note_id:string|null; note_title:string; note_revision:string; page:null; content:string; content_hash:string };
type Citation = SourceCitation | NoteCitation;
type Message = { id:string; session_id:string; role:'user'|'assistant'; content:string; citations:Citation[]; created_at:string };
type Provider = { id:string; name:string; kind:'openai'|'anthropic'|'ollama'; base_url:string; chat_model:string; embedding_model:string; has_key:boolean; is_default:boolean };
type Job = { id:string; kind:string; status:'queued'|'running'|'completed'|'failed'|'cancelled'; error:string|null; source_id:string|null; notebook_id:string|null; created_at:string; updated_at:string };
type SourceInsight = { id:string; source_id:string; title:string; content:string; created_at:string };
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
- POST /api/search `{notebook_id,query,source_ids?:string[],include_notes?:boolean,note_ids?:string[],include_insights?:boolean,mode?:'text'|'hybrid',limit?:number}` → `{results:(Chunk|NoteHit|InsightHit)[],mode:string}`. Omitted source IDs = all currently linked notebook sources; `[]` = no sources or source insights. Notes are off unless `include_notes:true`; with it, omitted `note_ids` = all notes in this notebook, `[]` = no notes. IDs from other notebooks are rejected. Notes use text ranking even in hybrid mode; existing source DTOs and vector search are unchanged.
  - Insights are off by default. With `include_insights:true` and `mode:'text'` (the API default), title or body text can match. `InsightHit` is `{kind:'insight',id,insight_id,insight_title,source_id,source_title,content,score}`, where `id` equals `insight_id` and `content` is one matching excerpt, not the full insight. Retrieve the original using both IDs and the notebook scope. Mixed result limits count each hit, and a deleted insight stops appearing in subsequent searches. Non-boolean flags and `include_insights:true` with `mode:'hybrid'` return HTTP 400. No insight content is added to embedding requests or chat context. [Rust HTTP and SQLite cases](../tests/source-insights.test.mjs) cover the local contract; the upstream search wire format differs.
- POST /api/sources/:id/embed `{notebook_id,provider_id?}` → `Job`; background indexing persists model fingerprint and dimensions. GET /api/jobs/:id → Job. Cancel POST /api/jobs/:id/cancel.
- POST /api/notes `{notebook_id,title,content,kind?}` → `Note`
- PATCH /api/notes/:id `{title?,content?}` → `Note`
- DELETE /api/notes/:id → `{ok:true}`
- POST /api/sessions `{notebook_id,title?}` → `Session`
- GET /api/sessions/:id → `{session:Session,messages:Message[]}`
- DELETE /api/sessions/:id → `{ok:true}`
- POST /api/chat `{session_id,message,source_ids?:string[],note_ids?:string[],provider_id?,mode?:'retrieval'|'context'}` → `{message:Message,usage?:object}`. Omitted/empty `note_ids` = no notes. Retrieval mode ranks eligible source chunks and note excerpts, context mode uses selected text under the existing character budget. Historical turns only participate when every source and note version made available to that turn is still allowed; old/imported turns without provenance are displayed but not automatically sent. Source membership and selected note versions are rechecked after ranking, before dispatching evidence to the chat model and again before the atomic save. Changes during ranking prevent the chat call; changes after dispatch prevent a save. Only valid referenced `[n]` entries are included. A note citation stores a snapshot with no PDF page; deleted notes may have `note_id:null` after import.
- GET /api/providers → `Provider[]`; never expose API keys.
- POST /api/providers `{id?,name,kind,base_url,chat_model,embedding_model?,is_default?,api_key?}` → `Provider`; supplied key held in Rust memory only. Electron intercepts key, stores encrypted via safeStorage if available, strips from renderer replies, rehydrates on launch. Without safeStorage key remains memory-only.
- DELETE /api/providers/:id → `{ok:true}`
- GET /api/transformations → `Transformation[]` (summary, study guide, compare + custom).
- POST /api/transformations `{name,prompt}` → `Transformation`
- POST /api/transformations/:id/run `{notebook_id,source_ids?:string[],provider_id?}` → `Note` (persist only on success; budgeted selected context).
- For the scope `/api/notebooks/:notebook_id/sources/:source_id/insights`, `GET` returns `SourceInsight[]`; `POST {transformation_id,provider_id?}` returns a `Job` with HTTP 202. The linked source must be ready to generate, with title plus full extracted text up to 50,000 Unicode characters. `GET` and `DELETE` on `/:insight_id` read or delete that source's insight. `POST /:insight_id/save-as-note` copies it to the requesting notebook without changing the shared insight. Every operation verifies the source link. Removing that link cancels its queued or running insight task, even if the source is linked again later. Cancelling discards late results; it does not retract a model request already sent. Accepted background work outlives the original request.
- GET /api/notebooks/:id/export → JSON `{format:'open-notebook-rs',version:2|3,notebook,sources:[{source,content,chunks,insights?}],notes,sessions:[{session,messages}]}`; v3 carries insights from currently linked sources. Excludes credentials, vectors and private prompt-scope metadata. Restoring the same insight ID on the same exact source deduplicates identical content and rejects conflicts. Missing cited notes retain their excerpt without a live link, and `linked:false` historical evidence does not broaden scope. Export cap 240 MiB, import cap 256 MiB.
- POST /api/import `{bundle:object}` → `Notebook`; accepts native v1, v2 and v3 bundles, not the upstream backup format. Restored history remains readable, but is not reused automatically in prompts.

## Desktop bridge

`window.notebook.request<T>(method,path,body?)` request with allowlisted verbs/paths.
`window.notebook.importFiles(notebookId)` native file picker + extract PDF/TXT/MD, returns `{imported:Source[], errors:{name:string,error:string}[], warnings?:{name:string,error:string}[]}`.
`window.notebook.exportNotebook(notebookId)` save JSON dialog, returns boolean.
`window.notebook.importNotebook()` open JSON dialog, returns Notebook|null.
`window.notebook.runtime()` → `{state:'ready'|'error'|'starting',version:string,error?:string,key_storage:'encrypted'|'memory'}`.
Chat is non-streaming in 0.1.0; there is no fake streaming/cancel API.

## Limits and first-release boundaries

The desktop first release includes native text/PDF ingestion, sources/notebooks/notes, scope-aware retrieval, real configured-provider calls, persistence, transformation templates, export/import, encrypted desktop key storage. OCR, audio/video transcription, podcast synthesis, full upstream API/backup compatibility and 20+ provider parity are not claimed. There is no fake model response or mock data in production. No benchmark speedup is claimed without measurement.
