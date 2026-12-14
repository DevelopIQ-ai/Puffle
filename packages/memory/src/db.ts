import { assertTestDatabaseBoundary, databasePoolIdleMs, testLoweredLimitMs } from "./test-database-boundary";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Pool, type PoolClient, type QueryResultRow } from "pg";
import { ensureSchema } from "./schema";
import { beginTransaction, DEFAULT_TRANSACTION_SETTINGS } from "./transaction-settings";
import {
  beginObservedTransaction,
  currentDatabaseDiagnostics,
  finishObservedTransaction,
  retireDatabaseObserver,
  wrapObservedClient,
  type TransactionIdentity
} from "./database-diagnostics";
import { forgetProvisionedAfterWrite } from "./provision-cache";
import { clearReadScope } from "./read-scope";
import { queryLabel, recordQuery, type QueryStore } from "./query-timing";
import { BROWSER_LOGIN_SCHEMA } from "./browser-login-schema";
import { AGENT_ID_SCHEMA } from "./agent-id-schema";
import { AGENT_NAMING_SCHEMA } from "./agent-naming-schema";
import { AGENT_AVATAR_TONE_SCHEMA } from "./agent-avatar-tone";
import { EDITION_TENANT_SCHEMA } from "./edition";
import { AUTOMATION_HELD_WRITE_CANDIDATE_SQL } from "./automation-operation-journal";
import { TRANSCRIPT_HISTORY_MIGRATION } from "./transcript-history-migration";

assertTestDatabaseBoundary();

/**
 * Every byte of memory lives in postgres, because the app runs on hosts with
 * no durable filesystem: markdown documents in `memory_files`, and the derived
 * index beside them. The split from the file era survives intact, `memory_files`
 * is authoritative and the index tables are disposable, so dropping and
 * reindexing reproduces identical results.
 */
export const MEMORY_SCHEMA = `
${BROWSER_LOGIN_SCHEMA}

CREATE TABLE IF NOT EXISTS memory_files (
  org_id TEXT NOT NULL,
  path TEXT NOT NULL,
  content TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, path)
);

-- Memory is a set of packages (org/, users/<id>/, automations/<id>/), each a
-- flat set of markdown notes under one index.md. Every write bumps the row's
-- revision and keeps the full content in memory_revisions, which is what git
-- history would be if the notes lived on disk.
ALTER TABLE memory_files ADD COLUMN IF NOT EXISTS revision INTEGER NOT NULL DEFAULT 1;
CREATE TABLE IF NOT EXISTS memory_revisions (
  org_id TEXT NOT NULL,
  path TEXT NOT NULL,
  revision INTEGER NOT NULL,
  content TEXT NOT NULL,
  reason TEXT NOT NULL,
  actor TEXT NOT NULL,
  written_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, path, revision)
);

CREATE TABLE IF NOT EXISTS memory_documents (
  org_id TEXT NOT NULL,
  path TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('note', 'transcript')),
  title TEXT NOT NULL,
  date TEXT,
  sha256 TEXT NOT NULL,
  indexed_at TIMESTAMPTZ NOT NULL,
  source_updated_at TIMESTAMPTZ,
  PRIMARY KEY (org_id, path)
);
ALTER TABLE memory_documents ADD COLUMN IF NOT EXISTS source_updated_at TIMESTAMPTZ;
-- The kind list is a check constraint rather than a column, so it is replaced
-- rather than added to. Rows of retired kinds go before the constraint tightens.
DELETE FROM memory_documents WHERE kind NOT IN ('note', 'transcript');
ALTER TABLE memory_documents DROP CONSTRAINT IF EXISTS memory_documents_kind_check;
ALTER TABLE memory_documents ADD CONSTRAINT memory_documents_kind_check
  CHECK (kind IN ('note', 'transcript'));
-- Memory was once also kept per project under projects/<id>/. That scope is
-- gone, and so is everything written into it: the source documents and every
-- derived row about them go before the scope column does, so nothing that was
-- a project's is ever read as the workspace's.
DELETE FROM memory_files WHERE path LIKE 'projects/%';
DELETE FROM memory_documents WHERE path LIKE 'projects/%';
-- The MEMORY.md, people.md, daily-note and wiki era was cut, not migrated.
-- Everything outside the packages, transcripts/ and quarantine/ goes here, so
-- no operator step is needed for a tenant to start clean.
DELETE FROM memory_files WHERE path NOT LIKE 'org/%' AND path NOT LIKE 'users/%'
  AND path NOT LIKE 'automations/%' AND path NOT LIKE 'connections/%'
  AND path NOT LIKE 'transcripts/%' AND path NOT LIKE 'quarantine/%';
DELETE FROM memory_documents WHERE path NOT LIKE 'org/%' AND path NOT LIKE 'users/%'
  AND path NOT LIKE 'automations/%' AND path NOT LIKE 'connections/%'
  AND path NOT LIKE 'transcripts/%' AND path NOT LIKE 'quarantine/%';
DROP INDEX IF EXISTS memory_documents_by_project;
ALTER TABLE memory_documents DROP COLUMN IF EXISTS project_id;

CREATE TABLE IF NOT EXISTS memory_tags (
  org_id TEXT NOT NULL,
  path TEXT NOT NULL,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  PRIMARY KEY (org_id, path, key, value)
);
CREATE INDEX IF NOT EXISTS memory_tags_by_key_value ON memory_tags (org_id, key, value);
DELETE FROM memory_tags WHERE path LIKE 'projects/%';
DELETE FROM memory_tags WHERE path NOT LIKE 'org/%' AND path NOT LIKE 'users/%'
  AND path NOT LIKE 'automations/%' AND path NOT LIKE 'connections/%'
  AND path NOT LIKE 'transcripts/%' AND path NOT LIKE 'quarantine/%';

-- Title aliases and the [[title]] link graph left with the old memory; notes
-- link each other by path from index.md, so both tables go.
DROP TABLE IF EXISTS memory_aliases;
DROP TABLE IF EXISTS memory_links;

-- The nightly promotion sweep and the per-session working list left with the
-- MEMORY.md era; their tables go with them.
DROP TABLE IF EXISTS memory_sweeps;
DROP TABLE IF EXISTS memory_working_claims;

-- Durable metadata for the projection from Eve's session stream into memory.
-- Conversation text never belongs here: memory_files remains the one content
-- store, while these rows only make retries, leases, and repair observable.
CREATE TABLE IF NOT EXISTS memory_projection_turns (
  org_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  sequence BIGINT NOT NULL CHECK (sequence >= 0),
  event_at TIMESTAMPTZ NOT NULL,
  transcript_path TEXT,
  status TEXT NOT NULL CHECK (status IN ('written', 'intentional_empty', 'retryable_failed', 'terminal_failed')),
  attempt_count INTEGER NOT NULL DEFAULT 1 CHECK (attempt_count > 0),
  last_error_code TEXT,
  projected_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, session_id, turn_id),
  UNIQUE (org_id, session_id, sequence),
  CHECK ((status = 'written' AND transcript_path IS NOT NULL AND projected_at IS NOT NULL)
      OR (status = 'intentional_empty' AND transcript_path IS NULL AND projected_at IS NOT NULL)
      OR (status IN ('retryable_failed', 'terminal_failed') AND last_error_code IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS memory_projection_turns_by_session
  ON memory_projection_turns (org_id, session_id, sequence);
CREATE INDEX IF NOT EXISTS memory_projection_turns_by_status
  ON memory_projection_turns (org_id, status, updated_at);
ALTER TABLE memory_projection_turns DROP COLUMN IF EXISTS project_id;

DROP TABLE IF EXISTS memory_summary_jobs;

-- A change the background extractor wants to make to shared memory (org/,
-- connections/). It waits here, complete, until a member approves it; the
-- approval performs the write into memory_files. Proposals are append-only:
-- several pending rows may share a path and overlap resolves on approval
-- through expected_revision, never by rewriting a card already waiting. An
-- identical note re-proposed under a new card supersedes the card already
-- carrying it, so a group always owns every member it is decided with.
CREATE TABLE IF NOT EXISTS memory_proposals (
  org_id TEXT NOT NULL,
  proposal_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  proposal_group_id TEXT,
  path TEXT NOT NULL,
  content TEXT NOT NULL,
  reason TEXT NOT NULL,
  expected_revision INTEGER,
  status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected', 'stale')),
  proposed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  decided_at TIMESTAMPTZ,
  decided_by TEXT,
  PRIMARY KEY (org_id, proposal_id)
);
ALTER TABLE memory_proposals ADD COLUMN IF NOT EXISTS proposal_group_id TEXT;
CREATE INDEX IF NOT EXISTS memory_proposals_by_group
  ON memory_proposals (org_id, proposal_group_id, proposed_at);
DROP INDEX IF EXISTS memory_proposals_one_pending_per_path;
CREATE INDEX IF NOT EXISTS memory_proposals_by_status
  ON memory_proposals (org_id, status, proposed_at);

-- A change to a saved agent that the agent itself proposed from an @ mention.
-- The mention run has no write access: the change waits here, complete, until
-- a member who can edit the agent applies it from the chat that asked. before
-- is the definition's values for the changed fields when it was proposed, and
-- base_updated_at is the definition's version, so an apply that finds the agent
-- edited since goes stale instead of overwriting the newer edit.
CREATE TABLE IF NOT EXISTS agent_edit_proposals (
  org_id TEXT NOT NULL,
  proposal_id TEXT NOT NULL,
  automation_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  chat_session_id TEXT NOT NULL,
  speaker_id TEXT NOT NULL,
  summary TEXT NOT NULL,
  changes JSONB NOT NULL,
  before JSONB NOT NULL,
  base_updated_at TIMESTAMPTZ NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'applying', 'applied', 'dismissed', 'stale')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  decided_at TIMESTAMPTZ,
  decided_by TEXT,
  PRIMARY KEY (org_id, proposal_id)
);
-- applying is a lease: an apply that died before it finished becomes open again.
ALTER TABLE agent_edit_proposals DROP CONSTRAINT IF EXISTS agent_edit_proposals_status_check;
ALTER TABLE agent_edit_proposals ADD CONSTRAINT agent_edit_proposals_status_check
  CHECK (status IN ('pending', 'applying', 'applied', 'dismissed', 'stale'));
CREATE INDEX IF NOT EXISTS agent_edit_proposals_by_chat
  ON agent_edit_proposals (org_id, chat_session_id, status, created_at);
ALTER TABLE agent_edit_proposals ADD COLUMN IF NOT EXISTS approval_session_id TEXT;
ALTER TABLE agent_edit_proposals ADD COLUMN IF NOT EXISTS apply_token TEXT;
CREATE INDEX IF NOT EXISTS agent_edit_proposals_by_approval_chat
  ON agent_edit_proposals (org_id, approval_session_id, status);

-- One row per extraction pass over a finished turn: what the gate said, what
-- was written or parked, what was refused and why. This is how a member sees
-- that memory is running, or that it is failing, without reading server logs.
CREATE TABLE IF NOT EXISTS memory_extraction_runs (
  org_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('written', 'skipped', 'failed')),
  gate DOUBLE PRECISION,
  reason TEXT,
  written TEXT[] NOT NULL DEFAULT '{}',
  proposed TEXT[] NOT NULL DEFAULT '{}',
  refused JSONB NOT NULL DEFAULT '[]',
  ran_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, session_id, turn_id)
);
CREATE INDEX IF NOT EXISTS memory_extraction_runs_recent
  ON memory_extraction_runs (org_id, ran_at DESC);
ALTER TABLE memory_extraction_runs ADD COLUMN IF NOT EXISTS observed_plugin_slugs TEXT[] NOT NULL DEFAULT '{}';
ALTER TABLE memory_extraction_runs ADD COLUMN IF NOT EXISTS eligible_shared_plugin_slugs TEXT[] NOT NULL DEFAULT '{}';
ALTER TABLE memory_extraction_runs ADD COLUMN IF NOT EXISTS seeded_plugin_slugs TEXT[] NOT NULL DEFAULT '{}';
ALTER TABLE memory_extraction_runs ADD COLUMN IF NOT EXISTS retry_actor JSONB;
ALTER TABLE memory_extraction_runs ADD COLUMN IF NOT EXISTS retry_attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE memory_extraction_runs ADD COLUMN IF NOT EXISTS retry_token TEXT;
ALTER TABLE memory_extraction_runs ADD COLUMN IF NOT EXISTS retry_after TIMESTAMPTZ;
ALTER TABLE memory_extraction_runs ADD COLUMN IF NOT EXISTS retry_plan JSONB;
CREATE INDEX IF NOT EXISTS memory_extraction_runs_retry
  ON memory_extraction_runs (org_id, retry_after)
  WHERE status = 'failed' AND retry_actor IS NOT NULL AND retry_attempts < 3;

CREATE TABLE IF NOT EXISTS memory_chunks (
  org_id TEXT NOT NULL,
  path TEXT NOT NULL,
  kind TEXT NOT NULL,
  line_start INTEGER NOT NULL,
  line_end INTEGER NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  tsv tsvector GENERATED ALWAYS AS (
    setweight(to_tsvector('english', title), 'A') ||
    setweight(to_tsvector('english', body), 'B')
  ) STORED
);
CREATE INDEX IF NOT EXISTS memory_chunks_tsv ON memory_chunks USING GIN (tsv);
CREATE INDEX IF NOT EXISTS memory_chunks_by_path ON memory_chunks (org_id, path);
DELETE FROM memory_chunks WHERE path LIKE 'projects/%';
DELETE FROM memory_chunks WHERE kind NOT IN ('note', 'transcript');
DELETE FROM memory_chunks WHERE path NOT LIKE 'org/%' AND path NOT LIKE 'users/%'
  AND path NOT LIKE 'automations/%' AND path NOT LIKE 'connections/%'
  AND path NOT LIKE 'transcripts/%' AND path NOT LIKE 'quarantine/%';
DROP INDEX IF EXISTS memory_chunks_by_project;
ALTER TABLE memory_chunks DROP COLUMN IF EXISTS project_id;
`;

/**
 * The rest of the app's per-org durable state: the console's sidebar chat
 * index, outbound receipts, inbound dedup, and the org's own agent config.
 * They share this database and this schema step because they are the same kind
 * of state with the same lifetime, and one connection pool per process is
 * cheaper than five.
 */
