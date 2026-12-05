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

All timestamps UTC RFC3339. IDs are opaque strings; user-owned entities usually use UUIDs, the six new built-in transformations use fixed IDs. Errors: non-2xx `{ "error": "actionable message", "code": "not_found|validation|provider|internal|conflict" }`. Successful deletes generally return `{ "ok": true }`.

```ts
type Notebook = { id:string; name:string; description:string; archived:boolean; created_at:string; updated_at:string; source_count:number; note_count:number };
type Source = { id:string; title:string; kind:'text'|'pdf'|'markdown'|'web'; url:string|null; status:'ready'|'failed'; chunk_count:number; insight_count:number; content_hash:string; created_at:string; updated_at:string; notebook_ids:string[]; topics:string[] };
type Chunk = { id:string; source_id:string; source_title:string; content:string; page:number|null; ordinal:number; start_char:number; end_char:number; content_hash:string; score?:number };
type NoteHit = { kind:'note'; id:string; note_id:string; note_title:string; content:string; content_hash:string; start_char:number; end_char:number; score:number };
type Note = { id:string; notebook_id:string; title:string; content:string; kind:'manual'|'answer'|'transformation'; created_at:string; updated_at:string };
type Session = { id:string; notebook_id:string; title:string; created_at:string; updated_at:string };
type SourceChatSession = { id:string; source_id:string; title:string; provider_id:string|null; created_at:string; updated_at:string; turn_count:number };
type SourceCitation = { label:number; chunk_id:string|null; source_id:string|null; source_title:string; page:number|null; content:string; content_hash:string };
type SourceExcerptCitation = { label:number; kind:'source_excerpt'; source_id:string; source_title:string; page:null; content:string; content_hash:string };
type NoteCitation = { label:number; kind:'note'; note_id:string|null; note_title:string; note_revision:string; page:null; content:string; content_hash:string };
type InsightCitation = { label:number; kind:'insight'; source_id:string|null; source_title:string; insight_id:string|null; insight_title:string; page:null; content:string; content_hash:string };
type Citation = SourceCitation | NoteCitation | InsightCitation;
type Message = { id:string; session_id:string; role:'user'|'assistant'; content:string; citations:Citation[]; created_at:string };
type SourceChatTurn = { id:string; question:string; answer:string; citations:(SourceExcerptCitation|InsightCitation)[]; context_truncated:boolean; created_at:string };
type Provider = { id:string; name:string; kind:'openai'|'anthropic'|'ollama'; base_url:string; chat_model:string; embedding_model:string; has_key:boolean; is_default:boolean; source_chat_context_tokens:number|null };
type Job = { id:string; kind:string; status:'queued'|'running'|'completed'|'failed'|'cancelled'; error:string|null; source_id:string|null; notebook_id:string|null; created_at:string; updated_at:string };
type SourceInsight = { id:string; source_id:string; title:string; content:string; created_at:string };
type Transformation = { id:string; name:string; title:string; description:string; prompt:string; apply_default:boolean; provider_id:string|null };
```

## Endpoints (bearer authenticated)

