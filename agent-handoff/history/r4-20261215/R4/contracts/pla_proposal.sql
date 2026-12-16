-- R4 proposal, for a disposable v53 schema only. Not a production migration.
-- No schema_meta change. Enable foreign_keys on EVERY connection before BEGIN.
PRAGMA foreign_keys=ON;
BEGIN IMMEDIATE;
CREATE TABLE pla_scope(
 scope_id TEXT PRIMARY KEY, notebook_id TEXT UNIQUE REFERENCES notebooks(id) ON DELETE CASCADE,
 epoch INTEGER NOT NULL DEFAULT 0 CHECK(epoch>=0), read_ok INTEGER NOT NULL DEFAULT 0 CHECK(read_ok IN(0,1)),
 write_ok INTEGER NOT NULL DEFAULT 0 CHECK(write_ok IN(0,1)), remote_ok INTEGER NOT NULL DEFAULT 0 CHECK(remote_ok IN(0,1)),
 CHECK((scope_id='local' AND notebook_id IS NULL) OR
       (notebook_id IS NOT NULL AND scope_id='book:'||notebook_id))
);
CREATE TABLE pla_signal(
 id TEXT PRIMARY KEY, scope_id TEXT NOT NULL REFERENCES pla_scope ON DELETE CASCADE,
 event_key TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN('declare','choose','edit','reject','sample','checkpoint','correct')),
 actor TEXT NOT NULL CHECK(actor IN('self','mixed','unknown')), object_ref TEXT, revision_ref TEXT,
 purpose TEXT NOT NULL, features TEXT NOT NULL CHECK(json_valid(features) AND json_type(features)='object'),
 occurred_ms INTEGER NOT NULL, expires_ms INTEGER, UNIQUE(scope_id,event_key), UNIQUE(scope_id,id)
);
CREATE INDEX pla_signal_time ON pla_signal(scope_id,kind,occurred_ms DESC);
CREATE TABLE pla_memory(
 id TEXT PRIMARY KEY, scope_id TEXT NOT NULL REFERENCES pla_scope ON DELETE CASCADE,
 facet TEXT NOT NULL CHECK(facet IN('background','experience','interest','goal','reading','writing','project')),
 slot TEXT NOT NULL, audience TEXT NOT NULL, genre TEXT NOT NULL, language TEXT NOT NULL,
 value_json TEXT NOT NULL CHECK(json_valid(value_json)), origin TEXT NOT NULL CHECK(origin IN('declared','inferred','legacy')),
 state TEXT NOT NULL CHECK(state IN('candidate','active','muted','stale','superseded','disputed')),
 revision INTEGER NOT NULL CHECK(revision>0), approved_ms INTEGER, valid_from_ms INTEGER NOT NULL, expires_ms INTEGER,
 supersedes TEXT REFERENCES pla_memory(id) ON DELETE SET NULL,
 CHECK(state!='active' OR approved_ms IS NOT NULL),
 CHECK(expires_ms IS NULL OR expires_ms>valid_from_ms), UNIQUE(scope_id,id)
);
CREATE UNIQUE INDEX pla_active_slot ON pla_memory(scope_id,facet,slot,audience,genre,language) WHERE state='active';
CREATE TABLE pla_basis(
 scope_id TEXT NOT NULL, memory_id TEXT NOT NULL, signal_id TEXT NOT NULL,
 PRIMARY KEY(scope_id,memory_id,signal_id),
 FOREIGN KEY(scope_id,memory_id) REFERENCES pla_memory(scope_id,id) ON DELETE CASCADE,
 FOREIGN KEY(scope_id,signal_id) REFERENCES pla_signal(scope_id,id) ON DELETE CASCADE
);
CREATE INDEX pla_basis_by_signal ON pla_basis(scope_id,signal_id);
-- No text, no reversible preference or value hashes in the deny ledger.
CREATE TABLE pla_revoked(
 object_uuid TEXT PRIMARY KEY, at_ms INTEGER NOT NULL, epoch INTEGER NOT NULL,
 reason TEXT NOT NULL CHECK(reason IN('deleted','withdrawn','restored'))
);
CREATE TABLE pla_dep(
 object_type TEXT NOT NULL, object_id TEXT NOT NULL, object_rev TEXT NOT NULL,
 parent_type TEXT NOT NULL, parent_id TEXT NOT NULL, parent_rev TEXT NOT NULL,
 blocked INTEGER NOT NULL DEFAULT 0 CHECK(blocked IN(0,1)),
 PRIMARY KEY(object_type,object_id,object_rev,parent_type,parent_id,parent_rev)
);
CREATE INDEX pla_reverse ON pla_dep(parent_type,parent_id,parent_rev);
CREATE TABLE pla_attempt_observation(
 id TEXT PRIMARY KEY, notebook_id TEXT NOT NULL REFERENCES notebooks ON DELETE CASCADE,
 objective_id TEXT NOT NULL REFERENCES learning_objectives ON DELETE CASCADE, objective_rev INTEGER NOT NULL,
 attempt_id TEXT NOT NULL, item_id TEXT NOT NULL, family TEXT, context_id TEXT,
 answer_state TEXT NOT NULL CHECK(answer_state IN('unknown','omitted','submitted')),
 help_state TEXT NOT NULL CHECK(help_state IN('unknown','none','hint','solution')),
 grade TEXT NOT NULL CHECK(grade IN('unknown','correct','incorrect','partial')), rubric_rev TEXT NOT NULL,
 observed_ms INTEGER, stale INTEGER NOT NULL DEFAULT 0 CHECK(stale IN(0,1)),
 CHECK(answer_state='submitted' OR grade='unknown'),
 UNIQUE(objective_id,objective_rev,attempt_id,item_id,rubric_rev)
);
CREATE INDEX pla_attempt_by_objective ON pla_attempt_observation(notebook_id,objective_id,objective_rev,observed_ms);
CREATE TABLE pla_claim(
 revision_id TEXT NOT NULL REFERENCES artifact_revisions(id) ON DELETE CASCADE,
 claim_id TEXT NOT NULL, block_id TEXT NOT NULL,
 attribution TEXT NOT NULL CHECK(attribution IN('reported','author','inference','reader','demonstration')),
 assertion_json TEXT NOT NULL CHECK(json_valid(assertion_json)),
 review_state TEXT NOT NULL CHECK(review_state IN('unverified','linked','checked','disputed','stale')),
 PRIMARY KEY(revision_id,claim_id)
);
CREATE TABLE pla_anchor(
 revision_id TEXT NOT NULL, claim_id TEXT NOT NULL, anchor_id TEXT NOT NULL,
 version_id TEXT NOT NULL REFERENCES source_versions(id) ON DELETE RESTRICT, excerpt_hash TEXT NOT NULL,
 locator_json TEXT NOT NULL CHECK(json_valid(locator_json)), relation TEXT NOT NULL CHECK(relation IN('supports','limits','contradicts','context')),
 PRIMARY KEY(revision_id,claim_id,anchor_id),
 FOREIGN KEY(revision_id,claim_id) REFERENCES pla_claim(revision_id,claim_id) ON DELETE CASCADE
);
CREATE INDEX pla_anchor_version ON pla_anchor(version_id);
CREATE TABLE pla_article(
 revision_id TEXT PRIMARY KEY REFERENCES artifact_revisions ON DELETE CASCADE, spec_rev INTEGER NOT NULL CHECK(spec_rev>0),
 spec_json TEXT NOT NULL CHECK(json_valid(spec_json)), input_stamp TEXT NOT NULL, render_build TEXT NOT NULL
);
CREATE TABLE pla_nudge(
 scope_id TEXT NOT NULL REFERENCES pla_scope ON DELETE CASCADE, rule_id TEXT NOT NULL,
 ref TEXT NOT NULL, basis_rev TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN('shown','accepted','dismissed','snoozed','disabled')),
 shown_ms INTEGER NOT NULL, next_ms INTEGER, PRIMARY KEY(scope_id,rule_id,ref,basis_rev)
);
COMMIT;