export const APP_SCHEMA = `
-- Presence of this table is not activation. The migration writes its sole row
-- only after every tenant has a final keyed billing shape.
CREATE TABLE IF NOT EXISTS session_computer_cutovers (
  id BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (id),
  activated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS console_chats (
  org_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  title TEXT,
  preview TEXT,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (org_id, session_id)
);
-- eve's session transcripts live in the deployment environment's own workflow
-- storage, while this index is shared, so a chat is only replayable from the
-- environment that created it.
ALTER TABLE console_chats ADD COLUMN IF NOT EXISTS environment TEXT;
-- The verified Clerk member who started the chat. Legacy personal rows remain
-- nullable because their tenant already isolates them to one person.
ALTER TABLE console_chats ADD COLUMN IF NOT EXISTS principal_id TEXT;
-- Where the conversation began. Provider-specific payloads stay in their
-- channel adapter; the console also keeps the verified speaker's display name
-- so a reopened transcript reads like a conversation rather than provider data.
ALTER TABLE console_chats ADD COLUMN IF NOT EXISTS origin_channel TEXT NOT NULL DEFAULT 'web';
ALTER TABLE console_chats ADD COLUMN IF NOT EXISTS origin_label TEXT;
ALTER TABLE console_chats ADD COLUMN IF NOT EXISTS origin_author TEXT;
ALTER TABLE console_chats ADD COLUMN IF NOT EXISTS origin_participants JSONB NOT NULL DEFAULT '[]'::jsonb;
-- Display names by provider user id for everyone who has spoken, so each
-- message names its own sender rather than the chat's opener.
ALTER TABLE console_chats ADD COLUMN IF NOT EXISTS origin_senders JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE console_chats ADD COLUMN IF NOT EXISTS origin_site TEXT;
-- A browser-generated draft identity links the first server row back to the
-- exact optimistic chat that submitted it, even if that tab refreshed before
-- Eve returned the new session id.
ALTER TABLE console_chats ADD COLUMN IF NOT EXISTS draft_key TEXT;
-- Whether eve is running a turn on this chat right now, which the sidebar shows
-- as "working". eve owns the turn itself; this is only the latest thing the
-- runtime said about it, so a chat listed without ever having run reads as done.
ALTER TABLE console_chats ADD COLUMN IF NOT EXISTS run_status TEXT NOT NULL DEFAULT 'done';
-- The session's zero-based turn sequence makes advisory status writes
-- monotonic. A delayed write from an older turn, or a delayed "running" write
-- from the turn that already settled, must not move the sidebar backwards.
ALTER TABLE console_chats ADD COLUMN IF NOT EXISTS run_sequence BIGINT NOT NULL DEFAULT -1;
-- A browser repair is useful for legacy rows, but it is not as authoritative
-- as Eve's own terminal event. The runtime may replace a repaired status for
-- the same sequence if the turn later reports its actual outcome.
ALTER TABLE console_chats ADD COLUMN IF NOT EXISTS run_status_repaired BOOLEAN NOT NULL DEFAULT false;

-- A new browser chat exists under a local draft key before Eve assigns its
-- session id. This receipt gives reload reconciliation a server-owned terminal
-- answer instead of making navigation guess whether an interrupted request ran.
CREATE TABLE IF NOT EXISTS workspace_control_requests (
  org_id TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  member_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  turn_id TEXT NOT NULL DEFAULT '',
  fingerprint TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('sending','done','unknown')),
  result JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, operation_id)
);
ALTER TABLE workspace_control_requests ADD COLUMN IF NOT EXISTS turn_id TEXT NOT NULL DEFAULT '';
DROP INDEX IF EXISTS workspace_control_pending_change;
CREATE INDEX IF NOT EXISTS workspace_control_unresolved_change
  ON workspace_control_requests (org_id, member_id, session_id, fingerprint)
  WHERE status IN ('sending','unknown');

CREATE TABLE IF NOT EXISTS console_chat_requests (
  org_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  member_id TEXT NOT NULL,
  clerk_organization_id TEXT NOT NULL,
  source_session_id TEXT NOT NULL,
  target_session_id TEXT NOT NULL,
  instruction TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('prepared','sending','accepted','running','waiting','done','failed','cancelled','dispatch_unknown')),
  turn_id TEXT,
  result TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, request_id),
  CHECK (source_session_id <> target_session_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS console_chat_requests_active_target
  ON console_chat_requests (org_id, target_session_id)
  WHERE status IN ('prepared','sending','accepted','running','waiting','dispatch_unknown');
CREATE INDEX IF NOT EXISTS console_chat_requests_source
  ON console_chat_requests (org_id, member_id, source_session_id, created_at DESC);

CREATE TABLE IF NOT EXISTS console_chat_drafts (
  org_id TEXT NOT NULL,
  draft_key TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending', 'accepted', 'rejected', 'expired')),
  session_id TEXT,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, draft_key),
  CHECK ((state = 'accepted' AND session_id IS NOT NULL) OR (state <> 'accepted' AND session_id IS NULL))
);
CREATE INDEX IF NOT EXISTS console_chat_drafts_by_expiry
  ON console_chat_drafts (org_id, expires_at)
  WHERE state = 'pending';
-- A Goal Mode new-chat start shares the browser draft identity with the normal
-- chat receipt. Its goal state is independent because Eve accepts the chat
-- receipt before the model-facing turn claims the goal.
ALTER TABLE console_chat_drafts ADD COLUMN IF NOT EXISTS goal_state TEXT
  CHECK (goal_state IN ('pending', 'claimed'));
ALTER TABLE console_chat_drafts ADD COLUMN IF NOT EXISTS goal_id TEXT;
ALTER TABLE console_chat_drafts ADD COLUMN IF NOT EXISTS goal_objective TEXT;
ALTER TABLE console_chat_drafts ADD COLUMN IF NOT EXISTS goal_success_criteria TEXT;
ALTER TABLE console_chat_drafts ADD COLUMN IF NOT EXISTS goal_session_id TEXT;
ALTER TABLE console_chat_drafts ADD COLUMN IF NOT EXISTS goal_kickoff_turn_id TEXT;
ALTER TABLE console_chat_drafts ADD COLUMN IF NOT EXISTS goal_kickoff_event_id TEXT;
CREATE INDEX IF NOT EXISTS console_chat_drafts_pending_goal
  ON console_chat_drafts (org_id, draft_key)
  WHERE goal_state = 'pending';

-- What the sidebar's search reads: the text of a chat's messages, flattened by
-- the browser that already replayed them, so a search can match a chat by what
-- was said in it. eve's session stream stays the transcript of record, and this
-- column is a derived index that is rewritten from it every time the chat runs
-- a turn.
ALTER TABLE console_chats ADD COLUMN IF NOT EXISTS search_text TEXT;
CREATE INDEX IF NOT EXISTS console_chats_by_updated ON console_chats (org_id, updated_at DESC);

-- Whether the title was written by the runtime's own summariser after the
-- chat's first reply. The browser names a new chat after its first message the
-- moment it is sent, and the summariser replaces that snippet with what the
-- exchange was actually about; the flag keeps the browser's later saves from
-- putting the snippet back.
ALTER TABLE console_chats ADD COLUMN IF NOT EXISTS title_generated BOOLEAN NOT NULL DEFAULT false;

-- A chat outlives a session whose run died: the console starts a fresh eve
-- session behind the same transcript, re-keys this row to it, and keeps the
-- retired session ids here, oldest first, so reopening the chat replays the
-- whole conversation across every session it has run on.
ALTER TABLE console_chats ADD COLUMN IF NOT EXISTS prior_session_ids JSONB NOT NULL DEFAULT '[]'::jsonb;
-- The chat's log identity. It survives a rollover to a new session and a
-- lineage rewrite. A null value reads as the oldest session in the lineage.
ALTER TABLE console_chats ADD COLUMN IF NOT EXISTS chat_key TEXT;

-- Only chats created after compact transcript storage became authoritative
-- carry this version. A null value keeps existing chats outside automatic
-- completeness checks and repair.
ALTER TABLE console_chats ADD COLUMN IF NOT EXISTS transcript_projection_version INTEGER
  CHECK (transcript_projection_version IS NULL OR transcript_projection_version > 0);
-- Retired sessions need to keep the terminal sequence the runtime reached so
-- a later read can detect a missing stored turn after the chat rolls forward.
ALTER TABLE console_chats ADD COLUMN IF NOT EXISTS prior_session_run_sequences JSONB NOT NULL DEFAULT '[]'::jsonb;
-- The turn the member asked to stop. The model call in flight for that turn
-- reads this between polls and aborts itself, without waiting for eve's
-- cooperative cancel to travel through workflow storage. A stop names one
-- run_sequence, so it cannot outlive the turn it was aimed at.
ALTER TABLE console_chats ADD COLUMN IF NOT EXISTS stop_requested_sequence BIGINT;
-- When a member archived the chat. An archived chat leaves the sidebar's list
-- until someone unarchives it or a new turn starts in it.
ALTER TABLE console_chats ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ;

-- A running turn leaves one metadata-only recovery marker until its compact
-- transcript row commits. Background recovery claims only overdue markers, so
-- healthy turns add no Eve reads and a crashed process leaves durable work.
ALTER TABLE console_chats ADD COLUMN IF NOT EXISTS transcript_recovery_due_at TIMESTAMPTZ;
ALTER TABLE console_chats ADD COLUMN IF NOT EXISTS transcript_recovery_attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE console_chats ADD COLUMN IF NOT EXISTS transcript_recovery_lease_token TEXT;
ALTER TABLE console_chats ADD COLUMN IF NOT EXISTS transcript_recovery_lease_expires_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS console_chats_transcript_recovery_due
  ON console_chats (org_id, environment, transcript_recovery_due_at)
  WHERE transcript_recovery_due_at IS NOT NULL;

-- A claimed marker also mints one single-purpose read credential whose raw
-- value never persists: only its hash, bound to the source session the claim
-- resolved and gated by the still-active lease, is stored. Rescheduling,
-- clearing, or superseding the claim removes both columns, which retires the
-- credential with the claim that owned it.
ALTER TABLE console_chats ADD COLUMN IF NOT EXISTS transcript_recovery_capability_hash TEXT;
ALTER TABLE console_chats ADD COLUMN IF NOT EXISTS transcript_recovery_capability_session_id TEXT;
CREATE INDEX IF NOT EXISTS console_chats_transcript_recovery_capability
  ON console_chats (org_id, transcript_recovery_capability_hash)
  WHERE transcript_recovery_capability_hash IS NOT NULL;

-- Renderer-neutral terminal turns are a disposable display projection over
-- Eve's canonical stream. Versions coexist so a projector can be rebuilt and
-- rolled back without changing live execution or model continuation.
CREATE TABLE IF NOT EXISTS chat_image_backfill_progress (
  org_id TEXT NOT NULL,
  environment TEXT NOT NULL,
  source_session_id TEXT NOT NULL,
  next_event_index BIGINT NOT NULL CHECK (next_event_index >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, environment, source_session_id)
);

-- Original user uploads stay in the private blob store. These tenant-scoped
-- rows hold immutable metadata, ownership and the durable links to accepted
-- Eve messages; they never contain file bytes or provider credentials.
CREATE TABLE IF NOT EXISTS file_uploads (
  org_id TEXT NOT NULL,
  environment TEXT NOT NULL,
  attachment_id TEXT NOT NULL CHECK (attachment_id ~ '^att_[0-9a-fA-F-]{36}$'),
  owner_kind TEXT NOT NULL CHECK (owner_kind IN ('member', 'service')),
  owner_id TEXT NOT NULL,
  filename TEXT NOT NULL CHECK (length(filename) > 0 AND octet_length(filename) <= 255),
  media_type TEXT NOT NULL CHECK (length(media_type) > 0 AND length(media_type) <= 255),
  bytes INTEGER NOT NULL CHECK (bytes >= 0 AND bytes <= 26214400),
  sha256 TEXT NOT NULL CHECK (sha256 ~ '^[a-f0-9]{64}$'),
  state TEXT NOT NULL CHECK (state IN ('uploading', 'uploaded', 'expired', 'deleted')),
  idempotency_key TEXT NOT NULL CHECK (length(idempotency_key) > 0 AND length(idempotency_key) <= 256),
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, environment, attachment_id),
  UNIQUE (org_id, environment, owner_kind, owner_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS file_uploads_by_expiry
  ON file_uploads (org_id, environment, expires_at) WHERE state = 'uploading';

CREATE TABLE IF NOT EXISTS file_upload_chunks (
  org_id TEXT NOT NULL,
  environment TEXT NOT NULL,
  attachment_id TEXT NOT NULL,
  chunk_index INTEGER NOT NULL CHECK (chunk_index >= 0 AND chunk_index < 25),
  object_key TEXT NOT NULL,
  bytes INTEGER NOT NULL CHECK (bytes >= 0 AND bytes <= 1048576),
  sha256 TEXT NOT NULL CHECK (sha256 ~ '^[a-f0-9]{64}$'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, environment, attachment_id, chunk_index),
  UNIQUE (org_id, environment, object_key),
  FOREIGN KEY (org_id, environment, attachment_id)
    REFERENCES file_uploads (org_id, environment, attachment_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS file_attachment_bindings (
  org_id TEXT NOT NULL,
  environment TEXT NOT NULL,
  attachment_id TEXT NOT NULL,
  session_id TEXT NOT NULL CHECK (length(session_id) > 0 AND length(session_id) <= 256),
  message_id TEXT NOT NULL CHECK (length(message_id) > 0 AND length(message_id) <= 256),
  accepted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, environment, attachment_id, session_id, message_id),
  FOREIGN KEY (org_id, environment, attachment_id)
    REFERENCES file_uploads (org_id, environment, attachment_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS file_attachment_bindings_by_message
  ON file_attachment_bindings (org_id, environment, session_id, message_id);

CREATE TABLE IF NOT EXISTS file_attachment_copies (
  org_id TEXT NOT NULL,
  environment TEXT NOT NULL,
  attachment_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  owner_generation TEXT NOT NULL,
  computer_identity TEXT NOT NULL,
  relative_path TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('copying', 'ready', 'failed')),
  lease_token TEXT NOT NULL,
  lease_expires_at TIMESTAMPTZ NOT NULL,
  last_error_code TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, environment, attachment_id, session_id),
  FOREIGN KEY (org_id, environment, attachment_id)
    REFERENCES file_uploads (org_id, environment, attachment_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS chat_file_copies (
  org_id TEXT NOT NULL,
  environment TEXT NOT NULL,
  file_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  owner_generation TEXT NOT NULL,
  computer_identity TEXT NOT NULL,
  relative_path TEXT NOT NULL,
  filename TEXT NOT NULL,
  media_type TEXT NOT NULL,
  bytes BIGINT NOT NULL CHECK (bytes > 0),
  digest TEXT NOT NULL CHECK (digest ~ '^[a-f0-9]{64}$'),
  state TEXT NOT NULL CHECK (state IN ('copying', 'ready', 'failed')),
  lease_token TEXT NOT NULL,
  lease_expires_at TIMESTAMPTZ NOT NULL,
  last_error_code TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, environment, file_id, session_id)
);
CREATE INDEX IF NOT EXISTS chat_file_copies_by_session
  ON chat_file_copies (org_id, environment, session_id);

CREATE TABLE IF NOT EXISTS file_upload_cleanup (
  org_id TEXT NOT NULL,
  environment TEXT NOT NULL,
  object_key TEXT NOT NULL,
  reason TEXT NOT NULL CHECK (reason IN ('orphan', 'aborted', 'expired', 'chat_deleted')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error_code TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, environment, object_key)
);
CREATE INDEX IF NOT EXISTS file_upload_cleanup_by_age
  ON file_upload_cleanup (created_at, org_id, environment);

-- Derived metadata for an inspected video upload, keyed by content digest and
-- processing version. Metadata only: frames are regenerable from the upload
-- and transcript rows stay nullable until speech support ships.
CREATE TABLE IF NOT EXISTS chat_video_analysis (
  org_id TEXT NOT NULL,
  environment TEXT NOT NULL,
  digest TEXT NOT NULL CHECK (digest ~ '^[a-f0-9]{64}$'),
  version TEXT NOT NULL,
  media_type TEXT NOT NULL CHECK (media_type IN ('video/mp4', 'video/webm')),
  duration_ms INTEGER NOT NULL CHECK (duration_ms >= 0),
  has_audio BOOLEAN NOT NULL,
  frame_times JSONB NOT NULL,
  transcript_status TEXT NOT NULL CHECK (transcript_status IN ('none', 'unavailable', 'ready', 'failed')),
  transcript TEXT CHECK (char_length(transcript) <= 12000),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, environment, digest, version)
);

CREATE TABLE IF NOT EXISTS chat_images (
  org_id TEXT NOT NULL,
  environment TEXT NOT NULL,
  source_session_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  call_id TEXT NOT NULL,
  object_key TEXT NOT NULL,
  digest TEXT NOT NULL CHECK (digest ~ '^[a-f0-9]{64}$'),
  media_type TEXT NOT NULL,
  bytes INTEGER NOT NULL CHECK (bytes > 0 AND bytes <= 5242880),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, environment, source_session_id, turn_id, call_id)
);
ALTER TABLE chat_images ADD COLUMN IF NOT EXISTS sandbox_path TEXT;
ALTER TABLE chat_images ADD COLUMN IF NOT EXISTS ocr_version TEXT;
ALTER TABLE chat_images ADD COLUMN IF NOT EXISTS ocr_text TEXT CHECK (char_length(ocr_text) <= 12000);
CREATE INDEX IF NOT EXISTS chat_images_by_digest ON chat_images (org_id, environment, digest)
  WHERE media_type IN ('image/png', 'image/jpeg', 'image/gif', 'image/webp');
ALTER TABLE chat_images DROP CONSTRAINT IF EXISTS chat_images_media_type_check;
ALTER TABLE chat_images ADD CONSTRAINT chat_images_media_type_check CHECK (
  (turn_id = 'uploaded-file-chunk' AND media_type = 'application/octet-stream' AND bytes <= 1048576)
  OR (turn_id <> 'uploaded-file-chunk' AND media_type IN ('image/png', 'image/jpeg', 'image/gif', 'image/webp'))
);

-- A failed object delete remains retryable after its unclaimed image record is removed.
CREATE TABLE IF NOT EXISTS chat_image_blob_cleanup (
  org_id TEXT NOT NULL,
  environment TEXT NOT NULL,
  draft_key TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  object_key TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, environment, draft_key, object_key)
);

-- A generated file has to leave its disposable sandbox before a person can
-- download it. The immutable tool-call identity makes retries safe, while the
-- bytes live in the existing private object store rather than in Eve history.
CREATE TABLE IF NOT EXISTS chat_artifacts (
  org_id TEXT NOT NULL,
  environment TEXT NOT NULL,
  source_session_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  call_id TEXT NOT NULL,
  object_key TEXT NOT NULL,
  digest TEXT NOT NULL CHECK (digest ~ '^[a-f0-9]{64}$'),
  filename TEXT NOT NULL CHECK (length(filename) > 0 AND length(filename) <= 255),
  media_type TEXT NOT NULL CHECK (length(media_type) > 0 AND length(media_type) <= 255),
  bytes INTEGER NOT NULL CHECK (bytes > 0 AND bytes <= 26214400),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, environment, source_session_id, turn_id, call_id)
);

-- A website a member published from a chat. The files live with the hosting
-- provider; this records who owns it and who it is shared with. Private to its
-- owner until shared with named members (Clerk user ids) or the workspace.
CREATE TABLE IF NOT EXISTS sites (
  org_id TEXT NOT NULL,
  environment TEXT NOT NULL,
  site_id TEXT NOT NULL,
  slug TEXT NOT NULL CHECK (slug ~ '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$'),
  title TEXT NOT NULL CHECK (length(title) > 0 AND length(title) <= 120),
  owner_member_id TEXT NOT NULL,
  source_session_id TEXT NOT NULL,
  shared_with JSONB NOT NULL DEFAULT '{"members":[],"orgWide":false}'::jsonb,
  vercel_project_id TEXT,
  live_version INTEGER,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, environment, site_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS sites_by_slug ON sites (slug);
CREATE INDEX IF NOT EXISTS sites_by_session ON sites (org_id, environment, source_session_id);

-- Each publish is a version, bound to the tool call that made it so a retry
-- cannot publish twice.
CREATE TABLE IF NOT EXISTS site_versions (
  org_id TEXT NOT NULL,
  environment TEXT NOT NULL,
  site_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version > 0),
  source_session_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  call_id TEXT NOT NULL,
  digest TEXT NOT NULL CHECK (digest ~ '^[a-f0-9]{64}$'),
  files INTEGER NOT NULL CHECK (files > 0),
  bytes INTEGER NOT NULL CHECK (bytes > 0),
  deployment_id TEXT,
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','ready','failed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, environment, site_id, version),
  UNIQUE (org_id, environment, source_session_id, turn_id, call_id)
);
-- Set once a publish has decided whether its version goes live, so a retry never undoes a later restore.
ALTER TABLE site_versions ADD COLUMN IF NOT EXISTS live_settled BOOLEAN NOT NULL DEFAULT false;

-- Experimental features a workspace admin turned on. No row means off.
CREATE TABLE IF NOT EXISTS org_experiments (
  org_id TEXT NOT NULL,
  environment TEXT NOT NULL,
  experiment TEXT NOT NULL CHECK (experiment ~ '^[a-z][a-z0-9_]{0,39}$'),
  enabled BOOLEAN NOT NULL,
  updated_by TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, environment, experiment)
);

CREATE TABLE IF NOT EXISTS transcript_terminal_turns (
  org_id TEXT NOT NULL,
  environment TEXT NOT NULL,
  source_session_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  projection_version INTEGER NOT NULL CHECK (projection_version > 0),
  turn_sequence BIGINT NOT NULL CHECK (turn_sequence >= 0),
  terminal_state TEXT NOT NULL CHECK (terminal_state IN ('completed', 'failed', 'cancelled')),
  terminal_at TIMESTAMPTZ,
  source_start_index BIGINT CHECK (source_start_index IS NULL OR source_start_index >= 0),
  source_end_index BIGINT CHECK (source_end_index IS NULL OR source_end_index >= 0),
  payload JSONB NOT NULL,
  payload_hash TEXT NOT NULL,
  payload_bytes BIGINT NOT NULL CHECK (payload_bytes >= 0),
  projected_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, environment, source_session_id, turn_id, projection_version),
  CHECK (source_start_index IS NULL OR source_end_index IS NULL OR source_start_index <= source_end_index)
);
CREATE INDEX IF NOT EXISTS transcript_terminal_turns_desc
  ON transcript_terminal_turns
    (org_id, environment, source_session_id, projection_version, turn_sequence DESC, turn_id DESC);
CREATE INDEX IF NOT EXISTS transcript_terminal_turns_agent_exchanges_desc
  ON transcript_terminal_turns
    (org_id, environment, source_session_id, projection_version, turn_sequence DESC, turn_id DESC)
  WHERE payload->'agentReply' = 'true'::jsonb;

-- Saved display ordinals can shift around agent replies; Eve's counter does not.
ALTER TABLE transcript_terminal_turns ADD COLUMN IF NOT EXISTS source_turn_sequence BIGINT
  CHECK (source_turn_sequence IS NULL OR source_turn_sequence >= 0);
CREATE INDEX IF NOT EXISTS transcript_terminal_turns_native_context_desc
  ON transcript_terminal_turns
    (org_id, environment, source_session_id, projection_version,
     (COALESCE(source_turn_sequence, turn_sequence)) DESC, turn_id DESC)
  WHERE payload->>'agentReply' IS NULL;

-- One ordered log per chat. head_seq is the chat's last change number, and
-- backfilled_at records that the stored terminal turns of the chat's lineage
-- were copied in once, so later reads trust the log without a coverage check.
CREATE TABLE IF NOT EXISTS chat_logs (
  org_id TEXT NOT NULL,
  environment TEXT NOT NULL,
  chat_key TEXT NOT NULL,
  head_seq BIGINT NOT NULL DEFAULT 0 CHECK (head_seq >= 0),
  backfilled_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, environment, chat_key)
);

-- One row per visible turn of a chat. sort_at is fixed on first write so rows
-- never move under a reader; every insert or changed payload takes the next
-- change_seq from chat_logs.head_seq, which is what catch-up reads follow.
CREATE TABLE IF NOT EXISTS chat_log_entries (
  org_id TEXT NOT NULL,
  environment TEXT NOT NULL,
  chat_key TEXT NOT NULL,
  entry_key TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('turn', 'agent_reply', 'mention_request', 'ending')),
  source_session_id TEXT,
  source_turn_id TEXT,
  turn_sequence BIGINT,
  terminal_state TEXT CHECK (terminal_state IN ('completed', 'failed', 'cancelled')),
  terminal_at TIMESTAMPTZ,
  sort_at TIMESTAMPTZ NOT NULL,
  change_seq BIGINT NOT NULL CHECK (change_seq > 0),
  payload JSONB NOT NULL,
  payload_hash TEXT NOT NULL,
  payload_bytes BIGINT NOT NULL CHECK (payload_bytes >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, environment, chat_key, entry_key),
  UNIQUE (org_id, environment, chat_key, change_seq)
);
CREATE INDEX IF NOT EXISTS chat_log_entries_display
  ON chat_log_entries (org_id, environment, chat_key, sort_at, entry_key);
-- A later ending of a turn that already ended is its own entry beside it.
ALTER TABLE chat_log_entries DROP CONSTRAINT IF EXISTS chat_log_entries_kind_check;
ALTER TABLE chat_log_entries ADD CONSTRAINT chat_log_entries_kind_check
  CHECK (kind IN ('turn', 'agent_reply', 'mention_request', 'ending'));

-- A coverage boundary means every reproducible terminal turn through the
-- named Eve event has committed at this exact projection version. Hook writes
-- do not advance it because hooks do not receive a reliable raw stream index.
CREATE TABLE IF NOT EXISTS transcript_turn_coverage (
  org_id TEXT NOT NULL,
  environment TEXT NOT NULL,
  source_session_id TEXT NOT NULL,
  projection_version INTEGER NOT NULL CHECK (projection_version > 0),
  source_end_index BIGINT NOT NULL CHECK (source_end_index >= 0),
  turn_sequence BIGINT NOT NULL CHECK (turn_sequence >= 0),
  turn_id TEXT NOT NULL,
  terminal_turn_count BIGINT NOT NULL CHECK (terminal_turn_count >= 0),
  payload_bytes BIGINT NOT NULL CHECK (payload_bytes >= 0),
  readiness TEXT NOT NULL DEFAULT 'partial' CHECK (readiness IN ('partial', 'ready', 'retryable_failure')),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, environment, source_session_id, projection_version)
);
-- Existing tenant databases may already have the U2 coverage table when this
-- additive U3 field rolls out. A missing value is deliberately partial so an
-- older writer can never make the read API claim a false beginning of history.
ALTER TABLE transcript_turn_coverage
  ADD COLUMN IF NOT EXISTS readiness TEXT NOT NULL DEFAULT 'partial'
  CHECK (readiness IN ('partial', 'ready', 'retryable_failure'));

-- Chat deletion is an access revocation, not deletion of canonical Eve data.
-- The tombstone survives derived-row cleanup so delayed hooks cannot make a
-- status-recreated chat readable again.
CREATE TABLE IF NOT EXISTS transcript_turn_projection_revocations (
  org_id TEXT NOT NULL,
  environment TEXT NOT NULL,
  source_session_id TEXT NOT NULL,
  revoked_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, environment, source_session_id)
);

-- Canonical Eve reconciliation advances in bounded slices. Terminal candidates
-- are staged outside the small reducer checkpoint until the captured prefix is
-- scanned, then published through the same immutable-row validation as hooks.
CREATE TABLE IF NOT EXISTS transcript_turn_backfill_progress (
  org_id TEXT NOT NULL,
  environment TEXT NOT NULL,
  chat_session_id TEXT NOT NULL,
  source_session_id TEXT NOT NULL,
  projection_version INTEGER NOT NULL CHECK (projection_version > 0),
  captured_tail_index BIGINT NOT NULL CHECK (captured_tail_index >= -1),
  next_event_index BIGINT NOT NULL DEFAULT 0 CHECK (next_event_index >= 0),
  recovery_generation BIGINT NOT NULL DEFAULT 1 CHECK (recovery_generation >= 1),
  recovery_algorithm INTEGER NOT NULL DEFAULT 1 CHECK (recovery_algorithm >= 1),
  publication_cursor BIGINT NOT NULL DEFAULT 0 CHECK (publication_cursor >= 0),
  reducer_state JSONB NOT NULL DEFAULT '{"turns":[],"settledTurnIds":[]}'::jsonb,
  status TEXT NOT NULL DEFAULT 'partial' CHECK (status IN ('partial', 'ready', 'retryable_failure')),
  last_terminal_end_index BIGINT CHECK (last_terminal_end_index IS NULL OR last_terminal_end_index >= 0),
  last_terminal_sequence BIGINT CHECK (last_terminal_sequence IS NULL OR last_terminal_sequence >= 0),
  last_terminal_turn_id TEXT,
  terminal_turn_count BIGINT NOT NULL DEFAULT 0 CHECK (terminal_turn_count >= 0),
  payload_bytes BIGINT NOT NULL DEFAULT 0 CHECK (payload_bytes >= 0),
  lease_token TEXT,
  lease_epoch BIGINT NOT NULL DEFAULT 0 CHECK (lease_epoch >= 0),
  lease_expires_at TIMESTAMPTZ,
  last_error_code TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, environment, source_session_id, projection_version),
  CHECK ((lease_token IS NULL) = (lease_expires_at IS NULL)),
  CHECK (
    (last_terminal_end_index IS NULL AND last_terminal_sequence IS NULL AND last_terminal_turn_id IS NULL)
    OR
    (last_terminal_end_index IS NOT NULL AND last_terminal_sequence IS NOT NULL AND last_terminal_turn_id IS NOT NULL)
  )
);
ALTER TABLE transcript_turn_backfill_progress
  ADD COLUMN IF NOT EXISTS source_chat_updated_at TIMESTAMPTZ;
ALTER TABLE transcript_turn_backfill_progress
  ADD COLUMN IF NOT EXISTS recovery_generation BIGINT NOT NULL DEFAULT 1 CHECK (recovery_generation >= 1);
ALTER TABLE transcript_turn_backfill_progress
  ADD COLUMN IF NOT EXISTS recovery_algorithm INTEGER NOT NULL DEFAULT 1 CHECK (recovery_algorithm >= 1);
-- Existing progress rows and rows created by an older worker stay on
-- algorithm 1. The current claimant explicitly selects algorithm 2 and fences
-- the older checkpoint into a fresh generation.
ALTER TABLE transcript_turn_backfill_progress
  ADD COLUMN IF NOT EXISTS publication_cursor BIGINT NOT NULL DEFAULT 0 CHECK (publication_cursor >= 0);
-- A pre-staging worker does not know this capability marker. Once an algorithm
-- two generation exists, reject its writes in the database rather than trusting
-- an application-side predicate that an old deployment cannot contain.
CREATE OR REPLACE FUNCTION require_transcript_backfill_algorithm_two()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.recovery_algorithm >= 2
    AND current_setting('puffle.transcript_backfill_algorithm', true) IS DISTINCT FROM '2' THEN
    RAISE EXCEPTION 'transcript backfill algorithm two capability is required';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS transcript_backfill_algorithm_two_fence ON transcript_turn_backfill_progress;
CREATE TRIGGER transcript_backfill_algorithm_two_fence
  BEFORE INSERT OR UPDATE ON transcript_turn_backfill_progress
  FOR EACH ROW EXECUTE FUNCTION require_transcript_backfill_algorithm_two();
CREATE INDEX IF NOT EXISTS transcript_turn_backfill_claimable
  ON transcript_turn_backfill_progress (status, lease_expires_at, updated_at);

-- This is derived assembly, never an additional conversation authority. Each
-- row holds a sanitized terminal renderer payload and may be deleted once its
-- fenced recovery generation has published or been superseded.
CREATE TABLE IF NOT EXISTS transcript_turn_backfill_staging (
  org_id TEXT NOT NULL,
  environment TEXT NOT NULL,
  source_session_id TEXT NOT NULL,
  projection_version INTEGER NOT NULL CHECK (projection_version > 0),
  recovery_generation BIGINT NOT NULL CHECK (recovery_generation >= 1),
  turn_id TEXT NOT NULL,
  turn_sequence BIGINT NOT NULL CHECK (turn_sequence >= 0),
  terminal_state TEXT NOT NULL CHECK (terminal_state IN ('completed', 'failed', 'cancelled')),
  terminal_at TIMESTAMPTZ,
  source_start_index BIGINT NOT NULL CHECK (source_start_index >= 0),
  source_end_index BIGINT NOT NULL CHECK (source_end_index >= source_start_index),
  payload JSONB NOT NULL,
  payload_hash TEXT NOT NULL,
  payload_bytes BIGINT NOT NULL CHECK (payload_bytes >= 0),
  published_at TIMESTAMPTZ,
  PRIMARY KEY (org_id, environment, source_session_id, projection_version, recovery_generation, turn_id)
);
CREATE INDEX IF NOT EXISTS transcript_turn_backfill_staging_publishable
  ON transcript_turn_backfill_staging
    (org_id, environment, source_session_id, projection_version, recovery_generation, published_at,
     turn_sequence, source_end_index, turn_id);

-- Chats were once filed into projects. That abstraction is gone, and so is
-- everything that recorded it.
ALTER TABLE console_chats DROP CONSTRAINT IF EXISTS console_chats_project_fk;
DROP INDEX IF EXISTS console_chats_by_project;
ALTER TABLE console_chats DROP COLUMN IF EXISTS project_id;
ALTER TABLE console_chats DROP COLUMN IF EXISTS project_set_at;
DROP TABLE IF EXISTS console_chat_filings;
DROP TABLE IF EXISTS console_projects;

-- Team chat once tracked per-message authors and delivery receipts. It never
-- shipped; drop what it left behind.
ALTER TABLE console_chats DROP COLUMN IF EXISTS owner_projection_revision;
DROP TABLE IF EXISTS console_chat_turn_authors;
DROP TABLE IF EXISTS console_chat_message_receipts;

-- Operator incidents retain metadata-only replay receipts inside each tenant.
CREATE TABLE IF NOT EXISTS production_incident_occurrences (
  org_id TEXT NOT NULL,
  occurrence_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, occurrence_id)
);
CREATE TABLE IF NOT EXISTS production_incident_alerts (
  org_id TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  occurrences BIGINT NOT NULL DEFAULT 0,
  notified_occurrences BIGINT NOT NULL DEFAULT 0,
  next_notice_at TIMESTAMPTZ NOT NULL DEFAULT '-infinity',
  PRIMARY KEY (org_id, fingerprint)
);

-- A drive is a place files live and a statement about who may reach them, which
-- is what tells it apart from memory: memory is the workspace's and every chat
-- reads it, while a drive is reached only by the people it was shared with. A
-- drive holds real files of any type, so the bytes are objects in the deployment
-- bucket and what lives here is the name, the permission and the fact of them.
--
-- A personal drive belongs to one member and is created the first time they look
-- for it, so there is no drive for somebody who never had one. The organization
-- drive is the one every member of the workspace can reach, and there is exactly
-- one, which is why both of those are database uniqueness rather than a read
-- followed by a write: two overlapping first looks would both find nothing.
CREATE TABLE IF NOT EXISTS console_drives (
  org_id TEXT NOT NULL,
  drive_id UUID NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('personal', 'shared', 'organization')),
  name TEXT NOT NULL,
  -- Who the drive answers to. NULL for the organization drive, which is the
  -- workspace's rather than a person's, so nobody can take it away.
  owner_member_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, drive_id),
  CHECK ((kind = 'organization') = (owner_member_id IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS console_drives_personal
  ON console_drives (org_id, owner_member_id) WHERE kind = 'personal';
CREATE UNIQUE INDEX IF NOT EXISTS console_drives_organization
  ON console_drives (org_id) WHERE kind = 'organization';
-- A shared drive is known by its name, so the name is also its idempotency key.
CREATE UNIQUE INDEX IF NOT EXISTS console_drives_shared_name
  ON console_drives (org_id, lower(name)) WHERE kind = 'shared';

-- Who a drive was shared with, and whether they may write to it. Access is a row
-- and never an inference: a member with no row here reads nothing, so losing the
-- row is losing the access, and deleting the drive takes its grants with it.
CREATE TABLE IF NOT EXISTS console_drive_members (
  org_id TEXT NOT NULL,
  drive_id UUID NOT NULL,
  member_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('editor', 'viewer')),
  granted_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, drive_id, member_id),
  FOREIGN KEY (org_id, drive_id) REFERENCES console_drives (org_id, drive_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS console_drive_members_by_member
  ON console_drive_members (org_id, member_id);

-- One row per file in a drive. The bytes are in the bucket under blob_key; this
-- is the name a person gave, what the bucket said the size and type were, and
-- who put it there.
--
-- A row is written before the upload starts, because the space has to be claimed
-- before it is used or two uploads racing would both fit under the limit and
-- neither would be wrong. Until the bucket confirms the object the row is
-- 'uploading' and its size is what the browser promised; 'stored' is the bucket's
-- own answer. An upload abandoned halfway leaves an 'uploading' row, which the
-- next upload of that name replaces.
CREATE TABLE IF NOT EXISTS console_drive_files (
  org_id TEXT NOT NULL,
  drive_id UUID NOT NULL,
  name TEXT NOT NULL,
  blob_key TEXT NOT NULL,
  size BIGINT NOT NULL,
  content_type TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'stored' CHECK (state IN ('uploading', 'stored')),
  -- The object this upload is replacing, forgotten once the new one has landed,
  -- so a replacement that never arrives leaves the old file where it was.
  previous_key TEXT,
  -- The replaced file's facts, kept so a retained copy can still describe what
  -- it was to a run that triggered on that arrival.
  previous_size BIGINT,
  previous_content_type TEXT,
  previous_uploaded_by TEXT,
  -- 'upload' is a person's file; 'agent' is a drive-trigger agent's own write,
  -- which must never fire a drive trigger back even if the claim is recovered
  -- lazily long after the call that made it.
  origin TEXT NOT NULL DEFAULT 'upload',
  uploaded_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, drive_id, name),
  FOREIGN KEY (org_id, drive_id) REFERENCES console_drives (org_id, drive_id) ON DELETE CASCADE
);
ALTER TABLE console_drive_files ADD COLUMN IF NOT EXISTS previous_key TEXT;
ALTER TABLE console_drive_files ADD COLUMN IF NOT EXISTS origin TEXT NOT NULL DEFAULT 'upload';
ALTER TABLE console_drive_files ADD COLUMN IF NOT EXISTS previous_size BIGINT;
ALTER TABLE console_drive_files ADD COLUMN IF NOT EXISTS previous_content_type TEXT;
ALTER TABLE console_drive_files ADD COLUMN IF NOT EXISTS previous_uploaded_by TEXT;

-- A replaced file's bytes, kept for a day so a drive-trigger run queued for
-- that arrival can still read what it triggered on once the run starts. A run
-- names its arrival by the file's arrival id; the read paths resolve it here
-- when the name has since been re-uploaded. Rows past delete_after are swept
-- lazily by the same pass that settles expired claims.
CREATE TABLE IF NOT EXISTS console_drive_blob_gc (
  org_id TEXT NOT NULL,
  drive_id UUID NOT NULL,
  name TEXT NOT NULL,
  blob_key TEXT NOT NULL,
  arrival_id TEXT NOT NULL,
  size BIGINT NOT NULL,
  content_type TEXT NOT NULL,
  uploaded_by TEXT NOT NULL,
  delete_after TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, blob_key)
);

-- The model a member picked in the console, per member rather than per org: one
-- person choosing the cheap model is not a decision for their colleagues.
CREATE TABLE IF NOT EXISTS member_model_choices (
  org_id TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  model TEXT NOT NULL,
  connection_principal_id TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, principal_id)
);
ALTER TABLE member_model_choices ADD COLUMN IF NOT EXISTS connection_principal_id TEXT;
ALTER TABLE member_model_choices ADD COLUMN IF NOT EXISTS reasoning_effort TEXT;
-- Which of the connection owner's Codex accounts, and which of the member's
-- own Claude accounts, they picked. Null means their first connected account.
ALTER TABLE member_model_choices ADD COLUMN IF NOT EXISTS codex_account TEXT;
ALTER TABLE member_model_choices ADD COLUMN IF NOT EXISTS claude_account TEXT;

-- An optional integration step is complete for one verified member in one
-- workspace. This is distinct from the integration itself: a later disconnect
-- belongs in Setup and Connections, not in the first-run Console wizard.
CREATE TABLE IF NOT EXISTS member_onboarding_steps (
  org_id TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  step_id TEXT NOT NULL CHECK (step_id IN ('github', 'slack')),
  completed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, principal_id, step_id)
);

-- A first-run tip one verified member has closed in one workspace. The tips
-- are console copy, so the console names them and this only records that the
-- member is done with one, which keeps a new tip from needing a migration.
CREATE TABLE IF NOT EXISTS member_tour_hints (
  org_id TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  hint_id TEXT NOT NULL CHECK (char_length(hint_id) BETWEEN 1 AND 64),
  dismissed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, principal_id, hint_id)
);

-- What a reader thought of one answer. eve's stream is what the agent did, and
-- nothing in it can say whether the answer was any good, so the rating is kept
-- here, one row per answer, replaced when the reader changes their mind and
-- deleted when they take it back.
CREATE TABLE IF NOT EXISTS console_answer_ratings (
  org_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  rating TEXT NOT NULL CHECK (rating IN ('up', 'down')),
  rated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, session_id, message_id)
);

-- What has happened on the org's own computer, in order: it is one persistent
-- machine whose disk carries every earlier turn's work, so "what did this
-- computer do" is a question about the machine rather than about one chat, and
-- no chat transcript can answer it. Kept deliberately thin: an action, what it
-- was aimed at, and when. Never what was typed, because a password is typed the
-- same way a search is.
CREATE TABLE IF NOT EXISTS computer_events (
  id BIGSERIAL PRIMARY KEY,
  org_id TEXT NOT NULL,
  session_id TEXT,
  kind TEXT NOT NULL,
  detail TEXT,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE computer_events ADD COLUMN IF NOT EXISTS session_id TEXT;
CREATE INDEX IF NOT EXISTS computer_events_by_org ON computer_events (org_id, occurred_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS computer_events_by_org_session
  ON computer_events (org_id, session_id, occurred_at DESC, id DESC) WHERE session_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS outbound_receipts (
  org_id TEXT NOT NULL,
  delivery_key TEXT NOT NULL,
  channel TEXT NOT NULL,
  target TEXT NOT NULL,
  body TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'delivered' CHECK (status IN ('pending', 'delivered', 'terminal', 'retryable')),
  delivered_at TIMESTAMPTZ,
  claimed_at TIMESTAMPTZ,
  claim_token TEXT,
  dispatch_started_at TIMESTAMPTZ,
  failure_code TEXT,
  provider_message_id TEXT,
  PRIMARY KEY (org_id, delivery_key)
);
ALTER TABLE outbound_receipts ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'delivered';
ALTER TABLE outbound_receipts ALTER COLUMN delivered_at DROP NOT NULL;
ALTER TABLE outbound_receipts ADD COLUMN IF NOT EXISTS claimed_at TIMESTAMPTZ;
ALTER TABLE outbound_receipts ADD COLUMN IF NOT EXISTS claim_token TEXT;
ALTER TABLE outbound_receipts ADD COLUMN IF NOT EXISTS dispatch_started_at TIMESTAMPTZ;
ALTER TABLE outbound_receipts ADD COLUMN IF NOT EXISTS failure_code TEXT;
ALTER TABLE outbound_receipts ADD COLUMN IF NOT EXISTS provider_message_id TEXT;
ALTER TABLE outbound_receipts ADD COLUMN IF NOT EXISTS provider_operation_key TEXT;
ALTER TABLE outbound_receipts ADD COLUMN IF NOT EXISTS dispatch_count INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS outbound_receipts_stale_pending
  ON outbound_receipts (claimed_at)
  WHERE status = 'pending';

CREATE TABLE IF NOT EXISTS outbound_attempts (
  id BIGSERIAL PRIMARY KEY,
  org_id TEXT NOT NULL,
  delivery_key TEXT NOT NULL,
  attempted_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS outbound_attempts_by_key ON outbound_attempts (org_id, delivery_key);

CREATE TABLE IF NOT EXISTS browser_operations (
  org_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, session_id, operation_id)
);

-- One remote browser per session computer. Only provider identifiers persist:
-- the cdp and live endpoints are fetched from the provider on demand and never
-- stored, so the retired sealed url columns are dropped outright.
CREATE TABLE IF NOT EXISTS cloud_browsers (
  org_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  sealed_browser_id TEXT,
  sealed_profile_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('creating', 'active', 'stopped')),
  generation BIGINT NOT NULL DEFAULT 1,
  provisioning_token TEXT,
  provider_timeout_at TIMESTAMPTZ,
  last_used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, session_id)
);

-- Legacy rows have no proven profile owner and are replaced before reuse.
ALTER TABLE cloud_browsers ADD COLUMN IF NOT EXISTS member_key TEXT;
ALTER TABLE cloud_browsers ADD COLUMN IF NOT EXISTS last_used_at TIMESTAMPTZ;
ALTER TABLE cloud_browsers ADD COLUMN IF NOT EXISTS private_login BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE cloud_browsers DROP COLUMN IF EXISTS sealed_cdp_url, DROP COLUMN IF EXISTS sealed_live_url;

-- One row per stopped provider browser that was recorded: the provider id is
-- sealed because the cloud_browsers row is recycled by the next provision.
-- 'pending' waits on the provider's post-stop video processing, 'ready' means
-- an inspect has signed a download URL, 'unavailable' is terminal.
CREATE TABLE IF NOT EXISTS cloud_browser_recordings (
  org_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  generation BIGINT NOT NULL,
  sealed_browser_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'ready', 'unavailable')),
  started_at TIMESTAMPTZ NOT NULL,
  checked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, session_id, generation)
);

-- The model flags moments of the running browser so the finished recording
-- can be skimmed: offset_seconds is into the provider video's own timeline.
CREATE TABLE IF NOT EXISTS cloud_browser_marks (
  org_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  generation BIGINT NOT NULL,
  offset_seconds DOUBLE PRECISION NOT NULL,
  label TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- One remote profile per member carries their website logins between browsers,
-- so member_key is the verified principal, never a model-supplied value.
CREATE TABLE IF NOT EXISTS cloud_browser_profiles (
  org_id TEXT NOT NULL,
  member_key TEXT NOT NULL,
  sealed_provider_profile_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('provisioning', 'ready', 'retiring', 'retired')),
  generation BIGINT NOT NULL DEFAULT 1,
  provisioning_token TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, member_key)
);

-- Every session's stop of a browser bound to the member's profile stamps the
-- stop time here, so a re-provision on any session can wait for the provider's
-- asynchronous profile save to land before attaching the profile again.
ALTER TABLE cloud_browser_profiles ADD COLUMN IF NOT EXISTS last_browser_stopped_at TIMESTAMPTZ;
ALTER TABLE cloud_browser_profiles DROP CONSTRAINT IF EXISTS cloud_browser_profiles_status_check;
ALTER TABLE cloud_browser_profiles ADD CONSTRAINT cloud_browser_profiles_status_check CHECK (status IN ('provisioning','ready','retiring','retired'));
ALTER TABLE cloud_browser_profiles ADD COLUMN IF NOT EXISTS retirement_id TEXT;
ALTER TABLE cloud_browser_profiles ADD COLUMN IF NOT EXISTS retirement_decision JSONB;
ALTER TABLE cloud_browser_profiles ADD COLUMN IF NOT EXISTS retirement_started_at TIMESTAMPTZ;
ALTER TABLE cloud_browser_profiles ADD COLUMN IF NOT EXISTS retirement_confirmed_at TIMESTAMPTZ;
ALTER TABLE cloud_browser_profiles ADD COLUMN IF NOT EXISTS retirement_completed_at TIMESTAMPTZ;
ALTER TABLE cloud_browser_profiles ADD COLUMN IF NOT EXISTS retirement_last_error_code TEXT;
ALTER TABLE cloud_browser_profiles ADD COLUMN IF NOT EXISTS retirement_claim_token TEXT;
ALTER TABLE cloud_browser_profiles ADD COLUMN IF NOT EXISTS retirement_claimed_at TIMESTAMPTZ;
ALTER TABLE cloud_browsers ADD COLUMN IF NOT EXISTS profile_generation BIGINT;
-- Epoch 0 rows predate the browser-use profile lifecycle. The first use resets
-- them so a stale login can never come back. settled_at marks the point after
-- which the last stop's profile save counts as landed.
ALTER TABLE cloud_browser_profiles ADD COLUMN IF NOT EXISTS profile_epoch INTEGER NOT NULL DEFAULT 0;
ALTER TABLE cloud_browser_profiles ADD COLUMN IF NOT EXISTS settled_at TIMESTAMPTZ;
-- A member who left the workspace: no new browser may attach this profile while the runtime stops their browser and deletes it.
ALTER TABLE cloud_browser_profiles ADD COLUMN IF NOT EXISTS departing_at TIMESTAMPTZ;

-- One shared provider browser per (org, member). Chats attach to it through
-- their own cloud_browsers rows, which carry the epoch of the browser they
-- joined. A new provider browser always gets a higher epoch.
CREATE TABLE IF NOT EXISTS cloud_person_browsers (
  org_id TEXT NOT NULL,
  member_key TEXT NOT NULL,
  sealed_browser_id TEXT,
  profile_generation BIGINT,
  status TEXT NOT NULL CHECK (status IN ('creating', 'active', 'stopping', 'stopped')),
  epoch BIGINT NOT NULL DEFAULT 0,
  provisioning_token TEXT,
  provider_timeout_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, member_key)
);
ALTER TABLE cloud_browsers ADD COLUMN IF NOT EXISTS person_epoch BIGINT;

-- The tabs each chat owns in the member's shared browser. The relay lets a chat
-- control only these, and the pane streams only these.
CREATE TABLE IF NOT EXISTS cloud_browser_tabs (
  org_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  person_epoch BIGINT NOT NULL,
  target_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, session_id, target_id)
);

ALTER TABLE cloud_browsers ADD COLUMN IF NOT EXISTS resume_url TEXT;
ALTER TABLE cloud_browsers ADD COLUMN IF NOT EXISTS resume_generation BIGINT;
ALTER TABLE cloud_browsers ADD COLUMN IF NOT EXISTS resume_failed_generation BIGINT;
-- announced-browser: begin
-- The provider browser the model last saw in a browser tool result for this chat.
-- A row is reused across browsers, so a different id here means the chat's browser
-- changed since the model last looked, and the next result says so. Only when the
-- column is first added, existing chats are seeded with the browser they have now,
-- so a chat whose browser changes before its first call after this upgrade is still
-- told. Chats created later start empty: their first browser is not a change.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'cloud_browsers' AND column_name = 'sealed_announced_browser_id'
  ) THEN
    ALTER TABLE cloud_browsers ADD COLUMN sealed_announced_browser_id TEXT;
    UPDATE cloud_browsers SET sealed_announced_browser_id = sealed_browser_id WHERE sealed_browser_id IS NOT NULL;
  END IF;
END $$;
-- announced-browser: end
-- A tab Puffle gave up on because it stopped answering. It stays recorded until the
-- browser confirms the tab is gone, so the close is retried, but no chat shows,
-- restores or controls it.
ALTER TABLE cloud_browser_tabs ADD COLUMN IF NOT EXISTS retired_at TIMESTAMPTZ;
-- The origin and path a freeze recovery last reopened for this chat. The same page is
-- never reopened by a second recovery, so a page that freezes every browser it opens in
-- cannot loop through replacements.
ALTER TABLE cloud_browsers ADD COLUMN IF NOT EXISTS recovery_reopened_page TEXT;
-- A tab the pane restarted for this chat that no browser tool result has reported yet:
-- {"id","generation","page"} as JSON. The page is the origin and path only.
ALTER TABLE cloud_browsers ADD COLUMN IF NOT EXISTS tab_restart_notice TEXT;


-- browser-use-compatibility: begin
-- Compatibility migration: retain existing replay fences and their original
-- timestamps before removing the retired provider-specific table.
DO $$
BEGIN
  IF to_regclass('browser_use_operations') IS NOT NULL THEN
    LOCK TABLE browser_use_operations IN ACCESS EXCLUSIVE MODE;
    INSERT INTO browser_operations (org_id, session_id, operation_id, created_at)
      SELECT org_id, session_id, operation_id, created_at FROM browser_use_operations
      ON CONFLICT (org_id, session_id, operation_id) DO UPDATE
        SET created_at=LEAST(browser_operations.created_at,EXCLUDED.created_at);
    DROP TABLE browser_use_operations;
  END IF;
END $$;

-- What a customer's outside services could do, and what was called on them,
-- back when puffle held that itself. The executor holds both now.
DROP TABLE IF EXISTS
  integration_calls,
  integration_rollout_flags,
  integration_syncs,
  integration_tools;

-- Compatibility cleanup for the retired browser controller schema. No active
-- runtime reads these tables, so remove dependent lifecycle state first.
DROP TABLE IF EXISTS browser_use_prepared_actions;
DROP TABLE IF EXISTS browser_agent_action_receipts;
DROP TABLE IF EXISTS browser_task_origin_grants;
DROP TABLE IF EXISTS browser_use_console_operations;
DROP TABLE IF EXISTS browser_use_cleanup_records;
DROP TABLE IF EXISTS browser_use_receipts;
DO $$
DECLARE
  unresolved BOOLEAN;
BEGIN
  -- Lock every lifecycle table before inspecting any of them. This prevents an
  -- old replica from writing a row after its table was checked but before it is
  -- removed below.
  IF to_regclass('browser_use_profile_deletions') IS NOT NULL THEN
    EXECUTE 'LOCK TABLE browser_use_profile_deletions IN ACCESS EXCLUSIVE MODE';
  END IF;
  IF to_regclass('browser_use_sessions') IS NOT NULL THEN
    EXECUTE 'LOCK TABLE browser_use_sessions IN ACCESS EXCLUSIVE MODE';
  END IF;
  IF to_regclass('browser_use_profiles') IS NOT NULL THEN
    EXECUTE 'LOCK TABLE browser_use_profiles IN ACCESS EXCLUSIVE MODE';
  END IF;
  IF to_regclass('browser_use_sessions') IS NOT NULL THEN
    EXECUTE 'SELECT EXISTS (SELECT 1 FROM browser_use_sessions
      WHERE lifecycle_state IS DISTINCT FROM ''closed''
        OR (sealed_browser_id IS NOT NULL
          AND (cleanup_outcome IS NULL
            OR cleanup_outcome NOT IN (''provider_absent'', ''browser_expired''))))' INTO unresolved;
    IF unresolved THEN RAISE EXCEPTION 'retired browser sessions remain unresolved'; END IF;
  END IF;
  IF to_regclass('browser_use_profile_deletions') IS NOT NULL THEN
    EXECUTE 'SELECT EXISTS (SELECT 1 FROM browser_use_profile_deletions WHERE status IS DISTINCT FROM ''deleted'')' INTO unresolved;
    IF unresolved THEN RAISE EXCEPTION 'retired browser profile deletions remain unresolved'; END IF;
  END IF;
  IF to_regclass('browser_use_profiles') IS NOT NULL THEN
    EXECUTE 'SELECT EXISTS (SELECT 1 FROM browser_use_profiles WHERE sealed_provider_profile_id IS NOT NULL)' INTO unresolved;
    IF unresolved THEN RAISE EXCEPTION 'retired browser profiles retain sealed provider identifiers'; END IF;
  END IF;
END $$;
DROP TABLE IF EXISTS browser_use_profile_deletions;
DROP TABLE IF EXISTS browser_use_sessions;
DROP TABLE IF EXISTS browser_use_profiles;
-- browser-use-compatibility: end

-- One row per attempt of the run tool, so a step that is retried after a
-- crash never sends the same code to the executor twice. A finished run is
-- replayed from its stored result, and a run that died part-way is reported
-- rather than repeated: its calls already went out and only the executor knows
-- which ones.
CREATE TABLE IF NOT EXISTS executor_provider_health (
  org_id TEXT NOT NULL,
  integration TEXT NOT NULL,
  identity TEXT NOT NULL,
  generation BIGINT NOT NULL DEFAULT 0,
  authentication_rejected BOOLEAN NOT NULL DEFAULT FALSE,
  reason TEXT CHECK (reason IN ('unauthorized', 'forbidden', 'rate_limited', 'rejected')),
  http_status INTEGER,
  observed_at TIMESTAMPTZ,
  PRIMARY KEY (org_id, integration, identity)
);
-- When setup reached the provider with the current credentials on an endpoint
-- that refuses unauthenticated requests. A later rejection clears it.
ALTER TABLE executor_provider_health ADD COLUMN IF NOT EXISTS authentication_verified_at TIMESTAMPTZ;
-- When a failure row was last written. observed_at is the call's start, which
-- predates the sweep window whenever a call was still running at the read, so
-- the health sweep needs the write time to know a failure is new.
ALTER TABLE executor_provider_health ADD COLUMN IF NOT EXISTS recorded_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS executor_runs (
  org_id TEXT NOT NULL,
  owner_key TEXT NOT NULL,
  run_key TEXT NOT NULL,
  code_fingerprint TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('in_flight', 'completed', 'awaiting_approval', 'abandoned', 'declined', 'failed')),
  execution_id TEXT,
  approval_turn_id TEXT,
  approval_session_id TEXT,
  approval_call_id TEXT,
  approval_expires_at TIMESTAMPTZ,
  source_turn_id TEXT,
  source_session_id TEXT,
  source_speaker TEXT,
  setup_service TEXT,
  setup_generation INTEGER,
  setup_action TEXT CHECK (setup_action IN ('add','update')),
  result JSONB,
  logs JSONB,
  activity JSONB,
  activity_candidates JSONB,
  activity_candidates_extracted_at TIMESTAMPTZ,
  connected_service_failures JSONB,
  message TEXT,
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  settled_at TIMESTAMPTZ,
  PRIMARY KEY (org_id, run_key)
);
-- One verified member or automation owns a run. This is deliberately opaque:
-- it is only an equality boundary and never needs to reveal a provider id.
-- Existing rows predate that boundary and stay null, so no caller can adopt
-- and resume or cancel a pause whose owner cannot be proven.
ALTER TABLE executor_runs ADD COLUMN IF NOT EXISTS owner_key TEXT;
ALTER TABLE executor_runs ADD COLUMN IF NOT EXISTS message TEXT;
ALTER TABLE executor_runs ADD COLUMN IF NOT EXISTS approval_request_id TEXT;
ALTER TABLE executor_runs ADD COLUMN IF NOT EXISTS approval_principal JSONB;
ALTER TABLE executor_runs ADD COLUMN IF NOT EXISTS approval_tool_context JSONB;
ALTER TABLE executor_runs ADD COLUMN IF NOT EXISTS fixed_operation JSONB;
ALTER TABLE executor_runs ADD COLUMN IF NOT EXISTS approval_resume_token_digest TEXT;
ALTER TABLE executor_runs ADD COLUMN IF NOT EXISTS approval_resume_accepted_at TIMESTAMPTZ;
ALTER TABLE executor_runs ADD COLUMN IF NOT EXISTS approval_resume_settled_at TIMESTAMPTZ;
ALTER TABLE executor_runs ADD COLUMN IF NOT EXISTS approval_resume_attempt INTEGER NOT NULL DEFAULT 0;
ALTER TABLE executor_runs ADD COLUMN IF NOT EXISTS approval_next_dispatch_at TIMESTAMPTZ NOT NULL DEFAULT now();
ALTER TABLE executor_runs ADD COLUMN IF NOT EXISTS approval_checked_at TIMESTAMPTZ NOT NULL DEFAULT now();
ALTER TABLE executor_runs ADD COLUMN IF NOT EXISTS approval_cleanup_at TIMESTAMPTZ;
ALTER TABLE executor_runs ADD COLUMN IF NOT EXISTS renewal_call_id TEXT;
ALTER TABLE executor_runs ADD COLUMN IF NOT EXISTS renewal_execution_call_id TEXT;
ALTER TABLE executor_runs ADD COLUMN IF NOT EXISTS renewal_approved_by JSONB;
ALTER TABLE executor_runs ADD COLUMN IF NOT EXISTS approval_decision TEXT;
ALTER TABLE executor_runs ADD COLUMN IF NOT EXISTS approval_decided_by JSONB;
ALTER TABLE executor_runs ADD COLUMN IF NOT EXISTS approval_cancelled_at TIMESTAMPTZ;
-- The completed call's safe public label. It is used only to recreate an
-- already-completed transcript activity after Eve retries the tool result.
ALTER TABLE executor_runs ADD COLUMN IF NOT EXISTS activity JSONB;
ALTER TABLE executor_runs ADD COLUMN IF NOT EXISTS activities JSONB;
ALTER TABLE executor_runs ADD COLUMN IF NOT EXISTS activity_candidates JSONB;
ALTER TABLE executor_runs ADD COLUMN IF NOT EXISTS activity_candidates_extracted_at TIMESTAMPTZ;
ALTER TABLE executor_runs ADD COLUMN IF NOT EXISTS connected_service_failures JSONB;
-- Runtime call evidence must survive replay without being inferred from code or results.
ALTER TABLE executor_runs ADD COLUMN IF NOT EXISTS invocation_summary JSONB;
ALTER TABLE executor_runs ADD COLUMN IF NOT EXISTS source_speaker TEXT;
-- The turn a person was asked in, so their answer settles the run they were
-- asked about. A cancel is an answer, and it has to close the parked run: the
-- alternative is the same question again on the next identical attempt.
ALTER TABLE executor_runs ADD COLUMN IF NOT EXISTS approval_turn_id TEXT;
-- The conversation the question was asked in, alongside the turn. A person
-- answers in one conversation, so it is what settles the parked run when the
-- answer arrives carrying a different turn than the one that asked.
ALTER TABLE executor_runs ADD COLUMN IF NOT EXISTS approval_session_id TEXT;
-- The exact Eve tool call whose card asked the question. This is the durable
-- bridge from an approved card back to the paused executor execution, even when
-- the model reformats its setup program on the retry.
ALTER TABLE executor_runs ADD COLUMN IF NOT EXISTS approval_call_id TEXT;
-- One deadline shared by the parked execution, approval API, and every browser
-- that renders its card. It starts when the pause is recorded and is renewed
-- once, when Eve binds the first visible approval card to that pause.
ALTER TABLE executor_runs ADD COLUMN IF NOT EXISTS approval_expires_at TIMESTAMPTZ;
-- Where the executor run first paused. These fields let a later run call in the
-- same turn find that one setup attempt without adopting an older conversation's
-- pause or another member's work.
ALTER TABLE executor_runs ADD COLUMN IF NOT EXISTS source_turn_id TEXT;
ALTER TABLE executor_runs ADD COLUMN IF NOT EXISTS source_session_id TEXT;
-- A short public service label for connection approval wording. No arguments,
-- credentials, or model code are retained.
ALTER TABLE executor_runs ADD COLUMN IF NOT EXISTS setup_service TEXT;
ALTER TABLE executor_runs ADD COLUMN IF NOT EXISTS setup_generation INTEGER;
ALTER TABLE executor_runs ADD COLUMN IF NOT EXISTS setup_action TEXT;
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'executor_runs_setup_action_check'
      AND conrelid = 'executor_runs'::regclass
  ) THEN
    ALTER TABLE executor_runs ADD CONSTRAINT executor_runs_setup_action_check
      CHECK (setup_action IN ('add','update'));
  END IF;
END $$;
-- The account the paused call was bound to, as a display label, so the
-- approval card can name it after a restart without re-reading the run's
-- parked program.
ALTER TABLE executor_runs ADD COLUMN IF NOT EXISTS paused_account_label TEXT;
-- The call the pause is on, as the executor named it: integration, owner,
-- connection, tool. It is what lets the question a person is shown say
-- which service and which account it is about, instead of naming the tool the
-- model called.
ALTER TABLE executor_runs ADD COLUMN IF NOT EXISTS paused_call TEXT;
-- A bounded display of the paused call's scalar arguments (at most eight
-- fields of 300 characters, credential-named fields left out), so the person
-- approving sees what would be sent. Only the approval card reads it, and it
-- is cleared when the call completes or fails.
ALTER TABLE executor_runs ADD COLUMN IF NOT EXISTS paused_preview JSONB;
-- The verified connection identity (profile and selected account) a paused
-- call ran on, so an approved code program whose held program was lost can be
-- run again with the approval bound to that exact call and account.
ALTER TABLE executor_runs ADD COLUMN IF NOT EXISTS paused_identity TEXT;
ALTER TABLE executor_runs ADD COLUMN IF NOT EXISTS paused_input_digest TEXT;
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'executor_runs_state_check'
      AND conrelid = 'executor_runs'::regclass
      AND pg_get_constraintdef(oid) NOT LIKE '%declined%'
  ) THEN
    ALTER TABLE executor_runs DROP CONSTRAINT executor_runs_state_check;
    ALTER TABLE executor_runs ADD CONSTRAINT executor_runs_state_check
      CHECK (state IN ('in_flight', 'completed', 'awaiting_approval', 'abandoned', 'declined', 'failed'));
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS executor_runs_awaiting
  ON executor_runs (org_id, code_fingerprint, started_at DESC)
  WHERE state = 'awaiting_approval';
CREATE INDEX IF NOT EXISTS executor_runs_awaiting_owner
  ON executor_runs (org_id, owner_key, code_fingerprint, started_at DESC)
  WHERE state = 'awaiting_approval';
CREATE INDEX IF NOT EXISTS executor_runs_asked
  ON executor_runs (org_id, approval_session_id, started_at DESC)
  WHERE state = 'awaiting_approval';
CREATE INDEX IF NOT EXISTS executor_runs_approval_call
  ON executor_runs (org_id, owner_key, approval_session_id, approval_call_id)
  WHERE state = 'awaiting_approval';
CREATE INDEX IF NOT EXISTS executor_runs_source_turn
  ON executor_runs (org_id, source_session_id, source_turn_id, started_at DESC);
CREATE INDEX IF NOT EXISTS executor_runs_send_references
  ON executor_runs USING gin ((invocation_summary->'sendReferences') jsonb_path_ops)
  WHERE invocation_summary ? 'sendReferences';
CREATE INDEX IF NOT EXISTS executor_runs_call
  ON executor_runs (org_id, (regexp_replace(run_key, ':[^:]*$', '')));
CREATE INDEX IF NOT EXISTS executor_runs_declined
  ON executor_runs (org_id, code_fingerprint, settled_at DESC)
  WHERE state = 'declined';

-- Which integrations this workspace has already had its opening block rows
-- written for on its current Executor binding. Connecting something is what
-- triggers them, and the row keeps a later connect on the same binding from
-- writing them a second time, or from writing them again over rows somebody
-- deliberately took off.
CREATE TABLE IF NOT EXISTS executor_guardrails (
  org_id TEXT NOT NULL,
  integration TEXT NOT NULL,
  executor_binding TEXT NOT NULL,
  patterns JSONB NOT NULL,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, integration)
);
ALTER TABLE executor_guardrails ADD COLUMN IF NOT EXISTS executor_binding TEXT;
UPDATE executor_guardrails SET executor_binding = 'legacy' WHERE executor_binding IS NULL;
ALTER TABLE executor_guardrails ALTER COLUMN executor_binding SET NOT NULL;

-- The embedded Executor's saved permissions, in the ask-once model. One row
-- per connector tool decides what it may do on the workspace's shared accounts
-- (owner_scope 'org') or on one member's own accounts ('user'): allow runs it,
-- block refuses it, and a tool with no row asks the person once. member_key is
-- the caller's opaque member digest for user rows and is always empty for org
-- rows, so the primary key enforces one row per decision.
CREATE TABLE IF NOT EXISTS puffle_executor_rules (
  org_id TEXT NOT NULL,
  connector TEXT NOT NULL,
  tool TEXT NOT NULL,
  owner_scope TEXT NOT NULL CHECK (owner_scope IN ('org','user')),
  member_key TEXT NOT NULL DEFAULT '',
  choice TEXT NOT NULL CHECK (choice IN ('allow','ask','block')),
  created_by TEXT,
  updated_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, connector, tool, owner_scope, member_key)
);
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'puffle_executor_rules_member_check'
      AND conrelid = 'puffle_executor_rules'::regclass
  ) THEN
    ALTER TABLE puffle_executor_rules ADD CONSTRAINT puffle_executor_rules_member_check
      CHECK ((owner_scope = 'org' AND member_key = '')
        OR (owner_scope = 'user' AND member_key <> ''));
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS puffle_executor_rules_by_org_connector
  ON puffle_executor_rules (org_id, connector);

-- Allow once on a blocked tool, without changing its rule. A block in a
-- person's chat records the query (the run's code fingerprint) on the account
-- (profile) it was blocked on. Allow once marks the most recent such row
-- granted, and then every call of that tool in that query on that account, and
-- any retry of it, runs for a short time until it finishes. Each account of a
-- query keeps its own answer, and a different query asks again. Rows are the
-- member's own, in that one chat, and short lived. The earlier
-- puffle_executor_once_grants table held only such rows and is dropped.
DROP TABLE IF EXISTS puffle_executor_once_grants;
CREATE TABLE IF NOT EXISTS puffle_executor_once_queries (
  org_id TEXT NOT NULL,
  session_id TEXT NOT NULL CHECK (session_id <> ''),
  member_key TEXT NOT NULL CHECK (member_key <> ''),
  connector TEXT NOT NULL,
  tool TEXT NOT NULL,
  owner_scope TEXT NOT NULL CHECK (owner_scope IN ('org','user')),
  fingerprint TEXT NOT NULL CHECK (fingerprint <> ''),
  profile_id TEXT NOT NULL DEFAULT '',
  granted BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (org_id, session_id, member_key, connector, tool, owner_scope, fingerprint, profile_id)
);

-- Retained ordered v1 permissions, including account names and future wildcards.
-- This metadata remains tenant-private and never enters prompts or receipts.
CREATE TABLE IF NOT EXISTS puffle_executor_migrated_policies (
  org_id TEXT PRIMARY KEY,
  migration_id TEXT NOT NULL,
  source_binding_id TEXT NOT NULL,
  source_snapshot_digest TEXT NOT NULL CHECK (source_snapshot_digest ~ '^[a-f0-9]{64}$'),
  program JSONB NOT NULL,
  imported_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS puffle_executor_fresh_profiles (
  org_id text NOT NULL REFERENCES puffle_executor_migrated_policies(org_id),
  migration_id text NOT NULL,program_digest text NOT NULL CHECK(program_digest ~ '^[a-f0-9]{64}$'),
  app_id text NOT NULL,connector text NOT NULL,subject text NOT NULL,idempotency_key text NOT NULL,request jsonb NOT NULL,
  profile_id text,profile_created_at timestamptz,created_at timestamptz NOT NULL DEFAULT date_trunc('milliseconds',clock_timestamp()),created_by text NOT NULL,
  PRIMARY KEY(org_id,migration_id,app_id,subject,idempotency_key),UNIQUE(org_id,profile_id)
);


-- The GitHub App installations selected for this workspace. An organization
-- can install the app for a personal account and for multiple GitHub orgs.
-- id is an address, not a credential: Vercel Connect keeps the app credential
-- and mints the short-lived token only in the trusted runtime. It is still
-- tenant data, so every read and write carries the verified org id.
CREATE TABLE IF NOT EXISTS github_app_installations (
  org_id TEXT NOT NULL,
  installation_id TEXT NOT NULL CHECK (installation_id ~ '^[A-Za-z0-9_-]{1,160}$'),
  connection_owner TEXT NOT NULL DEFAULT 'org' CHECK (connection_owner IN ('org','user')),
  clerk_user_id TEXT,
  account_label TEXT,
  repository_count INTEGER CHECK (repository_count IS NULL OR repository_count >= 0),
  management_url TEXT,
  status TEXT NOT NULL DEFAULT 'connected' CHECK (status IN ('pending','connected')),
  connected_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, installation_id)
);
ALTER TABLE github_app_installations
  ADD COLUMN IF NOT EXISTS repository_count INTEGER
  CHECK (repository_count IS NULL OR repository_count >= 0);
ALTER TABLE github_app_installations ADD COLUMN IF NOT EXISTS management_url TEXT;
ALTER TABLE github_app_installations
  ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'connected'
  CHECK (status IN ('pending','connected'));
ALTER TABLE github_app_installations
  ADD COLUMN IF NOT EXISTS connection_owner TEXT NOT NULL DEFAULT 'org'
  CHECK (connection_owner IN ('org','user'));
ALTER TABLE github_app_installations ADD COLUMN IF NOT EXISTS clerk_user_id TEXT;
-- Older releases called the audience workspace/personal and required an empty
-- member for workspace rows. Preserve personal ownership while moving to the
-- org/user vocabulary, then retire the conflicting legacy rule. New workspace
-- rows keep the verified member who connected them even though access ignores
-- that member while connection_owner remains org.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM information_schema.columns
     WHERE table_schema = current_schema()
       AND table_name = 'github_app_installations'
       AND column_name = 'connection_scope'
  ) THEN
    UPDATE github_app_installations
       SET connection_owner = CASE
         WHEN connection_scope = 'personal' THEN 'user'
         ELSE 'org'
       END;
    ALTER TABLE github_app_installations DROP COLUMN connection_scope;
  END IF;
END $$;
ALTER TABLE github_app_installations
  DROP CONSTRAINT IF EXISTS github_app_installations_owner_check;
ALTER TABLE github_app_installations
  DROP CONSTRAINT IF EXISTS github_app_installations_audience;
ALTER TABLE github_app_installations ALTER COLUMN clerk_user_id DROP NOT NULL;
UPDATE github_app_installations
   SET clerk_user_id = NULL
 WHERE connection_owner = 'org'
   AND btrim(clerk_user_id) = '';
ALTER TABLE github_app_installations ALTER COLUMN clerk_user_id DROP DEFAULT;
ALTER TABLE github_app_installations ADD CONSTRAINT github_app_installations_audience CHECK (
  (connection_owner='org' AND (clerk_user_id IS NULL OR btrim(clerk_user_id) <> ''))
  OR (connection_owner='user' AND clerk_user_id IS NOT NULL AND btrim(clerk_user_id) <> '')
);
DO $$
DECLARE
  primary_name TEXT;
  primary_definition TEXT;
BEGIN
  SELECT conname, pg_get_constraintdef(oid)
    INTO primary_name, primary_definition
    FROM pg_constraint
   WHERE conrelid = 'github_app_installations'::regclass
     AND contype = 'p';
  IF primary_definition IS DISTINCT FROM 'PRIMARY KEY (org_id, installation_id)' THEN
    IF primary_name IS NOT NULL THEN
      EXECUTE format('ALTER TABLE github_app_installations DROP CONSTRAINT %I', primary_name);
    END IF;
    ALTER TABLE github_app_installations
      ADD CONSTRAINT github_app_installations_pkey PRIMARY KEY (org_id, installation_id);
  END IF;
END $$;

-- A GitHub setup callback is unsigned and its installation_id can be spoofed.
-- These short-lived, one-time rows bind each setup attempt to the verified
-- Puffle workspace and Clerk user. Only a hash of the browser token is stored.
CREATE TABLE IF NOT EXISTS github_connection_states (
  org_id TEXT NOT NULL,
  state_hash TEXT NOT NULL CHECK (state_hash ~ '^[a-f0-9]{64}$'),
  clerk_user_id TEXT NOT NULL,
  connection_owner TEXT NOT NULL DEFAULT 'org' CHECK (connection_owner IN ('org','user')),
  expected_installation_id TEXT CHECK (expected_installation_id IS NULL OR expected_installation_id ~ '^[A-Za-z0-9_-]{1,160}$'),
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, state_hash)
);
ALTER TABLE github_connection_states
  ADD COLUMN IF NOT EXISTS connection_owner TEXT NOT NULL DEFAULT 'org'
  CHECK (connection_owner IN ('org','user'));
ALTER TABLE github_connection_states
  ADD COLUMN IF NOT EXISTS expected_installation_id TEXT
  CHECK (expected_installation_id IS NULL OR expected_installation_id ~ '^[A-Za-z0-9_-]{1,160}$');

ALTER TABLE github_connection_states ADD COLUMN IF NOT EXISTS binding_id TEXT;

-- Provider OAuth returns to Puffle rather than to the tenant executor. These
-- short-lived, one-time rows bind that callback to the verified workspace and
-- Clerk user while keeping the browser-visible state out of storage.
CREATE TABLE IF NOT EXISTS executor_oauth_connection_states (
  org_id TEXT NOT NULL,
  provider_state_hash TEXT NOT NULL CHECK (provider_state_hash ~ '^[a-f0-9]{64}$'),
  clerk_user_id TEXT NOT NULL,
  integration TEXT NOT NULL CHECK (integration ~ '^[A-Za-z0-9_-]{1,64}$'),
  executor_state TEXT NOT NULL,
  connection_name TEXT NOT NULL CHECK (connection_name ~ '^[A-Za-z0-9_-]{1,64}$'),
  connection_owner TEXT NOT NULL CHECK (connection_owner IN ('org', 'user')),
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, provider_state_hash)
);

-- Executor owns credentials and connection state, while this small record keeps
-- the verified workspace member who added a connection. It contains neither a
-- credential nor a provider identity, and lets the console show who teammates
-- can contact about a shared account.
CREATE TABLE IF NOT EXISTS executor_connection_owners (
  org_id TEXT NOT NULL,
  integration TEXT NOT NULL CHECK (integration ~ '^[A-Za-z0-9_-]{1,64}$'),
  connection_owner TEXT NOT NULL CHECK (connection_owner IN ('org', 'user')),
  connection_name TEXT NOT NULL CHECK (connection_name ~ '^[A-Za-z0-9_.-]{1,64}$'),
  clerk_user_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, integration, connection_owner, connection_name)
);
CREATE INDEX IF NOT EXISTS executor_connection_owners_member
  ON executor_connection_owners (org_id, clerk_user_id);

-- Only a verified account save writes a receipt. Ownership updates and
-- completed-request replays must not look like a fresh sign-in.
CREATE TABLE IF NOT EXISTS executor_connection_saves (
  org_id TEXT NOT NULL,
  save_id UUID NOT NULL,
  member_id TEXT NOT NULL,
  service TEXT NOT NULL,
  scope TEXT NOT NULL CHECK (scope IN ('workspace','personal')),
  account_id TEXT NOT NULL,
  saved_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (org_id, save_id)
);
CREATE INDEX IF NOT EXISTS executor_connection_saves_member
  ON executor_connection_saves (org_id, member_id, service, saved_at);

-- An idempotent connect attempt remembers the account connection it created on
-- the embedded Executor. A retry after a lost response reuses that connection:
-- creating a second pending one could submit a duplicate account. The row is
-- claimed with a NULL connection_id before the Executor write so two
-- submissions cannot both create one.
CREATE TABLE IF NOT EXISTS executor_v2_connection_attempts (
  org_id TEXT NOT NULL,
  attempt_key TEXT NOT NULL,
  connection_id TEXT,
  claim TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, attempt_key)
);
ALTER TABLE executor_v2_connection_attempts ALTER COLUMN connection_id DROP NOT NULL;
ALTER TABLE executor_v2_connection_attempts ADD COLUMN IF NOT EXISTS claim TEXT;

-- Routing metadata only. Google tokens remain at Composio; SDK credentials are encrypted separately.
CREATE TABLE IF NOT EXISTS executor_composio_connections (
  org_id TEXT NOT NULL,
  integration TEXT NOT NULL,
  profile_id TEXT NOT NULL,
  subject TEXT NOT NULL,
  remote_user_id TEXT NOT NULL,
  remote_account_id TEXT NOT NULL,
  PRIMARY KEY (org_id, integration, profile_id)
);

-- GitHub connection changes cross Puffle, Executor and GitHub. A renewable
-- lease serializes those remote operations without keeping a postgres
-- transaction or pool connection open while another service answers.
CREATE TABLE IF NOT EXISTS github_connection_leases (
  org_id TEXT PRIMARY KEY,
  lease_token UUID NOT NULL,
  lease_until TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- A key requested in chat is a short-lived, single-use action. The transcript
-- keeps only this opaque attempt id and safe field metadata, while this row
-- remembers whether that exact card is still usable after a browser refresh.
CREATE TABLE IF NOT EXISTS executor_key_connection_attempts (
  org_id TEXT NOT NULL,
  attempt_id UUID NOT NULL,
  call_id_hash TEXT NOT NULL CHECK (call_id_hash ~ '^[a-f0-9]{64}$'),
  clerk_user_id TEXT NOT NULL,
  integration TEXT NOT NULL CHECK (integration ~ '^[A-Za-z0-9_-]{1,64}$'),
  display_name TEXT NOT NULL CHECK (char_length(display_name) BETWEEN 1 AND 120),
  field_names JSONB NOT NULL CHECK (jsonb_typeof(field_names) = 'array'),
  status TEXT NOT NULL CHECK (status IN ('pending', 'preparing', 'saving', 'connected', 'uncertain', 'superseded')),
  connection_owner TEXT CHECK (connection_owner IS NULL OR connection_owner IN ('org', 'user')),
  connection_name TEXT CHECK (connection_name IS NULL OR connection_name ~ '^[A-Za-z0-9_.-]{1,64}$'),
  connection_identity TEXT,
  lease_token UUID,
  lease_until TIMESTAMPTZ,
  account_label TEXT,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, attempt_id),
  UNIQUE (org_id, clerk_user_id, call_id_hash)
);
ALTER TABLE executor_key_connection_attempts ADD COLUMN IF NOT EXISTS connection_owner TEXT;
ALTER TABLE executor_key_connection_attempts ADD COLUMN IF NOT EXISTS connection_name TEXT;
ALTER TABLE executor_key_connection_attempts ADD COLUMN IF NOT EXISTS connection_identity TEXT;
ALTER TABLE executor_key_connection_attempts ADD COLUMN IF NOT EXISTS lease_token UUID;
ALTER TABLE executor_key_connection_attempts ADD COLUMN IF NOT EXISTS lease_until TIMESTAMPTZ;
ALTER TABLE executor_key_connection_attempts DROP CONSTRAINT IF EXISTS executor_key_connection_attempts_status_check;
ALTER TABLE executor_key_connection_attempts ADD CONSTRAINT executor_key_connection_attempts_status_check
  CHECK (status IN ('pending', 'preparing', 'saving', 'connected', 'uncertain', 'superseded'));
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'executor_key_connection_attempts'::regclass
       AND conname = 'executor_key_connection_attempts_connection_owner_check'
  ) THEN
    ALTER TABLE executor_key_connection_attempts
      ADD CONSTRAINT executor_key_connection_attempts_connection_owner_check
      CHECK (connection_owner IS NULL OR connection_owner IN ('org', 'user'));
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'executor_key_connection_attempts'::regclass
       AND conname = 'executor_key_connection_attempts_connection_name_check'
  ) THEN
    ALTER TABLE executor_key_connection_attempts
      ADD CONSTRAINT executor_key_connection_attempts_connection_name_check
      CHECK (connection_name IS NULL OR connection_name ~ '^[A-Za-z0-9_.-]{1,64}$');
  END IF;
END $$;
WITH active AS (
  SELECT org_id, attempt_id,
         row_number() OVER (
           PARTITION BY org_id, clerk_user_id, integration
           ORDER BY updated_at DESC, created_at DESC, attempt_id DESC
         ) AS position
    FROM executor_key_connection_attempts
   WHERE status IN ('pending', 'preparing', 'saving', 'uncertain')
)
UPDATE executor_key_connection_attempts AS attempt
   SET status='superseded', lease_token=NULL, lease_until=NULL, updated_at=now()
  FROM active
 WHERE attempt.org_id=active.org_id AND attempt.attempt_id=active.attempt_id AND active.position > 1;
CREATE UNIQUE INDEX IF NOT EXISTS executor_key_connection_attempts_one_active
  ON executor_key_connection_attempts (org_id, clerk_user_id, integration)
  WHERE status IN ('pending', 'preparing', 'saving', 'uncertain');
CREATE INDEX IF NOT EXISTS executor_key_connection_attempts_expiry
  ON executor_key_connection_attempts (expires_at);
ALTER TABLE executor_oauth_connection_states ADD COLUMN IF NOT EXISTS connection_name TEXT;
DELETE FROM executor_oauth_connection_states WHERE connection_name IS NULL;
ALTER TABLE executor_oauth_connection_states ALTER COLUMN connection_name SET NOT NULL;
ALTER TABLE executor_oauth_connection_states ADD COLUMN IF NOT EXISTS connection_owner TEXT;
UPDATE executor_oauth_connection_states
   SET connection_owner = CASE
     WHEN connection_name LIKE 'member-%'
       OR connection_name ~ '^member[a-f0-9]{24}(a[0-9]+)?$'
     THEN 'user'
     ELSE 'org'
   END
 WHERE connection_owner IS NULL;
ALTER TABLE executor_oauth_connection_states ALTER COLUMN connection_owner SET NOT NULL;
ALTER TABLE executor_oauth_connection_states ADD COLUMN IF NOT EXISTS binding_id TEXT;
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'executor_oauth_connection_states'::regclass
       AND conname = 'executor_oauth_connection_states_connection_name_check'
  ) THEN
    ALTER TABLE executor_oauth_connection_states
      ADD CONSTRAINT executor_oauth_connection_states_connection_name_check
      CHECK (connection_name ~ '^[A-Za-z0-9_-]{1,64}$');
  END IF;
END $$;
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'executor_oauth_connection_states'::regclass
       AND conname = 'executor_oauth_connection_states_connection_owner_check'
  ) THEN
    ALTER TABLE executor_oauth_connection_states
      ADD CONSTRAINT executor_oauth_connection_states_connection_owner_check
      CHECK (connection_owner IN ('org', 'user'));
  END IF;
END $$;

-- A manually supplied provider app is selected only after Executor has prepared
-- a sign-in with it. Failed and overlapping replacements may remain in the
-- credential store for cleanup, but they never become the workspace default.
-- A shared session budget survives new tool calls, route changes and restarts.
-- Only safe outcome codes and hashes live here; no OAuth links or credentials.
CREATE TABLE IF NOT EXISTS executor_connection_recovery (
  org_id TEXT NOT NULL,
  member_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  steps INTEGER NOT NULL DEFAULT 0 CHECK (steps >= 0),
  active_ms BIGINT NOT NULL DEFAULT 0 CHECK (active_ms >= 0),
  consecutive_failures INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, member_id, session_id)
);
CREATE TABLE IF NOT EXISTS executor_connection_steps (
  org_id TEXT NOT NULL,
  member_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  call_hash TEXT NOT NULL,
  operation TEXT NOT NULL CHECK (operation IN ('connect','register','update','discover','browser')),
  service TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  evidence_hash TEXT NOT NULL,
  outcome TEXT,
  lease_token TEXT NOT NULL,
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ,
  PRIMARY KEY (org_id, member_id, session_id, call_hash),
  FOREIGN KEY (org_id, member_id, session_id)
    REFERENCES executor_connection_recovery (org_id, member_id, session_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS executor_connection_steps_attempt
  ON executor_connection_steps (org_id, member_id, session_id, fingerprint, started_at DESC);
ALTER TABLE executor_connection_recovery ADD COLUMN IF NOT EXISTS browser_service TEXT;
ALTER TABLE executor_connection_recovery ADD COLUMN IF NOT EXISTS browser_wait_turn TEXT;
ALTER TABLE executor_connection_recovery ADD COLUMN IF NOT EXISTS generation INTEGER NOT NULL DEFAULT 0;
ALTER TABLE executor_connection_recovery ADD COLUMN IF NOT EXISTS source_turn TEXT;
ALTER TABLE executor_connection_recovery ADD COLUMN IF NOT EXISTS last_turn TEXT;
ALTER TABLE executor_connection_recovery ADD COLUMN IF NOT EXISTS active BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE executor_connection_recovery ADD COLUMN IF NOT EXISTS model_steps INTEGER NOT NULL DEFAULT 0;
ALTER TABLE executor_connection_recovery ADD COLUMN IF NOT EXISTS task_service TEXT;
ALTER TABLE executor_connection_recovery ADD COLUMN IF NOT EXISTS requested_protocol TEXT;
ALTER TABLE executor_connection_recovery ADD COLUMN IF NOT EXISTS completed BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE executor_connection_steps ADD COLUMN IF NOT EXISTS generation INTEGER NOT NULL DEFAULT 0;
ALTER TABLE executor_connection_steps ADD COLUMN IF NOT EXISTS known_accounts TEXT[] NOT NULL DEFAULT '{}';
ALTER TABLE executor_connection_steps ADD COLUMN IF NOT EXISTS account_owner TEXT;
ALTER TABLE executor_connection_steps ADD COLUMN IF NOT EXISTS auth_attempt_kind TEXT;
ALTER TABLE executor_connection_steps ADD COLUMN IF NOT EXISTS auth_attempt_ref TEXT;
ALTER TABLE executor_connection_steps ADD COLUMN IF NOT EXISTS endpoint_hash TEXT;
ALTER TABLE executor_connection_steps ADD COLUMN IF NOT EXISTS definition_hash TEXT;
-- Only runtime catalog read-back supplies this task-scoped alias.
ALTER TABLE executor_connection_steps ADD COLUMN IF NOT EXISTS canonical_service TEXT;
ALTER TABLE executor_connection_steps ADD COLUMN IF NOT EXISTS verified_authentication TEXT;
ALTER TABLE executor_connection_steps ADD COLUMN IF NOT EXISTS verified_authentication_at TIMESTAMPTZ;
ALTER TABLE executor_connection_steps DROP CONSTRAINT IF EXISTS executor_connection_steps_operation_check;
ALTER TABLE executor_connection_steps ADD CONSTRAINT executor_connection_steps_operation_check
  CHECK (operation IN ('connect','register','update','discover','browser'));
ALTER TABLE executor_connection_steps ADD COLUMN IF NOT EXISTS turn_id TEXT;
ALTER TABLE executor_connection_steps ADD COLUMN IF NOT EXISTS turn_ended BOOLEAN NOT NULL DEFAULT FALSE;
-- Retired: parked_turn is no longer written or read; a parked connect call
-- now lives in executor_connection_waits. Kept so older rows stay valid.
ALTER TABLE executor_connection_recovery ADD COLUMN IF NOT EXISTS parked_turn TEXT;
ALTER TABLE executor_oauth_connection_states ADD COLUMN IF NOT EXISTS completion_started BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE executor_oauth_connection_states ADD COLUMN IF NOT EXISTS completion_in_progress BOOLEAN NOT NULL DEFAULT FALSE;
CREATE TABLE IF NOT EXISTS executor_connection_model_steps (
  org_id TEXT NOT NULL, member_id TEXT NOT NULL, session_id TEXT NOT NULL,
  step_hash TEXT NOT NULL, PRIMARY KEY (org_id, member_id, session_id, step_hash),
  FOREIGN KEY (org_id, member_id, session_id)
    REFERENCES executor_connection_recovery (org_id, member_id, session_id) ON DELETE CASCADE
);

-- Retired: the earlier continuation-message resume, replaced by
-- executor_connection_waits. Kept so a serving database never loses a table
-- an older deployment still reads during rollout; nothing writes it now.
CREATE TABLE IF NOT EXISTS executor_connection_resumes (
  org_id TEXT NOT NULL,
  resume_id TEXT NOT NULL,
  member_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  service TEXT NOT NULL,
  step_call_hash TEXT NOT NULL,
  resume_token_digest TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('minted','accepted','superseded','failed')),
  expires_at TIMESTAMPTZ NOT NULL,
  accepted_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, resume_id),
  FOREIGN KEY (org_id, member_id, session_id, step_call_hash)
    REFERENCES executor_connection_steps (org_id, member_id, session_id, call_hash) ON DELETE CASCADE,
  CHECK (status <> 'accepted' OR accepted_at IS NOT NULL)
);
ALTER TABLE executor_connection_resumes ADD COLUMN IF NOT EXISTS parked_run_sequence BIGINT;
ALTER TABLE executor_connection_resumes ADD COLUMN IF NOT EXISTS dispatch_attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE executor_connection_resumes ADD COLUMN IF NOT EXISTS next_dispatch_at TIMESTAMPTZ NOT NULL DEFAULT now();
ALTER TABLE executor_connection_resumes ADD COLUMN IF NOT EXISTS dispatch_lease_id TEXT;
CREATE INDEX IF NOT EXISTS executor_connection_resumes_dispatch_due
  ON executor_connection_resumes (org_id, next_dispatch_at) WHERE status = 'minted';
CREATE UNIQUE INDEX IF NOT EXISTS executor_connection_resumes_accepted_step
  ON executor_connection_resumes (org_id, member_id, session_id, step_call_hash) WHERE status = 'accepted';
CREATE UNIQUE INDEX IF NOT EXISTS executor_connection_resumes_token
  ON executor_connection_resumes (resume_token_digest);
CREATE INDEX IF NOT EXISTS executor_connection_resumes_session
  ON executor_connection_resumes (org_id, session_id, service) WHERE status = 'minted';

-- A connect call parked inside its own turn on eve's native sign-in wait.
-- One row per tool call: the card the person acts on, the eve callback path
-- that wakes exactly that call, and the outcome only verified server code
-- writes. The callback carries no proof; the woken call trusts this row.
CREATE TABLE IF NOT EXISTS executor_connection_waits (
  org_id TEXT NOT NULL,
  wait_id TEXT NOT NULL,
  member_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  call_id TEXT NOT NULL,
  service TEXT NOT NULL,
  card JSONB NOT NULL,
  hook_path TEXT,
  status TEXT NOT NULL CHECK (status IN ('waiting','completed','expired','resolved')),
  account TEXT,
  result JSONB,
  expires_at TIMESTAMPTZ NOT NULL,
  delivered BOOLEAN NOT NULL DEFAULT FALSE,
  dispatch_attempts INTEGER NOT NULL DEFAULT 0,
  next_dispatch_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, wait_id),
  UNIQUE (org_id, session_id, call_id)
);
-- Consecutive 404 answers: eve gives one both before a call has finished
-- parking and after it was withdrawn, so only a run of them ends delivery.
ALTER TABLE executor_connection_waits ADD COLUMN IF NOT EXISTS not_pending_attempts INTEGER NOT NULL DEFAULT 0;
-- The saved account's id (owner.name), when the completing flow knows it.
ALTER TABLE executor_connection_waits ADD COLUMN IF NOT EXISTS account_id TEXT;
CREATE INDEX IF NOT EXISTS executor_connection_waits_open
  ON executor_connection_waits (org_id, member_id, service) WHERE status = 'waiting';
-- Only finished waits are ever delivered, so open ones stay out of this index;
-- open ones are found by their deadline instead.
DROP INDEX IF EXISTS executor_connection_waits_due;
CREATE INDEX IF NOT EXISTS executor_connection_waits_undelivered
  ON executor_connection_waits (org_id, next_dispatch_at)
  WHERE status IN ('completed','expired') AND NOT delivered;
CREATE INDEX IF NOT EXISTS executor_connection_waits_deadline
  ON executor_connection_waits (org_id, expires_at) WHERE status = 'waiting';
CREATE INDEX IF NOT EXISTS executor_connection_waits_age
  ON executor_connection_waits (org_id, created_at);

-- Route discovery evidence is scoped to one member, session and recovery generation.
CREATE TABLE IF NOT EXISTS executor_connection_routes (
  org_id TEXT NOT NULL, member_id TEXT NOT NULL, session_id TEXT NOT NULL,
  service TEXT NOT NULL, generation INTEGER NOT NULL,
  route TEXT NOT NULL CHECK (route IN ('mcp','api')),
  status TEXT NOT NULL CHECK (status IN ('available','setup_required','not_found','check_failed')),
  authentication TEXT NOT NULL, blocker TEXT,
  source_hash TEXT NOT NULL, evidence_hash TEXT NOT NULL, endpoint_hash TEXT, registration_fingerprint TEXT,
  checked_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id,member_id,session_id,service,generation,route),
  FOREIGN KEY (org_id,member_id,session_id) REFERENCES executor_connection_recovery (org_id,member_id,session_id) ON DELETE CASCADE
);

ALTER TABLE executor_connection_routes ADD COLUMN IF NOT EXISTS registration_fingerprint TEXT;
-- Distinct failed documentation checks. One failure is unfinished discovery;
-- a failed retry with fresh evidence finishes the route for website fallback.
ALTER TABLE executor_connection_routes ADD COLUMN IF NOT EXISTS failed_checks INTEGER NOT NULL DEFAULT 0;
ALTER TABLE executor_connection_routes ADD COLUMN IF NOT EXISTS failure_hash TEXT;

-- Prevent simultaneous chat/marketplace registrations under different slugs.
-- An uncertain write is never made eligible again merely because time passed.
CREATE TABLE IF NOT EXISTS executor_definition_claims (
  org_id TEXT NOT NULL, endpoint_hash TEXT NOT NULL, claim_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, endpoint_hash)
);

-- One durable app-side attempt per Executor binding, canonical OpenAPI
-- connector and exact target source. A possible write is never retried. A
-- different verified target may follow only after the previous target settled.
CREATE TABLE IF NOT EXISTS executor_definition_updates (
  org_id TEXT NOT NULL,
  executor_binding TEXT NOT NULL,
  canonical_service TEXT NOT NULL,
  target_hash TEXT NOT NULL,
  target_digest TEXT NOT NULL,
  call_hash TEXT NOT NULL,
  member_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('applying','completed','outcome_unknown','rejected','definition_missing')),
  target_revision TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, executor_binding, canonical_service, target_hash)
);
CREATE INDEX IF NOT EXISTS executor_definition_updates_connector
  ON executor_definition_updates (org_id, executor_binding, canonical_service, updated_at DESC);

CREATE TABLE IF NOT EXISTS executor_connection_documentation (
  org_id TEXT NOT NULL, member_id TEXT NOT NULL, session_id TEXT NOT NULL,
  endpoint_hash TEXT NOT NULL, source_hash TEXT NOT NULL, content_hash TEXT NOT NULL,
  observed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, member_id, session_id, endpoint_hash),
  FOREIGN KEY (org_id, member_id, session_id)
    REFERENCES executor_connection_recovery (org_id, member_id, session_id) ON DELETE CASCADE
);

-- A person's explicit, runtime-confirmed choice of a connector's documented
-- API-key method. Durable beyond one chat so a bare reconnect does not return
-- to a sign-in method the person already declined. Holds no credential and
-- cannot widen scope: it only selects among methods the connector exposes.
CREATE TABLE IF NOT EXISTS executor_connection_method_preferences (
  org_id TEXT NOT NULL,
  owner_id TEXT NOT NULL CHECK (owner_id <> '' AND length(owner_id) <= 512),
  service TEXT NOT NULL CHECK (service ~ '^[a-z0-9][a-z0-9_-]{0,63}$'),
  authentication TEXT NOT NULL CHECK (authentication IN ('api_key')),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, owner_id, service)
);

CREATE TABLE IF NOT EXISTS executor_oauth_app_clients (
  org_id TEXT NOT NULL,
  integration TEXT NOT NULL CHECK (integration ~ '^[A-Za-z0-9_-]{1,64}$'),
  callback_client_slug TEXT NOT NULL CHECK (callback_client_slug ~ '^[A-Za-z0-9_-]{1,64}$'),
  active_client_slug TEXT NOT NULL CHECK (active_client_slug ~ '^[A-Za-z0-9_-]{1,64}$'),
  revision BIGINT NOT NULL CHECK (revision BETWEEN 1 AND 9999999999),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, integration, callback_client_slug)
);

-- One OAuth app a workspace supplied for a provider whose registration lets
-- members share it, such as Slack. The 'active' entry is a client that has
-- completed a sign-in; 'attempt:<connection>' entries stage the client a
-- pending sign-in used, so completion can promote or retire it. The secret is
-- sealed under the deployment config key, like org_env_variables.
CREATE TABLE IF NOT EXISTS executor_workspace_oauth_apps (
  org_id TEXT NOT NULL,
  integration TEXT NOT NULL CHECK (integration ~ '^[A-Za-z0-9_-]{1,64}$'),
  entry TEXT NOT NULL CHECK (entry = 'active' OR entry ~ '^attempt:[A-Za-z0-9_-]{1,128}$'),
  client_id TEXT NOT NULL CHECK (length(client_id) BETWEEN 1 AND 512),
  sealed_client_secret TEXT NOT NULL,
  saved_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, integration, entry)
);

CREATE TABLE IF NOT EXISTS org_instructions (
  org_id TEXT PRIMARY KEY,
  markdown TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE org_instructions ADD COLUMN IF NOT EXISTS revision INTEGER NOT NULL DEFAULT 1;

CREATE TABLE IF NOT EXISTS org_skills (
  org_id TEXT NOT NULL,
  slug TEXT NOT NULL,
  description TEXT NOT NULL,
  markdown TEXT NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT true,
  revision INTEGER NOT NULL DEFAULT 1,
  deleted BOOLEAN NOT NULL DEFAULT false,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, slug)
);

ALTER TABLE org_skills ADD COLUMN IF NOT EXISTS revision INTEGER NOT NULL DEFAULT 1;
ALTER TABLE org_skills ADD COLUMN IF NOT EXISTS deleted BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS org_skill_sources (
  org_id TEXT NOT NULL,
  slug TEXT NOT NULL,
  skill_revision INTEGER NOT NULL,
  source JSONB NOT NULL,
  PRIMARY KEY (org_id, slug, skill_revision),
  FOREIGN KEY (org_id, slug) REFERENCES org_skills(org_id, slug) ON UPDATE CASCADE ON DELETE CASCADE
);

-- Durable runtime accounting survives worker changes and workflow resumption.
-- Store only fingerprints and token estimates, never copied skill bodies.
CREATE TABLE IF NOT EXISTS org_loaded_skill_bodies (
  org_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  slug TEXT NOT NULL,
  body_hash TEXT NOT NULL,
  tokens INTEGER NOT NULL CHECK (tokens > 0),
  PRIMARY KEY (org_id, session_id, slug, body_hash)
);

-- A fixed-size accounting total remains when retired chats prune body records.
-- Never expire this total while Eve can still replay the conversation.
CREATE TABLE IF NOT EXISTS org_loaded_skill_totals (
  org_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  tokens INTEGER NOT NULL CHECK (tokens >= 0),
  slugs JSONB NOT NULL DEFAULT '[]'::jsonb,
  body_keys JSONB NOT NULL DEFAULT '[]'::jsonb,
  PRIMARY KEY (org_id, session_id)
);
ALTER TABLE org_loaded_skill_totals ADD COLUMN IF NOT EXISTS body_keys JSONB NOT NULL DEFAULT '[]'::jsonb;

CREATE TABLE IF NOT EXISTS org_skill_setups (
  org_id TEXT NOT NULL,
  slug TEXT NOT NULL,
  skill_revision INTEGER NOT NULL,
  configuration JSONB NOT NULL,
  fingerprint TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, slug),
  FOREIGN KEY (org_id, slug) REFERENCES org_skills(org_id, slug) ON UPDATE CASCADE ON DELETE CASCADE
);

-- Drafts are inert until a verified manager publishes setup and providers.
CREATE TABLE IF NOT EXISTS org_skill_proposals (
  org_id TEXT NOT NULL,
  slug TEXT NOT NULL,
  skill_revision INTEGER NOT NULL,
  proposal_id TEXT NOT NULL,
  source JSONB NOT NULL,
  configuration JSONB NOT NULL,
  provider_definitions JSONB NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending', 'approved')),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, slug),
  FOREIGN KEY (org_id, slug) REFERENCES org_skills(org_id, slug) ON UPDATE CASCADE ON DELETE CASCADE
);

-- One durable row per declared provider of a skill revision: the structured
-- definition a manager's configure saved, how far its bounded preparation job
-- got, and why the last attempt stopped. Connection state and runtime
-- verification live elsewhere; a ready form here never implies an account.
CREATE TABLE IF NOT EXISTS org_skill_providers (
  org_id TEXT NOT NULL,
  slug TEXT NOT NULL,
  skill_revision INTEGER NOT NULL,
  integration TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('unprepared', 'preparing', 'ready', 'failed', 'unsupported')),
  definition JSONB,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_code TEXT,
  last_message TEXT,
  canonical_integration TEXT,
  -- Plain-HTTP providers whose definition is a single documented apiKey method
  -- carry their verified endpoint and key placements here instead of an
  -- executor connector: the key form and the runtime attach read this row.
  keyed JSONB,
  -- The stored key, sealed; never selected into a status or receipt projection.
  credential TEXT,
  credential_saved_at TIMESTAMPTZ,
  started_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, slug, skill_revision, integration),
  FOREIGN KEY (org_id, slug) REFERENCES org_skills(org_id, slug) ON UPDATE CASCADE ON DELETE CASCADE
);
ALTER TABLE org_skill_providers ADD COLUMN IF NOT EXISTS keyed JSONB;
ALTER TABLE org_skill_providers ADD COLUMN IF NOT EXISTS credential TEXT;
ALTER TABLE org_skill_providers ADD COLUMN IF NOT EXISTS credential_saved_at TIMESTAMPTZ;
ALTER TABLE org_skill_providers ADD COLUMN IF NOT EXISTS operation_grants JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE org_skill_providers ADD COLUMN IF NOT EXISTS permission_revision INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS org_skill_setup_checks (
  org_id TEXT NOT NULL,
  slug TEXT NOT NULL,
  member_id TEXT NOT NULL,
  skill_revision INTEGER NOT NULL,
  setup_fingerprint TEXT NOT NULL,
  run_key TEXT NOT NULL,
  verified_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, slug, member_id),
  FOREIGN KEY (org_id, slug) REFERENCES org_skills(org_id, slug) ON UPDATE CASCADE ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS org_skill_runs (
  org_id TEXT NOT NULL,
  run_key TEXT NOT NULL,
  session_id TEXT NOT NULL,
  member_id TEXT NOT NULL,
  slug TEXT NOT NULL,
  skill_revision INTEGER NOT NULL,
  fingerprint TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('running', 'completed', 'failed', 'interrupted')),
  computer_session_id TEXT NOT NULL,
  result JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, run_key)
);
ALTER TABLE org_skill_runs ADD COLUMN IF NOT EXISTS request JSONB;

CREATE TABLE IF NOT EXISTS org_config_history (
  id BIGSERIAL PRIMARY KEY,
  org_id TEXT NOT NULL,
  config_kind TEXT NOT NULL,
  skill_slug TEXT,
  action TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  previous_revision INTEGER,
  snapshot JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS org_config_history_org_kind_slug
  ON org_config_history (org_id, config_kind, skill_slug, created_at);

-- Named environment variables a workspace keeps for its agent. The value is
-- sealed and write-only: no read path selects it into a response. An
-- organization variable has no owner; a personal one belongs to the member
-- who saved it and is listed to nobody else.
CREATE TABLE IF NOT EXISTS org_env_variables (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  scope TEXT NOT NULL CHECK (scope IN ('organization', 'personal')),
  owner_id TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL,
  sealed_value TEXT NOT NULL,
  created_by TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((scope = 'organization') = (owner_id = ''))
);

CREATE UNIQUE INDEX IF NOT EXISTS org_env_variables_name
  ON org_env_variables (org_id, scope, owner_id, name);
-- The one HTTPS host the runtime may send this value to. Empty means stored
-- only: the agent cannot use the variable at all.
ALTER TABLE org_env_variables ADD COLUMN IF NOT EXISTS allowed_host TEXT NOT NULL DEFAULT '';
-- A short label the person reads to tell two logins for one site apart, such
-- as "Password for acme.com". Never a value.
ALTER TABLE org_env_variables ADD COLUMN IF NOT EXISTS note TEXT NOT NULL DEFAULT '';
-- Whether commands on the session computer get this variable in their
-- environment. Off unless a person turns it on: once on, the value is inside
-- the computer, where the agent and any code it runs can read it.
ALTER TABLE org_env_variables ADD COLUMN IF NOT EXISTS on_computer BOOLEAN NOT NULL DEFAULT false;

-- Every value a session's computer commands were given, sealed. A value
-- switched off, replaced or deleted since may still sit in a file a command
-- wrote, so it stays hidden from that session's output on every runtime
-- instance, not only the one that gave it. used_at moves each time the session
-- uses its computer environment, and a row is dropped only once that
-- session's computer, and so its files, must be gone.
CREATE TABLE IF NOT EXISTS computer_env_given_values (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  sealed_value TEXT NOT NULL,
  given_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE computer_env_given_values ADD COLUMN IF NOT EXISTS used_at TIMESTAMPTZ NOT NULL DEFAULT now();

CREATE INDEX IF NOT EXISTS computer_env_given_values_session
  ON computer_env_given_values (org_id, session_id);

-- A saved website login the site turned away. While a row is fresh, a run does
-- not try that login again, so a wrong password cannot lock an account by being
-- retried on every scheduled run. Saving a new value for the host clears it.
-- owner_id is the member for a personal login and '' for the organization's.
CREATE TABLE IF NOT EXISTS saved_login_rejections (
  org_id TEXT NOT NULL,
  owner_id TEXT NOT NULL DEFAULT '',
  host TEXT NOT NULL,
  rejected_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, owner_id, host)
);

-- A website login typed into the sign-in card with "Save for future sessions",
-- held sealed until the website confirms the account. A mistyped password must
-- never replace a working saved login, so nothing is written to the person's
-- variables before that. One row per chat, member and host; it expires.
CREATE TABLE IF NOT EXISTS pending_login_saves (
  org_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  member_id TEXT NOT NULL,
  host TEXT NOT NULL,
  scope TEXT NOT NULL,
  sealed_email TEXT,
  sealed_password TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, session_id, member_id, host)
);

-- What a first-party tool call is waiting on a person for, in the words its
-- approval card shows: the account, the act and the details such as a
-- message's recipient and text. Kept a day, never a credential.
CREATE TABLE IF NOT EXISTS tool_approval_cards (
  org_id TEXT NOT NULL,
  member_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  call_id TEXT NOT NULL,
  service TEXT NOT NULL,
  account TEXT,
  action TEXT NOT NULL,
  details JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, session_id, call_id)
);
-- The exact thing the card was approved for, such as the linked account a
-- send or unlink acts on. Checked when the call runs; never shown.
ALTER TABLE tool_approval_cards ADD COLUMN IF NOT EXISTS subject TEXT;

-- What a write sent with environment variables is waiting on a person for,
-- so the approval card can say it in words. Never a value.
CREATE TABLE IF NOT EXISTS env_variable_request_approvals (
  org_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  call_id TEXT NOT NULL,
  method TEXT NOT NULL,
  host TEXT NOT NULL,
  variables TEXT[] NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, session_id, call_id)
);
ALTER TABLE env_variable_request_approvals ADD COLUMN IF NOT EXISTS member_id TEXT NOT NULL DEFAULT '';
ALTER TABLE env_variable_request_approvals ADD COLUMN IF NOT EXISTS path TEXT NOT NULL DEFAULT '';
ALTER TABLE env_variable_request_approvals ADD COLUMN IF NOT EXISTS summary TEXT NOT NULL DEFAULT '';
-- '' until the write is sent, 'sending' once it is claimed, 'sent' when it settled.
-- A retry after a crash sees a claimed write and never sends it twice.
ALTER TABLE env_variable_request_approvals ADD COLUMN IF NOT EXISTS send_state TEXT NOT NULL DEFAULT '';

-- One row per approved git push tool call. The commit is fixed when the push
-- is claimed, so a retry after a crash replays the saved result or reports an
-- unknown outcome, and never reads the checkout again or pushes twice.
-- state: 'sending' once claimed, 'sent' with the result once git finished.
-- A started push is never released, because GitHub may have accepted it.
CREATE TABLE IF NOT EXISTS github_git_pushes (
  org_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  call_id TEXT NOT NULL,
  repository TEXT NOT NULL,
  branch TEXT NOT NULL,
  commit_sha TEXT NOT NULL,
  state TEXT NOT NULL,
  result JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, session_id, call_id)
);

-- A secret Puffle asked a person for through the chat's secure card. Only the
-- field names and what they are for live here; the values go straight from
-- the card into org_env_variables and never pass through the model.
CREATE TABLE IF NOT EXISTS env_variable_secret_requests (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  member_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  call_id TEXT NOT NULL,
  purpose TEXT NOT NULL,
  host TEXT NOT NULL DEFAULT '',
  fields JSONB NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'saved')),
  saved_scope TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  saved_at TIMESTAMPTZ
);

CREATE UNIQUE INDEX IF NOT EXISTS env_variable_secret_requests_call
  ON env_variable_secret_requests (org_id, session_id, call_id);

CREATE TABLE IF NOT EXISTS model_usage (
  id BIGSERIAL PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  route TEXT NOT NULL,
  model TEXT NOT NULL,
  input_tokens INTEGER,
  output_tokens INTEGER,
  outcome TEXT NOT NULL,
  latency_ms INTEGER NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS model_usage_by_tenant_created ON model_usage (tenant_id, created_at DESC);

-- Console-only per-member inference usage. This is deliberately separate from
-- the generic model_usage diagnostics table: billing needs the verified human,
-- the durable chat identity, cache tokens, and the amount Puffle measured for
-- this exact model call.
CREATE TABLE IF NOT EXISTS console_model_usage (
  org_id TEXT NOT NULL,
  action_id TEXT NOT NULL,
  clerk_user_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  model TEXT NOT NULL,
  input_tokens INTEGER,
  cached_input_tokens INTEGER,
  output_tokens INTEGER,
  cost_amount NUMERIC(24, 0) CHECK (cost_amount >= 0),
  cost_status TEXT NOT NULL DEFAULT 'measured' CHECK (cost_status IN ('measured', 'not_billed')),
  outcome TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, action_id),
  CHECK (input_tokens IS NULL OR input_tokens >= 0),
  CHECK (cached_input_tokens IS NULL OR cached_input_tokens >= 0),
  CHECK (output_tokens IS NULL OR output_tokens >= 0)
);
ALTER TABLE console_model_usage ALTER COLUMN cost_amount DROP NOT NULL;
ALTER TABLE console_model_usage ADD COLUMN IF NOT EXISTS cost_status TEXT NOT NULL DEFAULT 'measured';
ALTER TABLE console_model_usage DROP CONSTRAINT IF EXISTS console_model_usage_cost_status_check;
ALTER TABLE console_model_usage ADD CONSTRAINT console_model_usage_cost_status_check
  CHECK (cost_status IN ('measured', 'not_billed'));
CREATE INDEX IF NOT EXISTS console_model_usage_by_org_member_created
  ON console_model_usage (org_id, clerk_user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS console_model_usage_by_org_created
  ON console_model_usage (org_id, created_at DESC);

CREATE TABLE IF NOT EXISTS automations (
  org_id TEXT NOT NULL,
  automation_id TEXT NOT NULL,
  inference_principal_id TEXT,
  inference_clerk_organization_id TEXT,
  source_session_id TEXT,
  slug TEXT NOT NULL,
  name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','active','paused','archived')),
  active_revision_id TEXT,
  draft_revision_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, automation_id),
  UNIQUE (org_id, slug)
);
ALTER TABLE automations ADD COLUMN IF NOT EXISTS source_session_id TEXT;
ALTER TABLE automations ADD COLUMN IF NOT EXISTS inference_principal_id TEXT;
ALTER TABLE automations ADD COLUMN IF NOT EXISTS inference_clerk_organization_id TEXT;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'automations_source_chat_fk') THEN
    ALTER TABLE automations ADD CONSTRAINT automations_source_chat_fk
      FOREIGN KEY (org_id, source_session_id) REFERENCES console_chats (org_id, session_id) NOT VALID;
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS automations_by_source_session
  ON automations (org_id, source_session_id) WHERE source_session_id IS NOT NULL;

-- A goal keeps its immutable source chat separate from its current execution
-- binding so a resumed goal can fence old-session events during rollover.
CREATE TABLE IF NOT EXISTS console_chat_goals (
  org_id TEXT NOT NULL,
  goal_id TEXT NOT NULL,
  source_session_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  session_generation BIGINT NOT NULL DEFAULT 0 CHECK (session_generation >= 0),
  owner_clerk_user_id TEXT NOT NULL,
  owner_clerk_organization_id TEXT NOT NULL,
  objective TEXT NOT NULL CHECK (length(objective) BETWEEN 1 AND 8000),
  success_criteria TEXT NOT NULL CHECK (length(success_criteria) BETWEEN 1 AND 16000),
  lifecycle_status TEXT NOT NULL CHECK (lifecycle_status IN ('active', 'paused', 'completed', 'stopped')),
  pause_reason TEXT CHECK (pause_reason IN (
    'input_required', 'approval_required', 'authorization_required', 'model_changed',
    'codex_unavailable', 'billing_paused', 'turn_failed', 'turn_cancelled',
    'session_terminal', 'dispatch_ambiguous', 'evaluation_uncertain', 'owner_input_required',
    'owner_paused', 'rollout_disabled', 'limit_reached', 'goal_blocked'
  )),
  blocked_evidence TEXT CHECK (blocked_evidence IS NULL OR length(blocked_evidence) <= 8000),
  blocked_at TIMESTAMPTZ,
  completion_evidence TEXT CHECK (completion_evidence IS NULL OR length(completion_evidence) <= 8000),
  completed_at TIMESTAMPTZ,
  last_evaluation_reason TEXT CHECK (last_evaluation_reason IS NULL OR length(last_evaluation_reason) <= 2000),
  last_evaluated_at TIMESTAMPTZ,
  kickoff_turn_id TEXT,
  kickoff_event_id TEXT,
  kickoff_retired_at TIMESTAMPTZ,
  current_budget_epoch TEXT NOT NULL DEFAULT '0',
  state_version BIGINT NOT NULL DEFAULT 1 CHECK (state_version > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, goal_id),
  FOREIGN KEY (org_id, session_id) REFERENCES console_chats (org_id, session_id) ON DELETE RESTRICT,
  CHECK ((lifecycle_status = 'paused' AND pause_reason IS NOT NULL)
      OR (lifecycle_status <> 'paused' AND pause_reason IS NULL))
);
ALTER TABLE console_chat_goals ADD COLUMN IF NOT EXISTS kickoff_retired_at TIMESTAMPTZ;
ALTER TABLE console_chat_goals DROP CONSTRAINT IF EXISTS console_chat_goals_pause_reason_check;
ALTER TABLE console_chat_goals ADD CONSTRAINT console_chat_goals_pause_reason_check CHECK (pause_reason IS NULL OR pause_reason IN (
  'input_required', 'approval_required', 'authorization_required', 'model_changed',
  'codex_unavailable', 'billing_paused', 'turn_failed', 'turn_cancelled',
  'session_terminal', 'dispatch_ambiguous', 'evaluation_uncertain', 'owner_input_required',
  'owner_paused', 'rollout_disabled', 'limit_reached', 'goal_blocked'
));
ALTER TABLE console_chat_goals ADD COLUMN IF NOT EXISTS last_evaluation_reason TEXT CHECK (last_evaluation_reason IS NULL OR length(last_evaluation_reason) <= 2000);
ALTER TABLE console_chat_goals ADD COLUMN IF NOT EXISTS last_evaluated_at TIMESTAMPTZ;
-- Source session is immutable lineage, not a live chat reference. Rollover
-- deletes the retired chat after rebinding the current execution session.
DO $$ DECLARE constraint_name text;
BEGIN
  SELECT conname INTO constraint_name
    FROM pg_constraint
   WHERE conrelid = 'console_chat_goals'::regclass
     AND confrelid = 'console_chats'::regclass
     AND contype = 'f'
     AND pg_get_constraintdef(oid) LIKE '%source_session_id%';
  IF constraint_name IS NOT NULL THEN
    EXECUTE format('ALTER TABLE console_chat_goals DROP CONSTRAINT %I', constraint_name);
  END IF;
END $$;
DROP INDEX IF EXISTS console_chat_goals_kickoff_id;
ALTER TABLE console_chat_goals DROP COLUMN IF EXISTS kickoff_id;
CREATE UNIQUE INDEX IF NOT EXISTS console_chat_goals_one_active_slot
  ON console_chat_goals (org_id, session_id)
  WHERE lifecycle_status IN ('active', 'paused');
CREATE INDEX IF NOT EXISTS console_chat_goals_by_source_session
  ON console_chat_goals (org_id, source_session_id);
CREATE INDEX IF NOT EXISTS console_chat_goals_by_member
  ON console_chat_goals (org_id, owner_clerk_user_id, lifecycle_status);
-- Eve turn ids restart at turn_0 for every new session, so a bare turn id is
-- not an organization-wide identity. kickoff_event_id includes the session.
DROP INDEX IF EXISTS console_chat_goals_kickoff_turn;
CREATE UNIQUE INDEX IF NOT EXISTS console_chat_goals_kickoff_event
  ON console_chat_goals (org_id, kickoff_event_id)
  WHERE kickoff_event_id IS NOT NULL;

CREATE OR REPLACE FUNCTION prevent_console_chat_goal_source_session_mutation()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.source_session_id IS DISTINCT FROM OLD.source_session_id THEN
    RAISE EXCEPTION 'console chat goal source session is immutable';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS console_chat_goals_source_session_immutable ON console_chat_goals;
CREATE TRIGGER console_chat_goals_source_session_immutable
  BEFORE UPDATE ON console_chat_goals
  FOR EACH ROW EXECUTE FUNCTION prevent_console_chat_goal_source_session_mutation();

-- A window represents one budget epoch. It remains mutable only while open;
-- acceptance advances its count by exactly one, and the limit closes it.
CREATE TABLE IF NOT EXISTS console_chat_goal_budget_windows (
  org_id TEXT NOT NULL,
  goal_id TEXT NOT NULL,
  budget_epoch TEXT NOT NULL,
  turn_limit INTEGER NOT NULL DEFAULT 10 CHECK (turn_limit = 10),
  accepted_count INTEGER NOT NULL DEFAULT 0 CHECK (accepted_count >= 0),
  opened_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  closed_at TIMESTAMPTZ,
  PRIMARY KEY (org_id, goal_id, budget_epoch),
  FOREIGN KEY (org_id, goal_id) REFERENCES console_chat_goals (org_id, goal_id) ON DELETE RESTRICT,
  CHECK (accepted_count <= turn_limit),
  CHECK ((closed_at IS NULL AND accepted_count < turn_limit) OR (closed_at IS NOT NULL AND accepted_count = turn_limit))
);

CREATE OR REPLACE FUNCTION prevent_console_chat_goal_budget_window_mutation()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' OR OLD.closed_at IS NOT NULL THEN
    RAISE EXCEPTION 'console chat goal budget windows are immutable';
  END IF;
  IF NEW.org_id IS DISTINCT FROM OLD.org_id
      OR NEW.goal_id IS DISTINCT FROM OLD.goal_id
      OR NEW.budget_epoch IS DISTINCT FROM OLD.budget_epoch
      OR NEW.turn_limit IS DISTINCT FROM OLD.turn_limit
      OR NEW.opened_at IS DISTINCT FROM OLD.opened_at
      OR NEW.accepted_count <> OLD.accepted_count + 1
      OR (NEW.accepted_count < NEW.turn_limit AND NEW.closed_at IS NOT NULL)
      OR (NEW.accepted_count = NEW.turn_limit AND NEW.closed_at IS NULL) THEN
    RAISE EXCEPTION 'console chat goal budget windows accept exactly one turn while open';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS console_chat_goal_budget_windows_immutable ON console_chat_goal_budget_windows;
CREATE TRIGGER console_chat_goal_budget_windows_immutable
  BEFORE UPDATE OR DELETE ON console_chat_goal_budget_windows
  FOR EACH ROW EXECUTE FUNCTION prevent_console_chat_goal_budget_window_mutation();

-- Dispatches are a durable outbox. Sending is a one-way boundary: an expired
-- send lease becomes ambiguous, never eligible for an automatic resend.
CREATE TABLE IF NOT EXISTS console_chat_goal_dispatches (
  org_id TEXT NOT NULL,
  dispatch_id TEXT NOT NULL,
  goal_id TEXT NOT NULL,
  budget_epoch TEXT NOT NULL,
  ordinal BIGINT NOT NULL CHECK (ordinal >= 0),
  kind TEXT NOT NULL DEFAULT 'continuation' CHECK (kind IN ('kickoff', 'continuation')),
  expected_message_digest TEXT,
  session_id TEXT NOT NULL,
  session_generation BIGINT NOT NULL CHECK (session_generation >= 0),
  goal_state_version BIGINT NOT NULL CHECK (goal_state_version > 0),
  status TEXT NOT NULL CHECK (status IN ('reserved', 'sending', 'accepted', 'settled', 'failed', 'ambiguous')),
  state_version BIGINT NOT NULL DEFAULT 1 CHECK (state_version > 0),
  reservation_token_digest TEXT NOT NULL,
  lease_token_digest TEXT,
  lease_until TIMESTAMPTZ,
  settlement_token_digest TEXT,
  claimed_at TIMESTAMPTZ,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  eve_turn_id TEXT,
  accepted_event_id TEXT,
  accepted_at TIMESTAMPTZ,
  settled_at TIMESTAMPTZ,
  last_error_code TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, dispatch_id),
  UNIQUE (org_id, goal_id, budget_epoch, ordinal),
  FOREIGN KEY (org_id, goal_id) REFERENCES console_chat_goals (org_id, goal_id) ON DELETE RESTRICT,
  FOREIGN KEY (org_id, goal_id, budget_epoch)
    REFERENCES console_chat_goal_budget_windows (org_id, goal_id, budget_epoch) ON DELETE RESTRICT,
  CHECK ((lease_token_digest IS NULL) = (lease_until IS NULL)),
  CHECK (status <> 'accepted' OR accepted_at IS NOT NULL),
  CHECK ((accepted_at IS NULL) OR (eve_turn_id IS NOT NULL AND accepted_event_id IS NOT NULL)),
  CHECK ((status IN ('settled', 'failed', 'ambiguous') AND settled_at IS NOT NULL)
      OR (status NOT IN ('settled', 'failed', 'ambiguous') AND settled_at IS NULL))
);
ALTER TABLE console_chat_goal_dispatches ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'continuation' CHECK (kind IN ('kickoff', 'continuation'));
ALTER TABLE console_chat_goal_dispatches ADD COLUMN IF NOT EXISTS expected_message_digest TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS console_chat_goal_dispatches_one_kickoff
  ON console_chat_goal_dispatches (org_id, goal_id) WHERE kind = 'kickoff';
CREATE INDEX IF NOT EXISTS console_chat_goal_dispatches_by_goal
  ON console_chat_goal_dispatches (org_id, goal_id, created_at);
CREATE INDEX IF NOT EXISTS console_chat_goal_dispatches_by_status
  ON console_chat_goal_dispatches (org_id, status, lease_until);
CREATE UNIQUE INDEX IF NOT EXISTS console_chat_goal_dispatches_one_nonterminal_epoch
  ON console_chat_goal_dispatches (org_id, goal_id, budget_epoch)
  WHERE status IN ('reserved', 'sending', 'accepted');
CREATE UNIQUE INDEX IF NOT EXISTS console_chat_goal_dispatches_accepted_event
  ON console_chat_goal_dispatches (org_id, accepted_event_id)
  WHERE accepted_event_id IS NOT NULL;
-- Eve turn ids start again at turn_0 for every session, so they can only fence
-- a dispatch within that session.
DROP INDEX IF EXISTS console_chat_goal_dispatches_eve_turn;
CREATE UNIQUE INDEX IF NOT EXISTS console_chat_goal_dispatches_eve_turn
  ON console_chat_goal_dispatches (org_id, session_id, eve_turn_id)
  WHERE eve_turn_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS console_chat_goal_dispatches_by_session_event
  ON console_chat_goal_dispatches (org_id, session_id, eve_turn_id, accepted_event_id)
  WHERE status IN ('reserved', 'sending', 'accepted');

-- The Goal lifecycle hook acknowledges durable Eve delivery only after this
-- inbox row exists. Processing is independently leased and therefore survives
-- process restarts and local queue pressure.
CREATE TABLE IF NOT EXISTS console_chat_goal_lifecycle_events (
  org_id TEXT NOT NULL,
  eve_event_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  event_sequence BIGINT,
  event_position BIGINT NOT NULL,
  event_type TEXT NOT NULL,
  payload JSONB NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'processed')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  lease_until TIMESTAMPTZ,
  processed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (org_id, eve_event_id),
  UNIQUE (org_id, session_id, event_position),
  CHECK ((status = 'processing') = (lease_until IS NOT NULL)),
  CHECK ((status = 'processed') = (processed_at IS NOT NULL))
);
ALTER TABLE console_chat_goal_lifecycle_events ADD COLUMN IF NOT EXISTS event_position BIGINT;
WITH ranked AS (
  SELECT org_id, eve_event_id, row_number() OVER (PARTITION BY org_id, session_id ORDER BY created_at, eve_event_id) AS position
  FROM console_chat_goal_lifecycle_events WHERE event_position IS NULL
)
UPDATE console_chat_goal_lifecycle_events AS event
   SET event_position = ranked.position
  FROM ranked WHERE event.org_id = ranked.org_id AND event.eve_event_id = ranked.eve_event_id;
ALTER TABLE console_chat_goal_lifecycle_events ALTER COLUMN event_position SET NOT NULL;
DO $$ DECLARE constraint_name text;
BEGIN
  SELECT conname INTO constraint_name FROM pg_constraint
   WHERE conrelid = 'console_chat_goal_lifecycle_events'::regclass AND contype = 'u'
     AND pg_get_constraintdef(oid) LIKE '%event_sequence%event_type%';
  IF constraint_name IS NOT NULL THEN EXECUTE format('ALTER TABLE console_chat_goal_lifecycle_events DROP CONSTRAINT %I', constraint_name); END IF;
END $$;
CREATE UNIQUE INDEX IF NOT EXISTS console_chat_goal_lifecycle_events_position
  ON console_chat_goal_lifecycle_events (org_id, session_id, event_position);
CREATE INDEX IF NOT EXISTS console_chat_goal_lifecycle_events_pending
  ON console_chat_goal_lifecycle_events (org_id, status, lease_until, created_at);

-- An evaluator claim is a one-way Personal Codex inference boundary. A claim
-- may settle exactly once, while a lost response remains visible as uncertain.
CREATE TABLE IF NOT EXISTS console_chat_goal_evaluations (
  org_id TEXT NOT NULL,
  goal_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  session_generation BIGINT NOT NULL CHECK (session_generation >= 0),
  turn_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('collecting', 'claimed', 'continued', 'completed', 'paused', 'uncertain')),
  assistant_message TEXT CHECK (assistant_message IS NULL OR length(assistant_message) <= 8000),
  tool_evidence JSONB NOT NULL DEFAULT '[]'::jsonb,
  expected_goal_state_version BIGINT,
  claim_token_digest TEXT,
  lease_until TIMESTAMPTZ,
  verdict TEXT CHECK (verdict IS NULL OR verdict IN ('continue', 'complete', 'pause')),
  reason TEXT CHECK (reason IS NULL OR length(reason) <= 2000),
  completion_evidence TEXT CHECK (completion_evidence IS NULL OR length(completion_evidence) <= 8000),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  settled_at TIMESTAMPTZ,
  PRIMARY KEY (org_id, goal_id, session_generation, turn_id),
  FOREIGN KEY (org_id, goal_id) REFERENCES console_chat_goals (org_id, goal_id) ON DELETE RESTRICT,
  CHECK ((status = 'claimed') = (claim_token_digest IS NOT NULL AND lease_until IS NOT NULL)),
  CHECK ((status IN ('continued', 'completed', 'paused', 'uncertain')) = (settled_at IS NOT NULL))
);
CREATE TABLE IF NOT EXISTS console_chat_goal_tool_events (
  org_id TEXT NOT NULL,
  goal_id TEXT NOT NULL,
  session_generation BIGINT NOT NULL,
  turn_id TEXT NOT NULL,
  event_id TEXT NOT NULL CHECK (length(event_id) BETWEEN 1 AND 500),
  PRIMARY KEY (org_id, goal_id, session_generation, turn_id, event_id),
  FOREIGN KEY (org_id, goal_id, session_generation, turn_id)
    REFERENCES console_chat_goal_evaluations (org_id, goal_id, session_generation, turn_id) ON DELETE CASCADE
);
-- Move legacy identities once, then remove the growing array from evaluator rows.
ALTER TABLE console_chat_goal_evaluations ADD COLUMN IF NOT EXISTS tool_event_ids TEXT[] NOT NULL DEFAULT '{}'::text[];
INSERT INTO console_chat_goal_tool_events (org_id, goal_id, session_generation, turn_id, event_id)
  SELECT org_id, goal_id, session_generation, turn_id, unnest(tool_event_ids)
  FROM console_chat_goal_evaluations ON CONFLICT DO NOTHING;
ALTER TABLE console_chat_goal_evaluations DROP COLUMN tool_event_ids;
CREATE INDEX IF NOT EXISTS console_chat_goal_evaluations_claimed
  ON console_chat_goal_evaluations (org_id, status, lease_until);

UPDATE console_chat_goals g SET kickoff_retired_at = clock_timestamp()
 WHERE g.kickoff_turn_id IS NOT NULL AND g.kickoff_retired_at IS NULL AND (
   EXISTS (SELECT 1 FROM console_chat_goal_dispatches d
     WHERE d.org_id = g.org_id AND d.goal_id = g.goal_id AND d.session_id = g.session_id
       AND d.session_generation = g.session_generation AND d.eve_turn_id = g.kickoff_turn_id
       AND d.status IN ('failed', 'settled', 'ambiguous'))
   OR EXISTS (SELECT 1 FROM console_chat_goal_evaluations e
     WHERE e.org_id = g.org_id AND e.goal_id = g.goal_id AND e.session_id = g.session_id
       AND e.session_generation = g.session_generation AND e.turn_id = g.kickoff_turn_id
       AND e.status IN ('continued', 'completed', 'paused', 'uncertain'))
 );

CREATE TABLE IF NOT EXISTS automation_revisions (
  org_id TEXT NOT NULL,
  revision_id TEXT NOT NULL,
  automation_id TEXT NOT NULL,
  revision_number INTEGER NOT NULL CHECK (revision_number > 0),
  action_instruction TEXT NOT NULL,
  trigger_config JSONB NOT NULL,
  delivery_config JSONB,
  execution_config JSONB NOT NULL DEFAULT '{"kind":"agent"}'::jsonb,
  browser_clerk_user_id TEXT,
  browser_clerk_organization_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, revision_id),
  UNIQUE (org_id, automation_id, revision_number),
  FOREIGN KEY (org_id, automation_id) REFERENCES automations (org_id, automation_id) ON DELETE RESTRICT
);
ALTER TABLE automation_revisions ADD COLUMN IF NOT EXISTS delivery_config JSONB;
ALTER TABLE automation_revisions ADD COLUMN IF NOT EXISTS execution_config JSONB NOT NULL DEFAULT '{"kind":"agent"}'::jsonb;
ALTER TABLE automation_revisions ADD COLUMN IF NOT EXISTS browser_clerk_user_id TEXT;
ALTER TABLE automation_revisions ADD COLUMN IF NOT EXISTS browser_clerk_organization_id TEXT;
ALTER TABLE automations DROP CONSTRAINT IF EXISTS automations_active_revision_fk;
ALTER TABLE automations ADD CONSTRAINT automations_active_revision_fk FOREIGN KEY (org_id, active_revision_id)
  REFERENCES automation_revisions (org_id, revision_id) DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE automations DROP CONSTRAINT IF EXISTS automations_draft_revision_fk;
ALTER TABLE automations ADD CONSTRAINT automations_draft_revision_fk FOREIGN KEY (org_id, draft_revision_id)
  REFERENCES automation_revisions (org_id, revision_id) DEFERRABLE INITIALLY DEFERRED;
CREATE TABLE IF NOT EXISTS automation_triggers (
  org_id TEXT NOT NULL,
  trigger_id TEXT NOT NULL,
  automation_id TEXT NOT NULL,
  revision_id TEXT NOT NULL,
  trigger_key TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('schedule','event','webhook','manual')),
  config JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, trigger_id),
  UNIQUE (org_id, revision_id, trigger_key),
  FOREIGN KEY (org_id, revision_id) REFERENCES automation_revisions (org_id, revision_id) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS automation_webhook_endpoints (
  org_id TEXT NOT NULL,
  endpoint_id TEXT NOT NULL,
  automation_id TEXT NOT NULL,
  trigger_id TEXT NOT NULL,
  generation BIGINT NOT NULL CHECK (generation > 0),
  public_route_id TEXT NOT NULL,
  sealed_secret TEXT NOT NULL,
  signature_scheme TEXT NOT NULL DEFAULT 'puffle-hmac' CHECK (signature_scheme IN ('puffle-hmac','standard-webhooks')),
  signing_required BOOLEAN NOT NULL DEFAULT false,
  state TEXT NOT NULL CHECK (state IN ('pending','active','disabled','retired')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, endpoint_id),
  UNIQUE (org_id, trigger_id, generation)
);
ALTER TABLE automation_webhook_endpoints ADD COLUMN IF NOT EXISTS public_route_id TEXT;
ALTER TABLE automation_webhook_endpoints ADD COLUMN IF NOT EXISTS signature_scheme TEXT NOT NULL DEFAULT 'puffle-hmac';
ALTER TABLE automation_webhook_endpoints ALTER COLUMN signature_scheme SET DEFAULT 'puffle-hmac';
ALTER TABLE automation_webhook_endpoints ADD COLUMN IF NOT EXISTS signing_required BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE automation_webhook_endpoints ALTER COLUMN signing_required SET DEFAULT false;
ALTER TABLE automation_webhook_endpoints DROP CONSTRAINT IF EXISTS automation_webhook_endpoints_signature_scheme_check;
ALTER TABLE automation_webhook_endpoints ADD CONSTRAINT automation_webhook_endpoints_signature_scheme_check
  CHECK (signature_scheme IN ('puffle-hmac','standard-webhooks')) NOT VALID;
CREATE UNIQUE INDEX IF NOT EXISTS automation_webhook_endpoints_public_route
  ON automation_webhook_endpoints (org_id, public_route_id) WHERE public_route_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS automation_schedule_state (
  org_id TEXT NOT NULL,
  trigger_id TEXT NOT NULL,
  next_fire_at TIMESTAMPTZ,
  last_delivery_key TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, trigger_id)
);

CREATE TABLE IF NOT EXISTS automation_runs (
  org_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  automation_id TEXT NOT NULL,
  revision_id TEXT NOT NULL,
  trigger_id TEXT NOT NULL,
  delivery_key TEXT NOT NULL,
  action_instruction TEXT NOT NULL,
  trigger_snapshot JSONB NOT NULL,
  trigger_payload JSONB NOT NULL,
  execution_config JSONB NOT NULL DEFAULT '{"kind":"agent"}'::jsonb,
  delivery_config JSONB,
  inference_principal_id TEXT,
  inference_clerk_organization_id TEXT,
  browser_clerk_user_id TEXT,
  browser_clerk_organization_id TEXT,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','dispatching','running','needs_attention','succeeded','failed','cancelled')),
  queued_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  started_at TIMESTAMPTZ,
  finished_at TIMESTAMPTZ,
  lease_token TEXT,
  lease_until TIMESTAMPTZ,
  session_id TEXT,
  final_output TEXT,
  error_code TEXT,
  error_message TEXT,
  needs_attention BOOLEAN NOT NULL DEFAULT false,
  PRIMARY KEY (org_id, run_id),
  UNIQUE (org_id, trigger_id, delivery_key),
  FOREIGN KEY (org_id, revision_id) REFERENCES automation_revisions (org_id, revision_id) ON DELETE RESTRICT
);
ALTER TABLE automation_runs ADD COLUMN IF NOT EXISTS browser_clerk_user_id TEXT;
ALTER TABLE automation_runs ADD COLUMN IF NOT EXISTS browser_clerk_organization_id TEXT;
ALTER TABLE automation_runs ADD COLUMN IF NOT EXISTS execution_config JSONB NOT NULL DEFAULT '{"kind":"agent"}'::jsonb;
ALTER TABLE automation_runs ADD COLUMN IF NOT EXISTS delivery_config JSONB;
ALTER TABLE automation_runs ADD COLUMN IF NOT EXISTS inference_principal_id TEXT;
ALTER TABLE automation_runs ADD COLUMN IF NOT EXISTS inference_clerk_organization_id TEXT;
CREATE INDEX IF NOT EXISTS automation_runs_claimable ON automation_runs (org_id, status, lease_until, queued_at);
CREATE INDEX IF NOT EXISTS automation_runs_history ON automation_runs (org_id, automation_id, queued_at DESC);
CREATE INDEX IF NOT EXISTS automation_runs_history_page ON automation_runs (org_id, automation_id, queued_at DESC, run_id DESC);
CREATE INDEX IF NOT EXISTS automations_by_status ON automations (org_id, status, updated_at DESC);

-- Direct definitions are the agent-only contract. Historical legacy rows stay
-- readable but do not participate in direct definition execution.
CREATE TABLE IF NOT EXISTS automation_definition_recovery_ticks (
  org_id TEXT PRIMARY KEY,
  next_tick_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS automation_definitions (
  org_id TEXT NOT NULL,
  automation_id TEXT NOT NULL,
  name TEXT NOT NULL,
  owner_principal_id TEXT NOT NULL,
  owner_clerk_organization_id TEXT NOT NULL,
  standing_instructions TEXT NOT NULL,
  trigger_config JSONB NOT NULL,
  destinations JSONB NOT NULL,
  model TEXT NOT NULL,
  title_guidance TEXT NOT NULL,
  memory TEXT NOT NULL,
  app_requirements JSONB,
  environment TEXT NOT NULL DEFAULT 'hosted',
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, automation_id)
);
-- Retain the retired column for one compatibility window. New code does not
-- read or write it, while an older process can still serve during deployment.
ALTER TABLE automation_definitions ADD COLUMN IF NOT EXISTS environment TEXT NOT NULL DEFAULT 'hosted';
ALTER TABLE automation_definitions ADD COLUMN IF NOT EXISTS sharing JSONB NOT NULL DEFAULT '{"editors":[],"orgWide":false}'::jsonb;
ALTER TABLE automation_definitions ADD COLUMN IF NOT EXISTS app_requirements JSONB;
ALTER TABLE automation_definitions ADD COLUMN IF NOT EXISTS github_targets JSONB;
ALTER TABLE automation_definitions ADD COLUMN IF NOT EXISTS connection_targets JSONB;

-- A direct webhook endpoint is intentionally separate from the definition and
-- from the run snapshot. It is the only direct-automation table that stores a
-- sealed signing secret, and public route lookup derives the tenant from this
-- row rather than trusting a request header.
CREATE TABLE IF NOT EXISTS automation_definition_webhook_endpoints (
  org_id TEXT NOT NULL,
  endpoint_id TEXT NOT NULL,
  automation_id TEXT NOT NULL,
  generation BIGINT NOT NULL DEFAULT 1 CHECK (generation > 0),
  public_route_id TEXT NOT NULL,
  sealed_secret TEXT NOT NULL,
  signature_scheme TEXT NOT NULL CHECK (signature_scheme IN ('puffle-hmac','standard-webhooks','github','stripe','linear')),
  signing_required BOOLEAN NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('active','disabled','retired')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, endpoint_id)
);
-- Provider signature schemes (GitHub, Stripe, Linear) widen the original check.
ALTER TABLE automation_definition_webhook_endpoints DROP CONSTRAINT IF EXISTS automation_definition_webhook_endpoints_signature_scheme_check;
ALTER TABLE automation_definition_webhook_endpoints ADD CONSTRAINT automation_definition_webhook_endpoints_signature_scheme_check
  CHECK (signature_scheme IN ('puffle-hmac','standard-webhooks','github','stripe','linear'));
ALTER TABLE automation_definition_webhook_endpoints DROP CONSTRAINT IF EXISTS automation_definition_webhook_endpoints_org_id_automation_id_fkey;
ALTER TABLE automation_definition_webhook_endpoints ADD COLUMN IF NOT EXISTS generation BIGINT NOT NULL DEFAULT 1;
ALTER TABLE automation_definition_webhook_endpoints DROP CONSTRAINT IF EXISTS automation_definition_webhook_endpoints_generation_check;
ALTER TABLE automation_definition_webhook_endpoints ADD CONSTRAINT automation_definition_webhook_endpoints_generation_check CHECK (generation > 0) NOT VALID;
CREATE UNIQUE INDEX IF NOT EXISTS automation_definition_webhook_endpoints_public_route
  ON automation_definition_webhook_endpoints (public_route_id);
CREATE UNIQUE INDEX IF NOT EXISTS automation_definition_webhook_endpoints_active_automation
  ON automation_definition_webhook_endpoints (org_id, automation_id) WHERE state='active';

-- Accepted raw webhook JSON is trusted audit data. The normalized occurrence
-- stored on the run references this row but never copies the raw payload into
-- the model-facing snapshot.
CREATE TABLE IF NOT EXISTS automation_definition_webhook_events (
  org_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  endpoint_id TEXT NOT NULL,
  automation_id TEXT NOT NULL,
  delivery_id TEXT NOT NULL,
  raw_payload JSONB NOT NULL,
  accepted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, event_id),
  UNIQUE (org_id, endpoint_id, delivery_id),
  FOREIGN KEY (org_id, endpoint_id) REFERENCES automation_definition_webhook_endpoints (org_id, endpoint_id) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS automation_definition_webhook_events_automation
  ON automation_definition_webhook_events (org_id, automation_id, accepted_at DESC);

-- Retired event triggers left their raw-payload audit rows here. Nothing
-- writes to this table anymore; it exists so existing tenants keep the table
-- they already have, since CREATE TABLE IF NOT EXISTS never drops it.
CREATE TABLE IF NOT EXISTS automation_definition_events (
  org_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  automation_id TEXT NOT NULL,
  source TEXT NOT NULL,
  event TEXT NOT NULL,
  delivery_id TEXT NOT NULL,
  raw_payload JSONB NOT NULL,
  accepted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, event_id),
  UNIQUE (org_id, automation_id, source, event, delivery_id)
);
CREATE INDEX IF NOT EXISTS automation_definition_events_automation
  ON automation_definition_events (org_id, automation_id, accepted_at DESC);

-- A run carries a complete definition copy and intentionally has no foreign
-- key to its mutable definition, so history remains readable after removal.
CREATE TABLE IF NOT EXISTS automation_definition_runs (
  org_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  automation_id TEXT NOT NULL,
  definition_snapshot JSONB NOT NULL,
  occurrence JSONB NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','completed','failed')),
  lease_token TEXT,
  lease_until TIMESTAMPTZ,
  session_id TEXT,
  started_at TIMESTAMPTZ,
  finished_at TIMESTAMPTZ,
  final_output TEXT,
  error_code TEXT,
  error_message TEXT,
  result_repair_attempts INTEGER NOT NULL DEFAULT 0 CONSTRAINT automation_definition_runs_repair_attempts_check CHECK (result_repair_attempts >= 0),
  result_repair_reason TEXT,
  result_repair_message TEXT,
  result_repair_state JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, run_id)
);
ALTER TABLE automation_definition_runs ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'queued';
ALTER TABLE automation_definition_runs ADD COLUMN IF NOT EXISTS lease_token TEXT;
ALTER TABLE automation_definition_runs ADD COLUMN IF NOT EXISTS lease_until TIMESTAMPTZ;
ALTER TABLE automation_definition_runs ADD COLUMN IF NOT EXISTS session_id TEXT;
ALTER TABLE automation_definition_runs ADD COLUMN IF NOT EXISTS started_at TIMESTAMPTZ;
ALTER TABLE automation_definition_runs ADD COLUMN IF NOT EXISTS finished_at TIMESTAMPTZ;
ALTER TABLE automation_definition_runs ADD COLUMN IF NOT EXISTS final_output TEXT;
ALTER TABLE automation_definition_runs ADD COLUMN IF NOT EXISTS model_notice TEXT;
ALTER TABLE automation_definition_runs ADD COLUMN IF NOT EXISTS partial_output TEXT;
ALTER TABLE automation_definition_runs ADD COLUMN IF NOT EXISTS error_code TEXT;
ALTER TABLE automation_definition_runs ADD COLUMN IF NOT EXISTS error_message TEXT;
ALTER TABLE automation_definition_runs ADD COLUMN IF NOT EXISTS result_repair_attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE automation_definition_runs ADD COLUMN IF NOT EXISTS result_repair_reason TEXT;
ALTER TABLE automation_definition_runs ADD COLUMN IF NOT EXISTS result_repair_message TEXT;
ALTER TABLE automation_definition_runs ADD COLUMN IF NOT EXISTS result_repair_state JSONB;
ALTER TABLE automation_definition_runs ADD COLUMN IF NOT EXISTS pause_reason TEXT;
ALTER TABLE automation_definition_runs ADD COLUMN IF NOT EXISTS access_wait_execution_id TEXT;
ALTER TABLE automation_definition_runs ADD COLUMN IF NOT EXISTS claim_recorded_at TIMESTAMPTZ;
ALTER TABLE automation_definition_runs ADD COLUMN IF NOT EXISTS input_wait_kind TEXT;
ALTER TABLE automation_definition_runs ADD COLUMN IF NOT EXISTS input_wait_prompt TEXT;
ALTER TABLE automation_definition_runs ADD COLUMN IF NOT EXISTS input_wait_expires_at TIMESTAMPTZ;
ALTER TABLE automation_definition_runs ADD COLUMN IF NOT EXISTS input_wait_cancellation JSONB;
ALTER TABLE automation_definition_runs ADD COLUMN IF NOT EXISTS input_wait_response JSONB;
ALTER TABLE automation_definition_runs ADD COLUMN IF NOT EXISTS input_wait_decided_by TEXT;
ALTER TABLE automation_definition_runs ADD COLUMN IF NOT EXISTS input_wait_token_digest TEXT;
ALTER TABLE automation_definition_runs ADD COLUMN IF NOT EXISTS input_wait_attempt INTEGER NOT NULL DEFAULT 0;
ALTER TABLE automation_definition_runs ADD COLUMN IF NOT EXISTS input_wait_next_dispatch_at TIMESTAMPTZ;
ALTER TABLE automation_definition_runs ADD COLUMN IF NOT EXISTS input_wait_accepted_at TIMESTAMPTZ;
ALTER TABLE automation_definition_runs ADD COLUMN IF NOT EXISTS pause_consecutive_failures INTEGER;
ALTER TABLE automation_definition_runs ADD COLUMN IF NOT EXISTS usage JSONB;
ALTER TABLE automation_definition_runs DROP CONSTRAINT IF EXISTS automation_definition_runs_repair_attempts_check;
ALTER TABLE automation_definition_runs ADD CONSTRAINT automation_definition_runs_repair_attempts_check
  CHECK (result_repair_attempts >= 0);
CREATE UNIQUE INDEX IF NOT EXISTS automation_definition_runs_delivery
  ON automation_definition_runs (org_id, automation_id, (occurrence->>'deliveryId'));
CREATE INDEX IF NOT EXISTS automation_definition_runs_history
  ON automation_definition_runs (org_id, automation_id, created_at DESC, run_id DESC);
CREATE INDEX IF NOT EXISTS automation_definition_runs_session
  ON automation_definition_runs (org_id, session_id) WHERE session_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS automation_definition_runs_claimable
  ON automation_definition_runs (org_id, status, created_at) WHERE status='queued';

-- An unattended direct run may refine only its future standing instructions.
-- The immutable run snapshot remains the source of truth for the current run.
CREATE TABLE IF NOT EXISTS automation_definition_instruction_refinements (
  org_id TEXT NOT NULL,
  refinement_id TEXT NOT NULL,
  automation_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  previous_instructions TEXT NOT NULL,
  refined_instructions TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, refinement_id),
  FOREIGN KEY (org_id, run_id) REFERENCES automation_definition_runs (org_id, run_id) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS automation_definition_instruction_refinements_history
  ON automation_definition_instruction_refinements (org_id, automation_id, created_at DESC, refinement_id DESC);

-- Completion creates this immutable fan-out plan in the same transaction that
-- stores the canonical run result. A destination is never reconstructed from a
-- mutable definition while dispatching, and a claimed row only ever becomes a
-- terminal outcome rather than returning to a retry queue.
CREATE TABLE IF NOT EXISTS automation_definition_deliveries (
  org_id TEXT NOT NULL,
  delivery_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  destination_snapshot JSONB NOT NULL,
  delivery_key TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','claimed','delivered','failed')),
  claimed_at TIMESTAMPTZ,
  settled_at TIMESTAMPTZ,
  receipt TEXT,
  error_code TEXT,
  error_message TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, delivery_id),
  UNIQUE (org_id, run_id, delivery_key),
  FOREIGN KEY (org_id, run_id) REFERENCES automation_definition_runs (org_id, run_id) ON DELETE RESTRICT
);
ALTER TABLE automation_definition_deliveries ADD COLUMN IF NOT EXISTS claim_token TEXT;
ALTER TABLE automation_definition_deliveries ADD COLUMN IF NOT EXISTS attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0);
CREATE INDEX IF NOT EXISTS automation_definition_deliveries_run
  ON automation_definition_deliveries (org_id, run_id, created_at, delivery_id);
CREATE INDEX IF NOT EXISTS automation_definition_deliveries_pending
  ON automation_definition_deliveries (org_id, status, created_at, delivery_id) WHERE status='pending';
CREATE INDEX IF NOT EXISTS automation_definition_deliveries_slack_replies
  ON automation_definition_deliveries (org_id, (destination_snapshot#>>'{config,workspace}'), (COALESCE(destination_snapshot#>>'{config,threadTs}',receipt)))
  WHERE status='delivered' AND destination_snapshot->>'type'='slack';

CREATE TABLE IF NOT EXISTS automation_definition_schedule_state (
  org_id TEXT NOT NULL,
  automation_id TEXT NOT NULL,
  next_fire_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, automation_id),
  FOREIGN KEY (org_id, automation_id) REFERENCES automation_definitions (org_id, automation_id) ON DELETE CASCADE
);

-- Standing supervision of one automation, the thing nobody is watching for an
-- unattended job. A run's own row records what happened once; this records
-- whether the automation is still working, and carries the reason it stopped so
-- an owner sees why rather than only that it went quiet.
CREATE TABLE IF NOT EXISTS automation_definition_health (
  org_id TEXT NOT NULL,
  automation_id TEXT NOT NULL,
  consecutive_failures INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0),
  last_failure_code TEXT,
  last_failure_class TEXT,
  last_failure_at TIMESTAMPTZ,
  last_success_at TIMESTAMPTZ,
  paused_at TIMESTAMPTZ,
  pause_reason TEXT CHECK (pause_reason IN ('needs_owner', 'consecutive_failures')),
  pause_failure_code TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, automation_id),
  FOREIGN KEY (org_id, automation_id) REFERENCES automation_definitions (org_id, automation_id) ON DELETE CASCADE,
  CHECK ((paused_at IS NULL) = (pause_reason IS NULL))
);
CREATE INDEX IF NOT EXISTS automation_definition_health_paused
  ON automation_definition_health (org_id, paused_at DESC) WHERE paused_at IS NOT NULL;

-- This retired marker remains for databases that received the former
-- inference cut. The later, history-preserving transition below owns removal.
CREATE TABLE IF NOT EXISTS puffle_data_migrations (
  migration_id TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
${TRANSCRIPT_HISTORY_MIGRATION}
DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM puffle_data_migrations
     WHERE migration_id = '2026-09-01-automation-inference-hard-cut'
  ) THEN
    INSERT INTO puffle_data_migrations (migration_id)
      VALUES ('2026-09-01-automation-inference-hard-cut');
  END IF;
END $$;

-- The Indent-style transition removes every live legacy definition and future
-- trigger, but historical revisions and runs remain their own audit records.
-- Drop only the restrictive relationships that prevent removing the live
-- definition; no retained row is ever cascaded away.
ALTER TABLE automation_runs DROP CONSTRAINT IF EXISTS automation_runs_org_id_revision_id_fkey;
ALTER TABLE automation_triggers DROP CONSTRAINT IF EXISTS automation_triggers_org_id_revision_id_fkey;
ALTER TABLE automation_revisions DROP CONSTRAINT IF EXISTS automation_revisions_org_id_automation_id_fkey;
ALTER TABLE automations DROP CONSTRAINT IF EXISTS automations_active_revision_fk;
ALTER TABLE automations DROP CONSTRAINT IF EXISTS automations_draft_revision_fk;
DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM puffle_data_migrations
     WHERE migration_id = '2026-09-11-legacy-automation-definition-removal'
  ) THEN
    /* Rows predating the signature_scheme enum can hold values the NOT VALID
       check rejects, and the check still applies to rows being written, so a
       plain state update aborts the whole schema apply on those databases.
       Normalizing the scheme keeps the retiring write valid; a retired row
       never signs again, so the value no longer matters. */
    UPDATE automation_webhook_endpoints SET state='retired',signature_scheme='puffle-hmac',updated_at=now()
      WHERE state IN ('pending','active','disabled');
    DELETE FROM automation_schedule_state;
    DELETE FROM automation_triggers;
    DELETE FROM automations;
    INSERT INTO puffle_data_migrations (migration_id)
      VALUES ('2026-09-11-legacy-automation-definition-removal');
  END IF;
END $$;
${AGENT_NAMING_SCHEMA}
${AGENT_ID_SCHEMA}
${AGENT_AVATAR_TONE_SCHEMA}
ALTER TABLE automation_definition_health ADD COLUMN IF NOT EXISTS attention_message TEXT;
ALTER TABLE automation_definition_health ADD COLUMN IF NOT EXISTS resolved_at TIMESTAMPTZ;
ALTER TABLE automation_definition_health ADD COLUMN IF NOT EXISTS resolved_run_id TEXT;
ALTER TABLE automation_definition_health ADD COLUMN IF NOT EXISTS resolved_run_at TIMESTAMPTZ;
ALTER TABLE automation_definition_health ADD COLUMN IF NOT EXISTS missed_schedule_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE automation_definition_health ADD COLUMN IF NOT EXISTS probe_after TIMESTAMPTZ;
ALTER TABLE automation_definition_health ADD COLUMN IF NOT EXISTS legacy_work_review_required BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE automation_definition_health ADD COLUMN IF NOT EXISTS browser_session_blocker JSONB;
CREATE TABLE IF NOT EXISTS automation_definition_dependencies (
  org_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  operation_fingerprint TEXT NOT NULL,
  connection TEXT NOT NULL,
  tool TEXT NOT NULL,
  effect TEXT CHECK (effect IN ('read','write')),
  connection_identity TEXT,
  probe_arguments JSONB,
  failure_code TEXT,
  failure_run_id TEXT,
  failure_at TIMESTAMPTZ,
  failure_token TEXT,
  verified_at TIMESTAMPTZ,
  PRIMARY KEY (org_id,agent_id,operation_fingerprint),
  FOREIGN KEY (org_id,agent_id) REFERENCES automation_definitions (org_id,agent_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS automation_definition_dependencies_failed
  ON automation_definition_dependencies (org_id,agent_id) WHERE failure_code IS NOT NULL;
ALTER TABLE automation_definition_dependencies ADD COLUMN IF NOT EXISTS failure_token TEXT;
-- A signed delivery the agent's trigger does not start on. GitHub and Linear
-- sign only the body, so the event name beside it can be changed on a replay:
-- the body is kept here as seen, and a replay of it is a duplicate however it
-- is labelled, instead of passing the filter under another event name.
CREATE TABLE IF NOT EXISTS automation_definition_filtered_deliveries (
  org_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  delivery_id TEXT NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id,agent_id,delivery_id),
  FOREIGN KEY (org_id,agent_id) REFERENCES automation_definitions (org_id,agent_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS automation_definition_filtered_deliveries_retention
  ON automation_definition_filtered_deliveries (org_id,agent_id,received_at DESC,delivery_id DESC);
-- GitHub signs no timestamp. Keep filtered body identities after bounded
-- history is pruned so a changed filter cannot admit a captured request.
-- These receipts contain no payload and live until the agent is deleted.
CREATE TABLE IF NOT EXISTS automation_definition_webhook_body_receipts (
  org_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  delivery_id TEXT NOT NULL,
  PRIMARY KEY (org_id,agent_id,delivery_id),
  FOREIGN KEY (org_id,agent_id) REFERENCES automation_definitions (org_id,agent_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS automation_definition_webhook_events_body_replay
  ON automation_definition_webhook_events (org_id,agent_id,(split_part(delivery_id,':admission-',1)),accepted_at DESC);
ALTER TABLE automation_definition_dependencies ADD COLUMN IF NOT EXISTS verified_principal_id TEXT;
ALTER TABLE automation_definition_dependencies ADD COLUMN IF NOT EXISTS verified_connection_identity TEXT;
ALTER TABLE automation_definition_dependencies ADD COLUMN IF NOT EXISTS verification_token TEXT;
ALTER TABLE automation_definition_dependencies ADD COLUMN IF NOT EXISTS readiness_check JSONB;

-- Hot per-call, per-turn and per-minute predicates that otherwise scan every
-- row a workspace ever wrote. Kept last so every column they name exists.
CREATE INDEX IF NOT EXISTS executor_runs_approval_lookup
  ON executor_runs (org_id, approval_session_id, approval_call_id)
  WHERE approval_call_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS executor_runs_approval_due
  ON executor_runs (org_id, approval_next_dispatch_at)
  WHERE approval_principal IS NOT NULL;
CREATE INDEX IF NOT EXISTS executor_connection_steps_turn
  ON executor_connection_steps (org_id, session_id, turn_id);
CREATE INDEX IF NOT EXISTS automation_definition_runs_running
  ON automation_definition_runs (org_id, agent_id)
  WHERE status = 'running';
CREATE INDEX IF NOT EXISTS automation_definition_runs_finished_health
  ON automation_definition_runs (org_id, agent_id, finished_at DESC, run_id DESC) INCLUDE (status,error_code)
  WHERE status IN ('completed','failed') AND finished_at IS NOT NULL
    AND occurrence->>'source' IS DISTINCT FROM 'agent-mention';
CREATE INDEX IF NOT EXISTS automation_definition_runs_held_writes
  ON automation_definition_runs (org_id, agent_id, created_at DESC)
  WHERE status IN ('completed','failed') AND ${AUTOMATION_HELD_WRITE_CANDIDATE_SQL};
CREATE INDEX IF NOT EXISTS automation_definition_deliveries_open
  ON automation_definition_deliveries (org_id, run_id)
  WHERE status IN ('pending', 'claimed');
CREATE INDEX IF NOT EXISTS cloud_browsers_active
  ON cloud_browsers (org_id)
  WHERE status = 'active';
-- The questions Puffle is waiting on in one WhatsApp chat, so a plain reply
-- or a reaction there can answer them.
CREATE TABLE IF NOT EXISTS whatsapp_chat_inputs (
  org_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  requests JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, account_id, chat_id)
);
`;