- GET /api/health → `{status:'ok',version:'0.1.0',storage:'sqlite',runtime:'rust'}`
- GET /api/notebooks → `Notebook[]`
- POST /api/notebooks `{name,description?}` → `Notebook`
- PATCH /api/notebooks/:id `{name?,description?,archived?}` → `Notebook`
- DELETE /api/notebooks/:id → `{ok:true}`; unlink sources, delete notebook-owned notes and sessions only; shared sources survive.
- GET /api/notebooks/:id/workspace → `{notebook:Notebook,sources:Source[],notes:Note[],sessions:Session[],jobs:Job[]}`
- GET /api/sources `?q=&kind=&notebook_id=&limit=&offset=` → `{items:Source[],next_offset:number|null}`. All filters are optional; `q` (up to 200 characters) matches literal title, URL, topic or body substrings (ASCII case-insensitive, other Unicode matched literally). `notebook_id=unlinked` lists sources with no links. Ordered by `updated_at DESC, id ASC`; default `limit=50`, range 1–100. No full body or chunk payload in the list.
- POST /api/sources `{notebook_id?,title,kind?,content?,pages?:{page:number,text:string}[],url?}` → `Source`; omit the notebook to save in the library only. URL fetch if kind web and content absent. Duplicate content reuses the source and adds the requested association if present. Ingest chunking is Unicode-safe; no synthetic page numbers for text.
- GET /api/sources/:id → `{source:Source,content:string,chunks:Chunk[]}`
- PATCH /api/sources/:id `{title?,topics?:string[]}` → `Source`; edit at least one field. Title is non-blank (max 500 chars); topics are trimmed/deduplicated, max 30 entries of 80 chars. Applies in every linked notebook; changing a title invalidates applicable model history, not stored snapshots.
- POST /api/sources/:id/notebooks `{notebook_ids:string[]}` → `Source`; 1–100 targets, atomically validated and linked once each.
- DELETE /api/sources/:id → `{ok:true,cleanup_pending:boolean}`; permanently deletes the source, links, chunks, embeddings, insights and source-owned chats; cancels active jobs. Notebook-owned notes, turns and citation snapshots survive. Rust reclaims only app-owned originals by source ID in `assets/`, and retries blocked cleanup at startup. Not secure erasure or deletion of original input files.
- POST /api/sources/:id/reprocess `{}` → `{source:Source,changed:boolean}`; fetches only the previously saved public HTTP(S) link. If content differs, replace extracted text and chunks in one transaction, clear stale embeddings/insights, and cancel active jobs for that source. Unchanged content is a no-op; validation, network failure, duplicate-content conflict or stale revision leave the prior data intact. Does not call any model, re-embed automatically or promise persistent retries.
- DELETE /api/notebooks/:notebook_id/sources/:source_id → `{ok:true}`; removes this association only.
- POST /api/notebooks/:notebook_id/sources/:source_id → `Source`; links existing source.
- POST /api/search `{notebook_id,query,source_ids?:string[],include_notes?:boolean,note_ids?:string[],include_insights?:boolean,mode?:'text'|'hybrid',limit?:number}` → `{results:(Chunk|NoteHit|InsightHit)[],mode:string}`. Omitted source IDs = all currently linked notebook sources; `[]` = no sources or source insights. Notes are off unless `include_notes:true`; with it, omitted `note_ids` = all notes in this notebook, `[]` = no notes. IDs from other notebooks are rejected. Notes use text ranking even in hybrid mode; existing source DTOs and vector search are unchanged.
  - Insights are off by default. With `include_insights:true` and `mode:'text'` (the API default), title or body text can match. `InsightHit` is `{kind:'insight',id,insight_id,insight_title,source_id,source_title,content,score}`, where `id` equals `insight_id` and `content` is one matching excerpt, not the full insight. Retrieve the original using both IDs and the notebook scope. Mixed result limits count each hit, and a deleted insight stops appearing in subsequent searches. Non-boolean flags and `include_insights:true` with `mode:'hybrid'` return HTTP 400. Searching does not add insights to embedding requests or change chat selections. [Rust HTTP and SQLite cases](../tests/source-insights.test.mjs) cover the local contract; the upstream search wire format differs.
