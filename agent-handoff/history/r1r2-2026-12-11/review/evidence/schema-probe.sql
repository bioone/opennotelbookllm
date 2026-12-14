
CREATE TABLE IF NOT EXISTS schema_meta(version INTEGER NOT NULL);
INSERT INTO schema_meta(version) SELECT 1 WHERE NOT EXISTS(SELECT 1 FROM schema_meta);
CREATE TABLE IF NOT EXISTS notebooks(id TEXT PRIMARY KEY,name TEXT NOT NULL,description TEXT NOT NULL,archived INTEGER NOT NULL DEFAULT 0,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sources(id TEXT PRIMARY KEY,title TEXT NOT NULL,kind TEXT NOT NULL,url TEXT,content TEXT NOT NULL,pages TEXT NOT NULL,content_hash TEXT NOT NULL UNIQUE,status TEXT NOT NULL DEFAULT 'ready',created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS notebook_sources(notebook_id TEXT NOT NULL REFERENCES notebooks(id) ON DELETE CASCADE,source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,PRIMARY KEY(notebook_id,source_id));
CREATE TABLE IF NOT EXISTS chunks(id TEXT PRIMARY KEY,source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,content TEXT NOT NULL,page INTEGER,ordinal INTEGER NOT NULL,start_char INTEGER NOT NULL,end_char INTEGER NOT NULL,content_hash TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_chunks_source ON chunks(source_id,ordinal);
CREATE TABLE IF NOT EXISTS notes(id TEXT PRIMARY KEY,notebook_id TEXT NOT NULL REFERENCES notebooks(id) ON DELETE CASCADE,title TEXT NOT NULL,content TEXT NOT NULL,kind TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY,notebook_id TEXT NOT NULL REFERENCES notebooks(id) ON DELETE CASCADE,title TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS messages(seq INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT NOT NULL UNIQUE,session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,role TEXT NOT NULL,content TEXT NOT NULL,citations TEXT NOT NULL DEFAULT '[]',created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id,seq);
CREATE TABLE IF NOT EXISTS providers(id TEXT PRIMARY KEY,name TEXT NOT NULL,kind TEXT NOT NULL,base_url TEXT NOT NULL,chat_model TEXT NOT NULL,embedding_model TEXT NOT NULL DEFAULT '',is_default INTEGER NOT NULL DEFAULT 0);
CREATE UNIQUE INDEX IF NOT EXISTS one_default_provider ON providers(is_default) WHERE is_default=1;
CREATE TABLE IF NOT EXISTS transformations(id TEXT PRIMARY KEY,name TEXT NOT NULL UNIQUE,prompt TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY,kind TEXT NOT NULL,status TEXT NOT NULL,error TEXT,source_id TEXT REFERENCES sources(id) ON DELETE SET NULL,notebook_id TEXT REFERENCES notebooks(id) ON DELETE SET NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS embeddings(chunk_id TEXT NOT NULL REFERENCES chunks(id) ON DELETE CASCADE,fingerprint TEXT NOT NULL,dimensions INTEGER NOT NULL,vector TEXT NOT NULL,PRIMARY KEY(chunk_id,fingerprint));
CREATE INDEX IF NOT EXISTS idx_embeddings_fingerprint ON embeddings(fingerprint);
CREATE TABLE IF NOT EXISTS app_settings(key TEXT PRIMARY KEY,value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS speaker_profiles(id TEXT PRIMARY KEY,name TEXT NOT NULL UNIQUE,role TEXT NOT NULL,voice TEXT NOT NULL,style TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS podcast_episodes(id TEXT PRIMARY KEY,notebook_id TEXT NOT NULL REFERENCES notebooks(id) ON DELETE CASCADE,title TEXT NOT NULL,briefing TEXT NOT NULL,speaker_ids TEXT NOT NULL,outline TEXT NOT NULL DEFAULT '',status TEXT NOT NULL DEFAULT 'draft',audio_name TEXT NOT NULL DEFAULT '',created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_podcast_episodes_notebook ON podcast_episodes(notebook_id,created_at);


ALTER TABLE messages ADD COLUMN evidence_scope TEXT;
            CREATE INDEX IF NOT EXISTS idx_notes_notebook ON notes(notebook_id);

CREATE TABLE source_insights(id TEXT PRIMARY KEY,source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,title TEXT NOT NULL,content TEXT NOT NULL,created_at TEXT NOT NULL);
            CREATE INDEX idx_insights_source ON source_insights(source_id,created_at);
            UPDATE schema_meta SET version=3;

ALTER TABLE notebook_sources ADD COLUMN chat_revision TEXT NOT NULL DEFAULT '';
            UPDATE notebook_sources SET chat_revision=lower(hex(randomblob(16)));
            CREATE TRIGGER set_chat_link_revision AFTER INSERT ON notebook_sources
            WHEN NEW.chat_revision='' BEGIN
                UPDATE notebook_sources SET chat_revision=lower(hex(randomblob(16)))
                WHERE notebook_id=NEW.notebook_id AND source_id=NEW.source_id;
            END;
            UPDATE schema_meta SET version=4;

ALTER TABLE providers ADD COLUMN source_chat_context_tokens INTEGER;
        CREATE TABLE source_chat_sessions(
            id TEXT PRIMARY KEY, source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
            title TEXT NOT NULL, provider_id TEXT REFERENCES providers(id) ON DELETE SET NULL,
            created_at TEXT NOT NULL, updated_at TEXT NOT NULL, instance TEXT NOT NULL
        );
        CREATE INDEX idx_source_chat_source ON source_chat_sessions(source_id, created_at, id);
        CREATE TABLE source_chat_turns(
            seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
            session_id TEXT NOT NULL REFERENCES source_chat_sessions(id) ON DELETE CASCADE,
            question TEXT NOT NULL, answer TEXT NOT NULL, citations TEXT NOT NULL,
            context_truncated INTEGER NOT NULL, created_at TEXT NOT NULL, evidence_scope TEXT
        );
        CREATE INDEX idx_source_chat_turn_session ON source_chat_turns(session_id, seq);
        UPDATE schema_meta SET version=5;

ALTER TABLE transformations ADD COLUMN title TEXT NOT NULL DEFAULT '';
        ALTER TABLE transformations ADD COLUMN description TEXT NOT NULL DEFAULT '';
        ALTER TABLE transformations ADD COLUMN apply_default INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE transformations ADD COLUMN provider_id TEXT;
        UPDATE transformations SET title=name;

UPDATE schema_meta SET version=6;

ALTER TABLE sources ADD COLUMN updated_at TEXT NOT NULL DEFAULT '';
        ALTER TABLE sources ADD COLUMN topics TEXT NOT NULL DEFAULT '[]';
        ALTER TABLE sources ADD COLUMN evidence_revision TEXT NOT NULL DEFAULT '';
        UPDATE sources SET updated_at=created_at;
        CREATE INDEX idx_sources_updated ON sources(updated_at DESC,id);
        CREATE INDEX idx_notebook_sources_reverse ON notebook_sources(source_id,notebook_id);
        CREATE TABLE pending_source_file_cleanup(source_id TEXT PRIMARY KEY);
        UPDATE schema_meta SET version=7;

ALTER TABLE jobs ADD COLUMN phase TEXT NOT NULL DEFAULT 'legacy';
         ALTER TABLE jobs ADD COLUMN progress_done INTEGER NOT NULL DEFAULT 0;
         ALTER TABLE jobs ADD COLUMN progress_total INTEGER NOT NULL DEFAULT 0;
         ALTER TABLE jobs ADD COLUMN recipe TEXT;
         ALTER TABLE jobs ADD COLUMN scope TEXT;
         ALTER TABLE jobs ADD COLUMN result TEXT;
         ALTER TABLE jobs ADD COLUMN retry_of TEXT REFERENCES jobs(id);
         CREATE UNIQUE INDEX idx_jobs_retry ON jobs(retry_of) WHERE retry_of IS NOT NULL;
         CREATE INDEX idx_jobs_source ON jobs(source_id,kind);
         UPDATE schema_meta SET version=8;

CREATE TABLE source_imports (
            job_id TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,
            batch_id TEXT NOT NULL, position INTEGER NOT NULL, label TEXT NOT NULL,
            input TEXT, asset_name TEXT
         );
         CREATE INDEX idx_source_import_batch ON source_imports(batch_id,position);
         CREATE INDEX idx_source_import_asset ON source_imports(asset_name) WHERE asset_name IS NOT NULL;
         CREATE TABLE source_import_settings (
            id INTEGER PRIMARY KEY CHECK(id=1),
            embedding TEXT NOT NULL CHECK(embedding IN ('ask','always','never'))
         );
         INSERT INTO source_import_settings(id,embedding) VALUES(1,'ask');
         UPDATE schema_meta SET version=9;

ALTER TABLE notes ADD COLUMN index_revision TEXT NOT NULL DEFAULT '';
         ALTER TABLE source_insights ADD COLUMN index_revision TEXT NOT NULL DEFAULT '';
         CREATE TABLE record_embeddings(
            kind TEXT NOT NULL CHECK(kind IN ('note','insight')), record_id TEXT NOT NULL,
            note_id TEXT GENERATED ALWAYS AS (CASE WHEN kind='note' THEN record_id END)
                REFERENCES notes(id) ON DELETE CASCADE,
            insight_id TEXT GENERATED ALWAYS AS (CASE WHEN kind='insight' THEN record_id END)
                REFERENCES source_insights(id) ON DELETE CASCADE,
            revision TEXT NOT NULL, fingerprint TEXT NOT NULL, ordinal INTEGER NOT NULL,
            content TEXT NOT NULL, dimensions INTEGER NOT NULL, vector TEXT NOT NULL,
            PRIMARY KEY(kind,record_id,fingerprint,ordinal)
         );
         CREATE INDEX idx_record_embeddings_note ON record_embeddings(note_id) WHERE note_id IS NOT NULL;
         CREATE INDEX idx_record_embeddings_insight ON record_embeddings(insight_id) WHERE insight_id IS NOT NULL;
         CREATE INDEX idx_record_embeddings_model ON record_embeddings(fingerprint,kind);
         CREATE TABLE index_work(
            job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
            kind TEXT NOT NULL CHECK(kind IN ('source','note','insight')), record_id TEXT NOT NULL,
            revision TEXT NOT NULL, outcome TEXT NOT NULL DEFAULT 'pending'
                CHECK(outcome IN ('pending','failed')),
            PRIMARY KEY(job_id,kind,record_id)
         );
         CREATE INDEX idx_index_work_pending ON index_work(job_id,outcome,kind,record_id);

CREATE TRIGGER new_note_index_revision AFTER INSERT ON notes BEGIN
                UPDATE notes SET index_revision=lower(hex(randomblob(16))) WHERE id=NEW.id;
             END;
             CREATE TRIGGER invalidate_note_index AFTER UPDATE OF title,content ON notes
                WHEN OLD.title != NEW.title OR OLD.content != NEW.content BEGIN
                UPDATE notes SET index_revision=lower(hex(randomblob(16))) WHERE id=NEW.id;
                DELETE FROM record_embeddings WHERE kind='note' AND record_id=NEW.id;
             END;

CREATE TRIGGER new_insight_index_revision AFTER INSERT ON source_insights BEGIN
                UPDATE source_insights SET index_revision=lower(hex(randomblob(16))) WHERE id=NEW.id;
             END;
             CREATE TRIGGER invalidate_insight_index AFTER UPDATE OF title,content ON source_insights
                WHEN OLD.title != NEW.title OR OLD.content != NEW.content BEGIN
                UPDATE source_insights SET index_revision=lower(hex(randomblob(16))) WHERE id=NEW.id;
                DELETE FROM record_embeddings WHERE kind='insight' AND record_id=NEW.id;
             END;

UPDATE schema_meta SET version=10;

CREATE INDEX IF NOT EXISTS idx_podcast_speech_episode ON jobs(scope) WHERE kind='podcast_speech';