/** Every tenant database applies this, including the edition's own tables. */
export const TENANT_SCHEMA = `${MEMORY_SCHEMA}\n${APP_SCHEMA}\n${EDITION_TENANT_SCHEMA}`;

export const CONNECTION_VARIABLES = ["MEMORY_POSTGRES_URL", "POSTGRES_URL", "DATABASE_URL"] as const;

export function memoryConnectionString(env: NodeJS.ProcessEnv = process.env): string {
  for (const name of CONNECTION_VARIABLES) {
    const value = env[name];
    if (value) return value;
  }
  throw new Error(
    `memory needs a postgres connection: set one of ${CONNECTION_VARIABLES.join(", ")}`
  );
}

/** Modes libpq encrypts under without authenticating the server. */
const UNVERIFIED_SSL_MODES = new Set(["allow", "prefer", "require"]);

/** Hosts where the transport cannot be observed, so it needs no authentication. */
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

const warnedHosts = new Set<string>();

let writtenCaCert: string | null = null;

/**
 * `sslrootcert` names a file, and a deployment configured by environment has
 * the certificate itself rather than a path to one, so a PEM in the variable is
 * written out once and its path used. Only the configured provider CA is trusted.
 * Connections to other providers can supply their own sslrootcert in the URL.
 * This file decides which
 * server the admin credential is willing to talk to, so it goes in a directory
 * this process creates with an unguessable name and keeps to itself, and the
 * write refuses an existing path rather than following one.
 */