- POST /api/sources/:id/embed `{notebook_id,provider_id?}` → `Job`; background indexing persists model fingerprint and dimensions. GET /api/jobs/:id → Job. Cancel POST /api/jobs/:id/cancel.
- POST /api/notes `{notebook_id,title,content,kind?}` → `Note`
- PATCH /api/notes/:id `{title?,content?}` → `Note`
- DELETE /api/notes/:id → `{ok:true}`
- POST /api/sessions `{notebook_id,title?}` → `Session`
- GET /api/sessions/:id → `{session:Session,messages:Message[]}`
- DELETE /api/sessions/:id → `{ok:true}`
- POST /api/chat `{session_id,message,source_context?:Record<string,'excluded'|'insights'|'full'>,source_ids?:string[],note_ids?:string[],provider_id?,mode?:'retrieval'|'context'}` → `{message:Message,usage:object,retrieval_mode:string}`. The notebook comes from the session. Omitted/empty `note_ids` = no notes.
  - `source_context` opts into per-source levels and defaults to `mode:'context'`. Missing IDs and `excluded` contribute nothing; `{}` is an empty source selection. `insights` sends the source title and its insights (with separate insight references), not its raw text or chunks. `full` adds the ordered source chunks as well. An included ID outside this notebook, `insights` on a source with no remaining insights, or a simultaneous non-null `source_ids` list is a validation error. With no `source_context`, `source_ids` keeps the legacy source-only semantics (omitted = all linked sources, `[]` = none; default mode `retrieval`).
  - `context` sends the eligible evidence in full within the existing 50,000-character context budget (including an estimate of formatting overhead); it rejects oversize context rather than silently truncating. `retrieval` ranks only eligible evidence; insights and notes use text ranking, not embeddings. The hybrid query embedding receives the user's question, not selected insight text or past turns.
  - A saved turn is reused only when its entire source scope (including link generation, level and available content) and note revisions remain allowed. This is conservative: changing a source's level or insight set can omit the entire earlier turn, whether or not it cited that source. Older unversioned and imported turns remain readable but are not sent. Rechecks after ranking and immediately before persistence prevent dispatch of stale ranked evidence and saving a response against changed evidence respectively; an already-sent request cannot be recalled. Only valid referenced `[n]` entries are stored. Notes and insights carry immutable snapshots with no PDF page; missing live targets may have null IDs after import.
- GET /api/providers → `Provider[]`; never expose API keys.
- POST /api/providers `{id?,name,kind,base_url,chat_model,embedding_model?,is_default?,source_chat_context_tokens?,api_key?}` → `Provider`; supplied key held in Rust memory only. Electron intercepts key, stores encrypted via safeStorage if available, strips from renderer replies, rehydrates on launch. Without safeStorage key remains memory-only. `source_chat_context_tokens` is an optional integer in `[2048,1048576]`; omit to keep an existing value or use `null` to reset. It affects only source chat.
- DELETE /api/providers/:id → `{ok:true}`
- GET /api/transformations → `Transformation[]` (workspace-global); GET `/api/transformations/:id` → `Transformation`.
- POST /api/transformations `{name,prompt,title?,description?,apply_default?,provider_id?}` → `Transformation`; PATCH `/api/transformations/:id` accepts only the values to change. Blank/null title on write uses `name`; null description clears it; null provider clears the override. Name is unique. DELETE `/api/transformations/:id` → `{ok:true}`; no cascade to past insights or notes.
- POST /api/transformations/:id/preview `{input_text,provider_id?}` → `{output,transformation_id,provider_id}`. Only the literal saved prompt and pasted input (up to 50,000 Unicode characters) are sent, without notebook context. No writes, no background job. Blank or invalid input, missing models and incomplete model output are errors.
- POST /api/transformations/:id/run `{notebook_id,source_ids?:string[],provider_id?}` → `Note` (persist only on success; budgeted selected context).
- For all three execution paths, a request-level `provider_id` wins over the saved template connection, then the default connection. A deleted override fails until cleared or explicitly overridden, never falling back silently. Only IDs, not keys, are stored in templates.
- For the scope `/api/notebooks/:notebook_id/sources/:source_id/insights`, `GET` returns `SourceInsight[]`; `POST {transformation_id,provider_id?}` or `POST {transformation_ids,provider_id?}` (1–32 distinct IDs) returns a `Job` with HTTP 202. One active job per source; a multi-template job makes one call per template in order and saves its insights together on success. The linked source must be ready, with title plus extracted text up to 50,000 Unicode characters. `GET` and `DELETE` on `/:insight_id` read or delete that source's insight. `POST /:insight_id/save-as-note` copies it to the requesting notebook without changing the shared insight. Every operation verifies the source link. Removing a link cancels its queued or running insight task, even if the source is linked again later. Cancelling discards late results and stops further calls; it cannot retract a call already sent. Accepted background work outlives the original request.
- Source chat scope: `/api/notebooks/:notebook_id/sources/:source_id/chat/sessions`.
  - `GET` → `SourceChatSession[]` newest first. `POST {title?,provider_id?}` → `SourceChatSession`; omitted title defaults to `新资料对话`. A notebook must currently link the source. Conversations are owned by the source and shared across its linked notebooks, never included in notebook-chat history.
  - `GET /:session_id` → `{session:SourceChatSession,turns:SourceChatTurn[]}` in transcript order. `PATCH /:session_id {title?,provider_id?}` renames or changes the model choice; `provider_id:null` clears the override. `DELETE /:session_id` deletes the source conversation and its turns and returns `{ok:true}`. Wrong or unlinked owners get HTTP 404.
  - `POST /:session_id/messages {message,provider_id?}` → `{turn:SourceChatTurn,usage:object|null}`. The request override wins over the session choice, then the default provider. Other fields (including notebook context selection) are rejected. UTF-8 byte estimates budget for system text, question, up to six eligible prior pairs, source/insights and reserved output. Defaults: 8,192-token configured window assumption, 4,096 for Ollama; prompt cap 50,000 estimated tokens. The original gets priority; for an oversized original, whole insights may use up to one quarter of the evidence budget. `context_truncated` and the prompt notice identify omitted text or insights. This is not a provider tokenizer guarantee or a fallback model switch.
  - Raw citations snapshot the exact original prefix sent (label `1`, no PDF page); insight citations snapshot only included insights. Out-of-range labels fail; an honest answer without evidence may have no citations. Only completed pairs are persisted, after rechecking link/session identity and evidence. Previously saved turns are replayed only from the same source session and only when the exact evidence scope matches. Model errors and overlapping requests do not create incomplete turns. This is final JSON, not upstream source-chat SSE.