function caCertPath(): string | null {
  const value = process.env.MEMORY_POSTGRES_CA_CERT;
  if (!value) return null;
  if (!value.includes("-----BEGIN")) return value;
  if (writtenCaCert === null) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "puffle-pg-ca-"));
    fs.chmodSync(directory, 0o700);
    const file = path.join(directory, "ca.pem");
    const providerCertificate = value.replaceAll("\\n", "\n");
    fs.writeFileSync(file, providerCertificate, { flag: "wx", mode: 0o600 });
    writtenCaCert = file;
  }
  return writtenCaCert;
}

/**
 * Managed providers hand out `sslmode=require` and terminate TLS with their own
 * CA, while current `pg` reads a bare `require` as `verify-full` and rejects the
 * chain, so every connection to one fails. `uselibpqcompat` asks for libpq's
 * meaning of the mode, which is what the url already claims to say.
 *
 * `require` under libpq encrypts without authenticating the server, and these
 * connections carry the credential that creates databases, so wherever a CA is
 * on hand, in the url's own `sslrootcert` or in `MEMORY_POSTGRES_CA_CERT`, the
 * mode is raised to `verify-full`. With no CA there is nothing to verify
 * against, so the connection is refused rather than opened to whoever answers,
 * unless a deployment says in as many words that it accepts that
 * (`MEMORY_POSTGRES_ALLOW_UNVERIFIED_TLS=1`, for a private network or a
 * throwaway).
 *
 * A url naming no mode at all is the same problem and quieter, since `pg` then
 * speaks plaintext, so it is held to the same rule. The exception is a loopback
 * address, which is the local server and the container, and where there is no
 * network between the two ends to authenticate.
 */
const NEON_ENDPOINT_HOST = /^(ep-[a-z0-9-]+?)(-pooler)?(\.[a-z0-9-]+)*\.neon\.tech$/u;

/** `ep-x.c-4.region.aws.neon.tech` becomes `ep-x-pooler.c-4.region.aws.neon.tech`; anything else is returned as is. */
export function neonPoolerHost(hostname: string): string {
  const match = NEON_ENDPOINT_HOST.exec(hostname);
  if (match === null || match[2] !== undefined) return hostname;
  const endpoint = match[1]!;
  return `${endpoint}-pooler${hostname.slice(endpoint.length)}`;
}

export function libpqCompatibleUrl(connectionString: string): string {
  const url = new URL(connectionString);
  // Serverless deployments can reuse saved Supavisor session credentials with
  // transaction pooling. Keep the tenant database and TLS policy unchanged.
  if (
    process.env.PUFFLE_SUPABASE_TRANSACTION_POOL === "1" &&
    url.hostname.endsWith(".pooler.supabase.com") &&
    (url.port === "" || url.port === "5432")
  ) {
    url.port = "6543";
  }
  // Every serverless instance opens its own pools, one per tenant database, and
  // a Neon compute counts them all against one small server-side limit. The
  // `-pooler` endpoint fronts the same databases with PgBouncer in transaction
  // mode, which every lock and SET in this package is already written for.
  if (process.env.PUFFLE_NEON_POOLER === "1") url.hostname = neonPoolerHost(url.hostname);
  const mode = url.searchParams.get("sslmode");
  if (mode === null && LOOPBACK_HOSTS.has(url.hostname)) return url.toString();
  if (mode !== null) url.searchParams.set("uselibpqcompat", "true");
  const rootCert = url.searchParams.get("sslrootcert") ?? caCertPath();
  // A tenant URL can already require verify-full without naming its CA. Attach
  // the deployment CA before accepting that mode, otherwise `pg` falls back to
  // its container trust store and rejects a managed provider's issuer.
  if (mode !== null && !UNVERIFIED_SSL_MODES.has(mode)) {
    if (rootCert) url.searchParams.set("sslrootcert", rootCert);
    return url.toString();
  }
  if (rootCert) {
    url.searchParams.set("uselibpqcompat", "true");
    url.searchParams.set("sslrootcert", rootCert);
    url.searchParams.set("sslmode", "verify-full");
    return url.toString();
  }

  const claim = mode === null ? "a url with no sslmode" : `sslmode=${mode}`;
  if (process.env.MEMORY_POSTGRES_ALLOW_UNVERIFIED_TLS !== "1") {
    throw new Error(
      `postgres ${url.host}: ${claim} cannot authenticate the server. ` +
        "set MEMORY_POSTGRES_CA_CERT to the provider's CA, or " +
        "MEMORY_POSTGRES_ALLOW_UNVERIFIED_TLS=1 to accept an unverified endpoint"
    );
  }
  if (!warnedHosts.has(url.host)) {
    warnedHosts.add(url.host);
    process.stderr.write(
      `postgres ${url.host}: ${claim} is not verifying the server, ` +
        "because MEMORY_POSTGRES_ALLOW_UNVERIFIED_TLS is set\n"
    );
  }
  return url.toString();
}