- GET /api/notebooks/:id/export → JSON `{format:'open-notebook-rs',version:2|3|4|5|6,notebook,sources:[{source,content,pages,chunks,linked,insights?,chat_sessions?}],notes,sessions:[{session,messages}]}`. V3 carries linked source insights; v4 adds notebook insight snapshots; v5 adds source-owned sessions from linked sources. V6 adds source topics and historical raw citations whose chunks were removed or refreshed, including old excerpts in source-owned chats. A detached notebook citation uses null IDs and a validated snapshot. Historical-only sources do not include insights or chats. No credentials, vectors, conversation model overrides or trusted prompt provenance. Export cap 240 MiB, import cap 256 MiB.
- POST /api/import `{bundle:object}` → `Notebook`; accepts native v1–v6, not upstream backups. Restores source topics only for newly inserted linked sources; existing shared metadata wins. Restored history is displayed, not reused in prompts.

## Desktop bridge

`window.notebook.request<T>(method,path,body?)` request with allowlisted verbs/paths.
`window.notebook.importFiles(notebookId?)` native picker + extract PDF/TXT/MD, returns `{imported:Source[], errors:{name:string,error:string}[], warnings?:{name:string,error:string}[]}`. Omit the notebook for a library-only import. The import UI separately submits checked templates only when there is a notebook context. `apply_default` is a chooser preference, not an implicit model call by ingestion or backup import.
`window.notebook.exportNotebook(notebookId)` save JSON dialog, returns boolean.
`window.notebook.importNotebook()` open JSON dialog, returns Notebook|null.
`window.notebook.runtime()` → `{state:'ready'|'error'|'starting',version:string,error?:string,key_storage:'encrypted'|'memory'}`.
Chat is non-streaming in 0.1.0; there is no fake streaming/cancel API.

## Limits and first-release boundaries

The desktop first release includes native text/PDF ingestion, sources/notebooks/notes, scope-aware retrieval, real configured-provider calls, persistence, transformation templates, export/import, encrypted desktop key storage. OCR, audio/video transcription, podcast synthesis, full upstream API/backup compatibility and 20+ provider parity are not claimed. There is no fake model response or mock data in production. No benchmark speedup is claimed without measurement.