/**
 * The same tenant TLS policy as libpqCompatibleUrl, for a client that takes node
 * TLS options instead of libpq url parameters: the embedded Executor's postgres
 * client does not read `sslrootcert`. The CA, the verify-full rule, the refusal
 * without a CA and the pooler rewrites all come from libpqCompatibleUrl, so the
 * two cannot drift. Answers the url without TLS parameters, plus the options.
 */
export function tenantConnectionTls(connectionString: string): {
  url: string;
  ssl: false | { ca?: string; rejectUnauthorized: boolean };
} {
  const url = new URL(libpqCompatibleUrl(connectionString));
  const mode = url.searchParams.get("sslmode");
  const rootCert = url.searchParams.get("sslrootcert");
  for (const parameter of ["sslmode", "sslrootcert", "uselibpqcompat"]) url.searchParams.delete(parameter);
  // No mode survives only for loopback; disable is plaintext exactly as in libpq.
  if (mode === null || mode === "disable") return { url: url.toString(), ssl: false };
  // An unverified mode survives only with MEMORY_POSTGRES_ALLOW_UNVERIFIED_TLS=1.
  if (UNVERIFIED_SSL_MODES.has(mode)) return { url: url.toString(), ssl: { rejectUnauthorized: false } };
  return {
    url: url.toString(),
    ssl: { rejectUnauthorized: true, ...(rootCert === null ? {} : { ca: fs.readFileSync(rootCert, "utf8") }) },
  };
}

/**
 * A tenant's memory lives in a database only that tenant occupies, so the
 * connection is a property of the request being served rather than of the
 * process. The resolved tenant is carried here for the whole turn, which is
 * why no call site below has to thread a database handle through: `query` and
 * `transaction` read the ambient tenant. Outside a tenant scope (the CLI, the
 * tests, a single-tenant deployment) the environment's url still applies.
 */
interface TenantDatabaseScope {
  connectionString: string;
  pools: Set<Pool>;
}

const tenantConnection = new AsyncLocalStorage<TenantDatabaseScope>();

// Scheduled jobs share pools and can release the same tenant concurrently.
// A scope leases every pool generation it touches so release cannot end that
// pool between memoryDb() returning it and the pending query using it.
const poolTenantScopes = new Map<Pool, number>();
const poolScopeWaiters = new Map<Pool, Set<() => void>>();

function retainPoolForTenantScope(handle: Pool): void {
  const scope = tenantConnection.getStore();
  if (!scope || scope.pools.has(handle)) return;
  scope.pools.add(handle);
  poolTenantScopes.set(handle, (poolTenantScopes.get(handle) ?? 0) + 1);
}

function releasePoolFromTenantScope(handle: Pool): void {
  const retained = poolTenantScopes.get(handle);
  if (retained === undefined) return;
  const remaining = retained - 1;
  if (remaining > 0) {
    poolTenantScopes.set(handle, remaining);
    return;
  }
  poolTenantScopes.delete(handle);
  const waiters = poolScopeWaiters.get(handle);
  poolScopeWaiters.delete(handle);
  for (const resolve of waiters ?? []) resolve();
}

function waitForTenantScopes(handle: Pool): Promise<void> {
  if (!poolTenantScopes.has(handle)) return Promise.resolve();
  return new Promise(resolve => {
    const waiters = poolScopeWaiters.get(handle) ?? new Set<() => void>();
    waiters.add(resolve);
    poolScopeWaiters.set(handle, waiters);
  });
}

/**
 * When work runs inside `transaction`, all `query` calls made by that work see
 * the same `PoolClient`. This keeps read-modify-write sequences together with
 * an advisory lock or `BEGIN` on one connection instead of spreading them
 * across the pool.
 */
const transactionClient = new AsyncLocalStorage<PoolClient>();

/** Cross-store work must not inherit a caller's connection or rollback. */
export function withoutMemoryTransaction<T>(work: () => Promise<T>): Promise<T> {
  return transactionClient.exit(work);
}

const backgroundLane = new AsyncLocalStorage<true>();

/**
 * Runs work nobody is waiting on (a finished turn's archive and memory
 * extraction) on its own small pool, so it cannot hold the connections the
 * next message's setup reads need. The work itself is unchanged: same tenant
 * scope, same transactions, same durability.
 */
export function runInBackgroundLane<T>(work: () => Promise<T>): Promise<T> {
  return backgroundLane.run(true, work);
}

export function withTenantDatabase<T>(connectionString: string, work: () => Promise<T>): Promise<T> {
  const scope: TenantDatabaseScope = { connectionString, pools: new Set() };
  return tenantConnection.run(scope, async () => {
    try {
      return await work();
    } finally {
      for (const handle of scope.pools) releasePoolFromTenantScope(handle);
    }
  });
}

export function strictTenantDatabaseScopeRequired(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.PUFFLE_ALLOW_UNSCOPED_MEMORY_DB === "1") return false;
  if (env.PUFFLE_REQUIRE_TENANT_DB_SCOPE === "1") return true;
  return env.NODE_ENV === "production" && Boolean(env.CONTROL_PLANE_POSTGRES_URL);
}

/** The database this call would reach, tenant scope first. */
export function currentConnectionString(): string {
  const tenantScoped = tenantConnection.getStore();
  if (tenantScoped) return tenantScoped.connectionString;
  if (strictTenantDatabaseScopeRequired()) {
    throw new Error(
      "tenant database scope is required: wrap memory access in withTenantDatabase() or set PUFFLE_ALLOW_UNSCOPED_MEMORY_DB=1 for an explicit operator task"
    );
  }
  return memoryConnectionString();
}

const pools = new Map<string, Pool>();
const ready = new Map<string, Promise<Pool>>();

/**
 * A turn's setup reads (tenant row, org config, model choice, billing,
 * channels, session state) are issued concurrently and each holds a
 * connection for one round trip, so the pool has to be wide enough to run
 * them side by side or they queue behind each other. Ordinary connections
 * survive the console's twenty-second polling gap, then close when unused.
 */
export const DEFAULT_POOL_SIZE = 8;
export const DEFAULT_BACKGROUND_POOL_SIZE = 4;
export const DATABASE_POOL_IDLE_MS = 30_000;

/** Reads a pool size override from the environment; anything but a positive integer falls back. */
export function configuredPoolSize(value: string | undefined, fallback = DEFAULT_POOL_SIZE): number {
  if (value === undefined || value.trim() === "") return fallback;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * Nothing in a request path may wait without end. A database that cannot hand
 * out a connection, a row whose holder is stuck, and an invocation frozen
 * inside its own transaction all used to stall the caller until the browser
 * gave up, which reaches a person as an unexplained failure rather than an
 * error the caller can retry.
 */
export const CONNECTION_TIMEOUT_MS = 10_000;
// Idle-in-transaction and lock timeouts are transaction-local so they survive
// a transaction-mode pooler; the constants live in transaction-settings.ts.
export { IDLE_IN_TRANSACTION_TIMEOUT_MS, LOCK_TIMEOUT_MS } from "./transaction-settings";
/**
 * A query on an established connection can wait forever: a socket that stops
 * answering mid-statement emits no error, and the checked-out client keeps
 * its socket, and any tenant scope holding it, alive until the runtime kills
 * the whole invocation. A caller-side deadline only abandons the wait, so the
 * read itself is capped: the client fails the query, and a pool that gets the
 * client back with an error destroys it rather than lending out a possibly
 * desynced connection.
 */
export const QUERY_TIMEOUT_MS = 60_000;

/** Ordinary queries never share capacity with long-lived coordination locks. */
export function memoryPool(): Pool {
  return databasePool("ordinary");
}

/** A bounded pool on the same verified tenant database for coordination only. */
export function memoryCoordinationPool(): Pool {
  return databasePool("coordination");
}

async function workPool(): Promise<Pool> {
  const ordinary = await memoryDb();
  return backgroundLane.getStore() ? databasePool("background") : ordinary;
}

type PoolKind = "ordinary" | "coordination" | "background";

function poolMax(kind: PoolKind): number {
  if (kind === "coordination") return 4;
  if (kind === "background") {
    return configuredPoolSize(process.env.MEMORY_POSTGRES_BACKGROUND_MAX_CONNECTIONS, DEFAULT_BACKGROUND_POOL_SIZE);
  }
  return configuredPoolSize(process.env.MEMORY_POSTGRES_MAX_CONNECTIONS);
}

function databasePool(kind: PoolKind): Pool {
  assertTestDatabaseBoundary();
  const connectionString = libpqCompatibleUrl(currentConnectionString());
  const coordination = kind === "coordination";
  const key = kind === "ordinary" ? connectionString : `${kind}:${connectionString}`;
  const existing = pools.get(key);
  if (existing) {
    retainPoolForTenantScope(existing);
    return existing;
  }
  const handle = new Pool({
    connectionString,
    max: poolMax(kind),
    idleTimeoutMillis: coordination ? 10_000 : databasePoolIdleMs(DATABASE_POOL_IDLE_MS),
    connectionTimeoutMillis: kind !== "ordinary" ? 30_000 : testLoweredLimitMs(CONNECTION_TIMEOUT_MS, "PUFFLE_TEST_CONNECTION_TIMEOUT_MS"),
    query_timeout: QUERY_TIMEOUT_MS
  });
  // The idle-in-transaction bound is applied inside each owned BEGIN rather
  // than at connect time: a session-level SET does not reliably reach the
  // backend through a transaction-mode pooler, while SET LOCAL travels with
  // the transaction the pooler forwards.
  handle.on("error", () => {});
  pools.set(key, handle);
  retainPoolForTenantScope(handle);
  return handle;
}

/** Ensures the shared schema fingerprint once per database. Every entry point awaits this first. */
export function memoryDb(): Promise<Pool> {
  assertTestDatabaseBoundary();
  const key = libpqCompatibleUrl(currentConnectionString());
  const existing = ready.get(key);
  if (existing) {
    const handle = pools.get(key);
    if (handle) retainPoolForTenantScope(handle);
    return existing;
  }
  const handle = memoryPool();
  const applied = ensureSchema(handle, {
    scope: "tenant",
    schema: TENANT_SCHEMA
  }, { connectionString: key })
    .then(() => handle)
    .catch((cause: unknown) => {
      ready.delete(key);
      throw cause;
    });
  ready.set(key, applied);
  return applied;
}

export async function query<Row extends QueryResultRow>(
  sql: string,
  parameters: readonly unknown[] = []
): Promise<Row[]> {
  const client = transactionClient.getStore();
  if (client) {
    return timedQuery("tenant", client, sql, parameters);
  }
  const db = await workPool();
  return timedQuery("tenant", db, sql, parameters);
}

/** Database wall clock, for values compared against server-stamped columns
 * like created_at. Comparing an application timestamp against a database
 * timestamp breaks whenever the two clocks drift apart. */
export async function memoryDbNow(): Promise<Date> {
  const rows = await query<{ now: Date }>(`SELECT now() AS "now"`);
  return rows[0]!.now;
}

const CONNECT_TIMEOUT = /timeout exceeded when trying to connect/u;

/**
 * Gets a pooled connection's work done, waiting for a connection once more if
 * the first wait timed out. A connect timeout means no connection was handed
 * out, so no statement reached the database and asking again is safe. On
 * Preview these timeouts lost agents' answers and failed their reads. The
 * pool's counts are logged so a repeat shows whether the pool was exhausted
 * or the server was slow to accept.
 */
export async function withConnectRetry<T>(pool: Pool, attempt: () => Promise<T>): Promise<T> {
  try {
    return await attempt();
  } catch (cause) {
    if (!(cause instanceof Error) || !CONNECT_TIMEOUT.test(cause.message)) throw cause;
    console.warn(JSON.stringify({ puffle_db_pool_wait: true, version: 1,
      total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount }));
    return attempt();
  }
}

/**
 * Runs a statement and records how long it took. Only the label, timing, and
 * whether a connection had to be opened are kept; the text and parameters are
 * never retained.
 */
export async function timedQuery<Row extends QueryResultRow>(
  store: QueryStore,
  runner: Pool | PoolClient,
  sql: string,
  parameters: readonly unknown[]
): Promise<Row[]> {
  // Any write drops the memoized point reads of its database before it lands,
  // so a read-modify-write in the same scope never replays pre-write state.
  // WITH counts as a write because a CTE can hold a DML statement.
  if (!/^\s*select\b/iu.test(sql)) {
    clearReadScope(store, sql);
    if (store === "tenant") forgetProvisionedAfterWrite(sql);
  }
  const openedConnection = runner instanceof Pool && runner.idleCount === 0;
  const queuedForConnection = openedConnection && runner.totalCount >= (runner.options.max ?? 10);
  const at = Date.now();
  const started = performance.now();
  try {
    const result = runner instanceof Pool
      ? await withConnectRetry(runner, () => runner.query<Row>(sql, parameters as unknown[]))
      : await runner.query<Row>(sql, parameters as unknown[]);
    return result.rows;
  } finally {
    recordQuery({ store, label: queryLabel(sql), at, ms: performance.now() - started, openedConnection, queuedForConnection });
  }
}

/** Whether this tenant has completed the operator-controlled session VM cutover. */
export async function sessionComputerCutoverActive(): Promise<boolean> {
  const rows = await query<{ active: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM session_computer_cutovers WHERE id = TRUE) AS active`
  );
  return rows[0]?.active === true;
}

/** Marks a newly provisioned tenant ready after its final keyed schema exists. */
export async function activateSessionComputerCutover(): Promise<void> {
  await query(`INSERT INTO session_computer_cutovers (id) VALUES (TRUE) ON CONFLICT (id) DO NOTHING`);
}

export interface TransactionOptions {
  /** Fixed operation name; when a diagnostics scope is ambient the
   * transaction is observed end to end under this name. */
  readonly operation?: string;
}

/**
 * Runs `work` inside a transaction so a reindex is never observed half-done.
 * Called from inside another `transaction`, it joins that one: the work runs
 * on the same client and commits or rolls back with the outer transaction,
 * keeping the owner's settings and diagnostics identity.
 */
export async function transaction<T>(
  work: (client: PoolClient) => Promise<T>,
  options?: TransactionOptions
): Promise<T> {
  const ambient = transactionClient.getStore();
  if (ambient) return work(ambient);
  const db = await workPool();
  const client = await withConnectRetry(db, () => db.connect());
  let failure: Error | undefined;
  const diagnostics = currentDatabaseDiagnostics();
  const observed = diagnostics && options?.operation !== undefined
    ? { scope: diagnostics, operation: options.operation }
    : undefined;
  let identity: TransactionIdentity | undefined;
  const started = performance.now();
  try {
    // A contended row here is held for milliseconds, so a wait this long means
    // the holder is stuck rather than busy, and the caller is better served by
    // an error it can retry than by a request that never returns. The idle
    // bound ends a transaction whose own owner froze between statements.
    await beginTransaction(client, DEFAULT_TRANSACTION_SETTINGS);
    if (observed) {
      // The start record lands before work, so a stalled process can still be
      // correlated to it. Capture failures degrade to an unavailable event.
      identity = await beginObservedTransaction(client, observed.scope, observed.operation)
        .catch(() => ({ transactionId: "unavailable" }));
    }
    const armed = { fired: false };
    const observedClient = identity === undefined || !observed
      ? client
      : wrapObservedClient(client, {
        context: observed.scope.context,
        connectionString: libpqCompatibleUrl(currentConnectionString()),
        sink: observed.scope.sink,
        operation: observed.operation,
        identity
      }, armed);
    const value = await transactionClient.run(client, async () => {
      const result = await work(observedClient);
      await client.query("COMMIT");
      if (observed && identity) {
        finishObservedTransaction(observed.scope, observed.operation, identity, "committed",
          Math.max(0, performance.now() - started));
      }
      return result;
    });
    return value;
  } catch (cause) {
    failure = cause instanceof Error ? cause : new Error(String(cause));
    let outcome: "rolled_back" | "cleanup_failed" = "rolled_back";
    try {
      await client.query("ROLLBACK");
    } catch {
      outcome = "cleanup_failed";
    }
    if (observed && identity) {
      finishObservedTransaction(observed.scope, observed.operation, identity, outcome,
        Math.max(0, performance.now() - started),
        (cause as { code?: string })?.code);
    }
    throw cause;
  } finally {
    // A query whose client-side timeout already fired can still answer on the
    // wire, so a failed unit of work cannot lend its client to the next
    // checkout: releasing with the error destroys the connection instead.
    client.release(failure);
  }
}

/** Closes every pool. Used by the CLI and tests; long-lived servers keep them open. */
export async function closeMemoryDb(): Promise<void> {
  const handles = [...pools.values()];
  pools.clear();
  ready.clear();
  await Promise.all(handles.map((handle) => handle.end()));
}

/** Closes one database pool without interrupting concurrent tenant work. */
export async function closeMemoryDatabase(connectionString: string): Promise<void> {
  const key = libpqCompatibleUrl(connectionString);
  const keys = [key, `coordination:${key}`, `background:${key}`];
  const handles = keys.flatMap(poolKey => {
    const handle = pools.get(poolKey);
    pools.delete(poolKey);
    return handle ? [handle] : [];
  });
  ready.delete(key);
  retireDatabaseObserver(key);
  await Promise.all(handles.map(async handle => {
    await waitForTenantScopes(handle);
    await handle.end();
  }));
}
