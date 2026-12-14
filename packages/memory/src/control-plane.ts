import { assertTestDatabaseBoundary, databasePoolIdleMs } from "./test-database-boundary";
import { EDITION_CONTROL_PLANE_SCHEMA } from "./edition";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { Client, Pool, type PoolClient, type QueryResultRow } from "pg";
import { matchTrustedDirectoryMembers } from "./member-matching";
import { CONNECTION_TIMEOUT_MS, DATABASE_POOL_IDLE_MS, QUERY_TIMEOUT_MS, closeMemoryDatabase, configuredPoolSize, libpqCompatibleUrl, memoryConnectionString, timedQuery, transaction, withTenantDatabase } from "./db";
import { memoryDatabaseConfigured, singleTenantMode, TenantCapacityError } from "./single-tenant";
import { beginTransaction, DEFAULT_TRANSACTION_SETTINGS, OPERATOR_TRANSACTION_SETTINGS } from "./transaction-settings";
import { beginObservedTransaction, currentDatabaseDiagnostics, finishObservedTransaction, wrapObservedClient, type TransactionIdentity } from "./database-diagnostics";
import { ensureSchema } from "./schema";
import { SELFHOST_AUTH_SCHEMA, validateSelfhostAuthSchema } from "./selfhost-auth-schema";
import { clearReadScope, scopedRead } from "./read-scope";
import { open, seal } from "./seal";
import type { PreviewSlackSlotId } from "./edition-preview";
import { lockBrowserLoginOwner, browserLoginMembershipPredicate } from "./browser-login-authority";

// Refuse unsafe direct test invocations before their before-hooks can write via pg.
assertTestDatabaseBoundary();

/**
 * How long a memoized status-gated read (tenant row, binding, executor
 * endpoint) may serve inside a long-lived turn before it re-runs. Shorter
 * turns never pay a second read; a turn that outlives the bound still
 * observes a suspension made mid-turn within this window rather than at the
 * next send.
 */
const STATUS_READ_FRESH_MS = 30_000;

/**
 * The control plane is the one database puffle owns rather than a customer, and
 * it holds no customer content: who the tenants are, which database each one's
 * memory lives in, and which external address belongs to which tenant. Every
 * inbound message arrives naming an address rather than a tenant (a slack team
 * id or a mailbox), so this lookup has to happen before the
 * tenant's own database can be opened, which is exactly why it cannot live
 * inside a tenant database.
 *
 * `PRIMARY KEY (channel, external_id)` is the whole isolation story: a slack
 * workspace belongs to exactly one tenant, and there is no state in which two
 * tenants answer the same inbox. Rebinding an address moves it, which is an
 * administrative act and not something an inbound message can cause.
 */
export const CONTROL_PLANE_SCHEMA = `
-- Secrets the deployment generates for itself on first boot, so a self-hosted
-- install never has to hand-roll values only the app consumes. An environment
-- variable always wins over a stored row.
CREATE TABLE IF NOT EXISTS deployment_bootstrap (
  name TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Operator-only delivery metadata. No messages, customer data, or raw trace ids.
-- Workspace identity is attached only by verified runtime callers. Platform
-- drain records have no workspace identity. These rows never reach model tools.
CREATE TABLE IF NOT EXISTS operator_incident_events (
  environment TEXT NOT NULL,
  occurrence_id TEXT NOT NULL,
  org_id TEXT,
  fingerprint TEXT NOT NULL,
  failure_code TEXT NOT NULL,
  operation TEXT NOT NULL,
  severity TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (environment, occurrence_id)
);
CREATE INDEX IF NOT EXISTS operator_incident_events_window
  ON operator_incident_events (environment, fingerprint, created_at);
CREATE TABLE IF NOT EXISTS operator_incident_notices (
  environment TEXT NOT NULL,
  notice_key TEXT NOT NULL,
  next_notice_at TIMESTAMPTZ NOT NULL,
  occurrences INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (environment, notice_key)
);

-- Signed platform request metadata only. Recovery can arrive in a later drain
-- delivery or on another replica; never retain log messages or tenant content.
CREATE TABLE IF NOT EXISTS operator_workflow_requests (
  environment TEXT NOT NULL,
  request_key TEXT NOT NULL,
  request_id TEXT NOT NULL,
  deployment_id TEXT NOT NULL,
  route TEXT NOT NULL,
  failure_code TEXT,
  first_failure_at TIMESTAMPTZ,
  last_failure_at TIMESTAMPTZ,
  recovered_at TIMESTAMPTZ,
  processed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (environment, request_key)
);
-- Opaque runtime task identity only. The sweep verifies ownership and reads
-- results/receipts from the tenant store; content never enters this table.
ALTER TABLE operator_workflow_requests ADD COLUMN IF NOT EXISTS task JSONB;
ALTER TABLE operator_workflow_requests ADD COLUMN IF NOT EXISTS task_conflict BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE operator_workflow_requests ADD COLUMN IF NOT EXISTS account_scope JSONB;
ALTER TABLE operator_workflow_requests ADD COLUMN IF NOT EXISTS account_conflict BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE operator_workflow_requests ADD COLUMN IF NOT EXISTS request_diagnostics JSONB;
ALTER TABLE operator_workflow_requests ADD COLUMN IF NOT EXISTS next_check_at TIMESTAMPTZ NOT NULL DEFAULT now();
CREATE INDEX IF NOT EXISTS operator_workflow_requests_account_retry
  ON operator_workflow_requests (environment, next_check_at, last_failure_at, request_key)
  WHERE processed_at IS NULL AND failure_code IS NOT NULL;
CREATE INDEX IF NOT EXISTS operator_workflow_requests_pending
  ON operator_workflow_requests (environment, last_failure_at)
  WHERE processed_at IS NULL AND failure_code IS NOT NULL;
CREATE INDEX IF NOT EXISTS operator_workflow_requests_retention
  ON operator_workflow_requests (environment, created_at);

CREATE TABLE IF NOT EXISTS tenants (
  tenant_id TEXT PRIMARY KEY,
  postgres_url TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS chat_default_visibility TEXT NOT NULL DEFAULT 'private'
  CHECK (chat_default_visibility IN ('private', 'workspace'));

CREATE TABLE IF NOT EXISTS preview_environments (
  id UUID PRIMARY KEY,
  pr_number INTEGER NOT NULL CHECK (pr_number > 0),
  generation INTEGER NOT NULL CHECK (generation > 0),
  clerk_organization_id TEXT UNIQUE,
  tenant_id TEXT UNIQUE REFERENCES tenants (tenant_id),
  github_login TEXT NOT NULL,
  git_sha TEXT NOT NULL,
  executor_bound_at TIMESTAMPTZ,
  state TEXT NOT NULL CHECK (state IN ('creating', 'ready', 'cleaning', 'deleted', 'failed')),
  seed_version INTEGER,
  failure_code TEXT,
  failed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  deleted_at TIMESTAMPTZ,
  UNIQUE (pr_number, generation)
);
ALTER TABLE preview_environments ADD COLUMN IF NOT EXISTS failure_code TEXT;
ALTER TABLE preview_environments ADD COLUMN IF NOT EXISTS failed_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS preview_environments_by_pr
  ON preview_environments (pr_number, generation DESC);

CREATE TABLE IF NOT EXISTS preview_deployments (
  id UUID PRIMARY KEY,
  preview_environment_id UUID NOT NULL REFERENCES preview_environments (id),
  attempt_id UUID NOT NULL,
  git_sha TEXT NOT NULL,
  vercel_deployment_id TEXT,
  deployment_url TEXT,
  state TEXT NOT NULL CHECK (state IN ('creating', 'current', 'superseded', 'deleted')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  deleted_at TIMESTAMPTZ,
  UNIQUE (preview_environment_id, attempt_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS preview_deployments_one_current
  ON preview_deployments (preview_environment_id) WHERE state = 'current';
CREATE UNIQUE INDEX IF NOT EXISTS preview_deployments_vercel_id_unique
  ON preview_deployments (vercel_deployment_id) WHERE vercel_deployment_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS preview_deployments_by_environment
  ON preview_deployments (preview_environment_id, created_at);

CREATE TABLE IF NOT EXISTS preview_native_slack_lane (
  singleton BOOLEAN PRIMARY KEY DEFAULT true CHECK (singleton),
  preview_environment_id UUID NOT NULL REFERENCES preview_environments (id),
  tenant_id TEXT NOT NULL REFERENCES tenants (tenant_id),
  generation INTEGER NOT NULL CHECK (generation > 0),
  current_deployment_id TEXT,
  pending_deployment_id TEXT,
  pending_cleanup_tenant_id TEXT REFERENCES tenants (tenant_id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (current_deployment_id IS NULL OR length(current_deployment_id) > 0),
  CHECK (pending_deployment_id IS NULL OR length(pending_deployment_id) > 0),
  CHECK (pending_cleanup_tenant_id IS NULL OR length(pending_cleanup_tenant_id) > 0)
);
ALTER TABLE preview_native_slack_lane
  ADD COLUMN IF NOT EXISTS pending_cleanup_tenant_id TEXT REFERENCES tenants (tenant_id);

CREATE TABLE IF NOT EXISTS preview_slack_slots (
  slot_id TEXT PRIMARY KEY CHECK (slot_id IN ('slot-1', 'slot-2', 'slot-3', 'slot-4')),
  slack_team_id TEXT NOT NULL CHECK (length(slack_team_id) > 0),
  slack_app_id TEXT NOT NULL UNIQUE CHECK (length(slack_app_id) > 0),
  alias TEXT NOT NULL UNIQUE CHECK (length(alias) > 0),
  bot_handle TEXT NOT NULL CHECK (length(bot_handle) > 0),
  enabled BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS preview_slack_slot_assignments (
  slot_id TEXT NOT NULL UNIQUE REFERENCES preview_slack_slots (slot_id),
  preview_environment_id UUID NOT NULL UNIQUE REFERENCES preview_environments (id),
  assignment_id UUID NOT NULL UNIQUE,
  tenant_id TEXT NOT NULL REFERENCES tenants (tenant_id),
  generation INTEGER NOT NULL CHECK (generation > 0),
  desired_git_sha TEXT NOT NULL CHECK (desired_git_sha ~ '^[0-9a-f]{40}$'),
  attempt_id UUID NOT NULL,
  revision INTEGER NOT NULL CHECK (revision > 0),
  state TEXT NOT NULL CHECK (state IN ('reserved', 'pending', 'current', 'releasing')),
  current_deployment_id TEXT,
  pending_deployment_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (current_deployment_id IS NULL OR length(current_deployment_id) > 0),
  CHECK (pending_deployment_id IS NULL OR length(pending_deployment_id) > 0)
);
CREATE INDEX IF NOT EXISTS preview_slack_slot_assignments_by_environment
  ON preview_slack_slot_assignments (preview_environment_id);
CREATE INDEX IF NOT EXISTS preview_slack_slot_assignments_current_by_slot
  ON preview_slack_slot_assignments (slot_id) WHERE state = 'current';

CREATE TABLE IF NOT EXISTS retired_workspaces (
  tenant_id TEXT PRIMARY KEY,
  reason TEXT NOT NULL,
  retired_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE retired_workspaces ADD COLUMN IF NOT EXISTS detail JSONB;

CREATE TABLE IF NOT EXISTS user_entitlements (
  clerk_user_id TEXT NOT NULL,
  entitlement TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'revoked')),
  source TEXT NOT NULL,
  source_version BIGINT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (clerk_user_id, entitlement)
);
ALTER TABLE user_entitlements ADD COLUMN IF NOT EXISTS source_version BIGINT NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS email_domain_organizations (
  email_domain TEXT PRIMARY KEY,
  clerk_organization_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS user_domain_placements (
  clerk_user_id TEXT PRIMARY KEY,
  source_version BIGINT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

${EDITION_CONTROL_PLANE_SCHEMA}
CREATE TABLE IF NOT EXISTS clerk_membership_events (
  tenant_id TEXT NOT NULL REFERENCES tenants (tenant_id) ON DELETE CASCADE,
  clerk_user_id TEXT NOT NULL,
  source_version BIGINT NOT NULL,
  active BOOLEAN,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, clerk_user_id)
);
ALTER TABLE clerk_membership_events ADD COLUMN IF NOT EXISTS active BOOLEAN;

CREATE TABLE IF NOT EXISTS channel_bindings (
  channel TEXT NOT NULL,
  external_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL REFERENCES tenants (tenant_id) ON DELETE CASCADE,
  display_name TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (channel, external_id)
);
ALTER TABLE channel_bindings ADD COLUMN IF NOT EXISTS display_name TEXT;
CREATE INDEX IF NOT EXISTS channel_bindings_by_tenant ON channel_bindings (tenant_id);

-- A person's linked WhatsApp, reached through the platform Unipile account.
-- Keyed by the Unipile account id so an inbound event finds its owner; the
-- account is personal, so it carries the member as well as the workspace.
CREATE TABLE IF NOT EXISTS whatsapp_links (
  account_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants (tenant_id) ON DELETE CASCADE,
  clerk_user_id TEXT NOT NULL,
  display_name TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS whatsapp_links_by_member ON whatsapp_links (tenant_id, clerk_user_id);
-- A Unipile account whose link was removed, by disconnect, replacement or
-- workspace erasure, stays connected to the person's phone until Unipile
-- deletes it. Queued here in the same transaction, and drained until done.
CREATE TABLE IF NOT EXISTS whatsapp_account_cleanups (
  account_id TEXT PRIMARY KEY,
  queued_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- When a delete last failed, so accounts that keep failing go to the back
-- of the queue instead of starving newer ones.
ALTER TABLE whatsapp_account_cleanups ADD COLUMN IF NOT EXISTS attempted_at TIMESTAMPTZ;
CREATE OR REPLACE FUNCTION queue_whatsapp_account_cleanup() RETURNS trigger AS $$
BEGIN
  INSERT INTO whatsapp_account_cleanups (account_id) VALUES (OLD.account_id) ON CONFLICT DO NOTHING;
  DELETE FROM whatsapp_inbound_messages WHERE account_id = OLD.account_id;
  RETURN OLD;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS whatsapp_link_removed ON whatsapp_links;
CREATE TRIGGER whatsapp_link_removed AFTER DELETE ON whatsapp_links
  FOR EACH ROW EXECUTE FUNCTION queue_whatsapp_account_cleanup();
-- The member's latest link page, so status can tell waiting for a scan from a
-- failed or expired link. Holds the page's nonce and outcome only.
CREATE TABLE IF NOT EXISTS whatsapp_link_attempts (
  tenant_id TEXT NOT NULL REFERENCES tenants (tenant_id) ON DELETE CASCADE,
  clerk_user_id TEXT NOT NULL,
  nonce TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  outcome TEXT NOT NULL DEFAULT 'pending' CHECK (outcome IN ('pending', 'failed', 'linked')),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, clerk_user_id)
);
-- One row per approved send, keyed by its tool call, so a replayed call never
-- sends twice. Holds ids and an outcome only, never the message.
CREATE TABLE IF NOT EXISTS whatsapp_sends (
  tenant_id TEXT NOT NULL REFERENCES tenants (tenant_id) ON DELETE CASCADE,
  session_id TEXT NOT NULL,
  call_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'sending' CHECK (status IN ('sending', 'sent', 'failed')),
  message_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, session_id, call_id)
);
-- Each WhatsApp message Puffle acted on, so a webhook Unipile delivers twice
-- starts one turn. Holds ids only, never the message.
CREATE TABLE IF NOT EXISTS whatsapp_inbound_messages (
  account_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, message_id)
);
-- Which deployment is registering its Unipile message webhook right now, so
-- two workers or members linking at once register it once.
CREATE TABLE IF NOT EXISTS whatsapp_webhook_setups (
  request_url TEXT PRIMARY KEY,
  claimed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS channel_credentials (
  channel TEXT NOT NULL,
  external_id TEXT NOT NULL,
  sealed_secret TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (channel, external_id)
);

CREATE TABLE IF NOT EXISTS slack_member_registry_syncs (
  tenant_id TEXT NOT NULL REFERENCES tenants (tenant_id) ON DELETE CASCADE,
  team_id TEXT NOT NULL,
  clerk_organization_id TEXT,
  state TEXT NOT NULL CHECK (state IN ('pending', 'complete', 'stale', 'failed')),
  source_version BIGINT NOT NULL DEFAULT 0,
  last_completed_at TIMESTAMPTZ,
  failure_code TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, team_id)
);
ALTER TABLE slack_member_registry_syncs ADD COLUMN IF NOT EXISTS clerk_organization_id TEXT;
ALTER TABLE slack_member_registry_syncs ADD COLUMN IF NOT EXISTS active_human_count INTEGER CHECK (active_human_count >= 0);
ALTER TABLE slack_member_registry_syncs ADD COLUMN IF NOT EXISTS active_humans JSONB CHECK (jsonb_typeof(active_humans) = 'array');
ALTER TABLE slack_member_registry_syncs ADD COLUMN IF NOT EXISTS directory_source_version BIGINT;
ALTER TABLE slack_member_registry_syncs ADD COLUMN IF NOT EXISTS directory_completed_at TIMESTAMPTZ;
ALTER TABLE slack_member_registry_syncs
  ADD COLUMN IF NOT EXISTS preview_slot_id TEXT REFERENCES preview_slack_slots (slot_id);
ALTER TABLE slack_member_registry_syncs
  ADD COLUMN IF NOT EXISTS preview_environment_id UUID REFERENCES preview_environments (id);
ALTER TABLE slack_member_registry_syncs
  ADD COLUMN IF NOT EXISTS preview_generation INTEGER CHECK (preview_generation > 0);
ALTER TABLE slack_member_registry_syncs
  ADD COLUMN IF NOT EXISTS preview_deployment_id TEXT CHECK (preview_deployment_id IS NULL OR length(preview_deployment_id) > 0);

CREATE TABLE IF NOT EXISTS slack_member_registry (
  tenant_id TEXT NOT NULL REFERENCES tenants (tenant_id) ON DELETE CASCADE,
  team_id TEXT NOT NULL,
  slack_user_id TEXT NOT NULL,
  display_name TEXT,
  email TEXT,
  slack_active BOOLEAN NOT NULL DEFAULT true,
  clerk_user_id TEXT,
  clerk_organization_id TEXT,
  clerk_role TEXT,
  clerk_permissions JSONB NOT NULL DEFAULT '[]'::jsonb,
  clerk_active BOOLEAN, -- NULL keeps legacy authorization conservative until refreshed.
  state TEXT NOT NULL CHECK (state IN ('pending', 'approved', 'rejected', 'unmatched', 'revoked')),
  slack_source_version BIGINT NOT NULL DEFAULT 0,
  clerk_source_version BIGINT NOT NULL DEFAULT 0,
  slack_updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  clerk_updated_at TIMESTAMPTZ,
  approved_by TEXT,
  approved_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, team_id, slack_user_id),
  CHECK ((clerk_user_id IS NULL AND clerk_organization_id IS NULL AND clerk_role IS NULL) OR
         (clerk_user_id IS NOT NULL AND clerk_organization_id IS NOT NULL AND clerk_role IS NOT NULL))
);
ALTER TABLE slack_member_registry ADD COLUMN IF NOT EXISTS clerk_active BOOLEAN;
CREATE UNIQUE INDEX IF NOT EXISTS slack_member_registry_one_mapping
  ON slack_member_registry (tenant_id, team_id, clerk_user_id)
  WHERE clerk_user_id IS NOT NULL AND state IN ('pending', 'approved', 'rejected');
CREATE INDEX IF NOT EXISTS slack_member_registry_by_clerk_member
  ON slack_member_registry (tenant_id, clerk_user_id);

CREATE TABLE IF NOT EXISTS tenant_model_connections (
  tenant_id TEXT NOT NULL REFERENCES tenants (tenant_id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  external_connection_id TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  plan_type TEXT,
  connected_by_principal TEXT NOT NULL,
  connected_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  state_created_at TIMESTAMPTZ,
  last_error_code TEXT,
  attempt_number BIGINT NOT NULL DEFAULT 1,
  service_tier TEXT NOT NULL DEFAULT 'linked_codex',
  PRIMARY KEY (tenant_id, connected_by_principal, provider)
);
CREATE INDEX IF NOT EXISTS tenant_model_connections_by_external_id ON tenant_model_connections (external_connection_id);
ALTER TABLE tenant_model_connections
  ADD COLUMN IF NOT EXISTS service_tier TEXT NOT NULL DEFAULT 'linked_codex';
ALTER TABLE tenant_model_connections ADD COLUMN IF NOT EXISTS adapter TEXT;
UPDATE tenant_model_connections
   SET adapter = 'pattystack_legacy'
 WHERE adapter IS NULL;
ALTER TABLE tenant_model_connections ALTER COLUMN adapter SET DEFAULT 'pattystack_legacy';
ALTER TABLE tenant_model_connections ALTER COLUMN adapter SET NOT NULL;
UPDATE tenant_model_connections
   SET status = 'reauthentication_required',
       last_error_code = 'codex_adapter_changed',
       updated_at = now()
 WHERE adapter = 'pattystack_legacy'
   AND status IN ('active', 'rate_limited', 'pending', 'revoking');
DO $$
DECLARE
  primary_key_name TEXT;
  primary_key_columns TEXT[];
BEGIN
  SELECT constraint_name,
         array_agg(column_name ORDER BY ordinal_position)
    INTO primary_key_name, primary_key_columns
    FROM information_schema.table_constraints AS constraints
    JOIN information_schema.key_column_usage AS columns
      USING (constraint_catalog, constraint_schema, constraint_name, table_catalog, table_schema, table_name)
   WHERE constraints.table_schema = current_schema()
     AND constraints.table_name = 'tenant_model_connections'
     AND constraints.constraint_type = 'PRIMARY KEY'
   GROUP BY constraint_name;

  IF primary_key_columns IS DISTINCT FROM ARRAY['tenant_id', 'connected_by_principal', 'provider'] THEN
    IF primary_key_name IS NOT NULL THEN
      EXECUTE format('ALTER TABLE tenant_model_connections DROP CONSTRAINT %I', primary_key_name);
    END IF;
    ALTER TABLE tenant_model_connections ADD PRIMARY KEY (tenant_id, connected_by_principal, provider);
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS tenant_model_connection_states (
  state TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  claimed BOOLEAN NOT NULL DEFAULT false,
  claimed_at TIMESTAMPTZ,
  external_login_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  attempt_number BIGINT NOT NULL
);
ALTER TABLE tenant_model_connection_states ADD COLUMN IF NOT EXISTS claimed BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE tenant_model_connection_states ADD COLUMN IF NOT EXISTS claimed_at TIMESTAMPTZ;
ALTER TABLE tenant_model_connection_states ADD COLUMN IF NOT EXISTS external_login_id TEXT;
CREATE INDEX IF NOT EXISTS tenant_model_connection_states_by_tenant ON tenant_model_connection_states (tenant_id);
CREATE INDEX IF NOT EXISTS tenant_model_connection_states_by_tenant_claimed ON tenant_model_connection_states (tenant_id, claimed);

CREATE TABLE IF NOT EXISTS tenant_model_connection_revocations (
  token TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  principal_id TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL,
  result TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at TIMESTAMPTZ,
  failed_at TIMESTAMPTZ,
  last_error TEXT
);
ALTER TABLE tenant_model_connection_revocations ADD COLUMN IF NOT EXISTS principal_id TEXT NOT NULL DEFAULT '';
ALTER TABLE tenant_model_connection_revocations ADD COLUMN IF NOT EXISTS adapter TEXT;
UPDATE tenant_model_connection_revocations
   SET adapter = 'pattystack_legacy'
 WHERE adapter IS NULL;
ALTER TABLE tenant_model_connection_revocations ALTER COLUMN adapter SET DEFAULT 'pattystack_legacy';
ALTER TABLE tenant_model_connection_revocations ALTER COLUMN adapter SET NOT NULL;
CREATE INDEX IF NOT EXISTS tenant_model_connection_revocations_by_tenant ON tenant_model_connection_revocations (tenant_id);
CREATE INDEX IF NOT EXISTS tenant_model_connection_revocations_by_tenant_principal ON tenant_model_connection_revocations (tenant_id, principal_id);
CREATE INDEX IF NOT EXISTS tenant_model_connection_revocations_pending ON tenant_model_connection_revocations (tenant_id, principal_id) WHERE completed_at IS NULL;

CREATE TABLE IF NOT EXISTS user_model_connections (
  principal_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'disconnected',
  generation BIGINT NOT NULL DEFAULT 0,
  outcome_version BIGINT NOT NULL DEFAULT 0,
  secret_locator TEXT,
  plan_type TEXT,
  account_label TEXT,
  last_error_code TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (principal_id, provider)
);
ALTER TABLE user_model_connections ADD COLUMN IF NOT EXISTS usage_snapshot JSONB;

CREATE TABLE IF NOT EXISTS user_model_connection_attempts (
  attempt_id TEXT PRIMARY KEY,
  principal_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  generation BIGINT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  outcome_version BIGINT NOT NULL DEFAULT 0,
  expires_at TIMESTAMPTZ NOT NULL,
  challenge_url TEXT,
  user_code TEXT,
  lease_token TEXT,
  lease_expires_at TIMESTAMPTZ,
  last_error_code TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (principal_id, provider, generation)
);
CREATE INDEX IF NOT EXISTS user_model_connection_attempts_claimable
  ON user_model_connection_attempts (status, lease_expires_at, created_at);

CREATE TABLE IF NOT EXISTS user_model_connection_revocations (
  revocation_id TEXT PRIMARY KEY,
  principal_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  generation BIGINT NOT NULL,
  secret_locator TEXT,
  reason_code TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  lease_token TEXT,
  lease_expires_at TIMESTAMPTZ,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  last_error_code TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at TIMESTAMPTZ,
  UNIQUE (principal_id, provider, generation, reason_code)
);
CREATE INDEX IF NOT EXISTS user_model_connection_revocations_claimable
  ON user_model_connection_revocations (status, lease_expires_at, created_at);
CREATE TABLE IF NOT EXISTS user_model_connection_deletions (
  principal_id TEXT PRIMARY KEY,
  source_version BIGINT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS user_model_credentials (
  principal_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  generation BIGINT NOT NULL CHECK (generation > 0),
  locator TEXT NOT NULL UNIQUE,
  sealed_credential TEXT NOT NULL,
  revision BIGINT NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (principal_id, provider, generation)
);
ALTER TABLE user_model_credentials ADD COLUMN IF NOT EXISTS revision BIGINT NOT NULL DEFAULT 1;

-- One person's browser logins, carried from one of their computers to the next.
-- A session cookie is a live credential, so it cannot be kept on the computer's
-- own disk or on the durable disk mounted into it: both are readable from inside
-- the machine the model runs in. The rows are sealed here, opened in the runtime
-- process, and pushed into chrome from there. One row per site, because two
-- chats are awake at once often enough that a single row would mean the second
-- one to finish erases the first one's login.
CREATE TABLE IF NOT EXISTS person_browser_logins (
  tenant_id TEXT NOT NULL REFERENCES tenants (tenant_id) ON DELETE CASCADE,
  principal_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('site', 'profile')),
  site TEXT NOT NULL,
  sealed_login TEXT,
  confirmed_version BIGINT NOT NULL DEFAULT 0,
  intent_version BIGINT NOT NULL DEFAULT 0,
  pending_intent_token TEXT,
  pending_session_id TEXT,
  removal_epoch BIGINT NOT NULL DEFAULT 0,
  removal_status TEXT CHECK (removal_status IN ('pending', 'completed')),
  removal_updated_at TIMESTAMPTZ,
  fresh_confirmation_id TEXT,
  fresh_verified_version BIGINT,
  fresh_verified_removal_epoch BIGINT,
  reuse_unsupported_confirmed_version BIGINT,
  reuse_unsupported_removal_epoch BIGINT,
  reuse_unsupported_intent_version BIGINT,
  access_problem_id TEXT,
  access_problem_origin TEXT,
  access_problem_first_failure_token TEXT,
  access_problem_confirmed_version BIGINT,
  access_problem_removal_epoch BIGINT,
  access_problem_created_at TIMESTAMPTZ,
  access_problem_resolved_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, principal_id, kind, site)
);
ALTER TABLE person_browser_logins ALTER COLUMN sealed_login DROP NOT NULL;
ALTER TABLE person_browser_logins ADD COLUMN IF NOT EXISTS confirmed_version BIGINT NOT NULL DEFAULT 0;
ALTER TABLE person_browser_logins ADD COLUMN IF NOT EXISTS intent_version BIGINT NOT NULL DEFAULT 0;
ALTER TABLE person_browser_logins ADD COLUMN IF NOT EXISTS pending_intent_token TEXT;
ALTER TABLE person_browser_logins ADD COLUMN IF NOT EXISTS pending_session_id TEXT;
ALTER TABLE person_browser_logins ADD COLUMN IF NOT EXISTS removal_epoch BIGINT NOT NULL DEFAULT 0;
ALTER TABLE person_browser_logins ADD COLUMN IF NOT EXISTS removal_status TEXT CHECK (removal_status IN ('pending', 'completed'));
ALTER TABLE person_browser_logins ADD COLUMN IF NOT EXISTS removal_updated_at TIMESTAMPTZ;
ALTER TABLE person_browser_logins ADD COLUMN IF NOT EXISTS fresh_confirmation_id TEXT;
ALTER TABLE person_browser_logins ADD COLUMN IF NOT EXISTS fresh_verified_version BIGINT;
ALTER TABLE person_browser_logins ADD COLUMN IF NOT EXISTS fresh_verified_removal_epoch BIGINT;
ALTER TABLE person_browser_logins ADD COLUMN IF NOT EXISTS reuse_unsupported_confirmed_version BIGINT;
ALTER TABLE person_browser_logins ADD COLUMN IF NOT EXISTS reuse_unsupported_removal_epoch BIGINT;
ALTER TABLE person_browser_logins ADD COLUMN IF NOT EXISTS reuse_unsupported_intent_version BIGINT;
ALTER TABLE person_browser_logins ADD COLUMN IF NOT EXISTS access_problem_id TEXT;
ALTER TABLE person_browser_logins ADD COLUMN IF NOT EXISTS access_problem_origin TEXT;
ALTER TABLE person_browser_logins ADD COLUMN IF NOT EXISTS access_problem_first_failure_token TEXT;
ALTER TABLE person_browser_logins ADD COLUMN IF NOT EXISTS access_problem_confirmed_version BIGINT;
ALTER TABLE person_browser_logins ADD COLUMN IF NOT EXISTS access_problem_removal_epoch BIGINT;
ALTER TABLE person_browser_logins ADD COLUMN IF NOT EXISTS access_problem_created_at TIMESTAMPTZ;
ALTER TABLE person_browser_logins ADD COLUMN IF NOT EXISTS access_problem_resolved_at TIMESTAMPTZ;
CREATE TABLE IF NOT EXISTS browser_login_sessions (
  org_id TEXT NOT NULL REFERENCES tenants (tenant_id) ON DELETE CASCADE,
  session_id TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  phase TEXT NOT NULL DEFAULT 'available',
  sealed_challenge TEXT,
  revision BIGINT NOT NULL DEFAULT 1,
  operation_token TEXT,
  operation_expires_at TIMESTAMPTZ,
  cancellation_pending BOOLEAN NOT NULL DEFAULT false,
  browser_generation BIGINT,
  selected_target TEXT,
  startup_token TEXT,
  sealed_copy_snapshot TEXT,
  sealed_copy_versions TEXT,
  sealed_copy_removal_epochs TEXT,
  outcome_unknown_call_id TEXT,
  outcome_unknown_origin TEXT,
  site_login_site TEXT,
  site_intent_token TEXT,
  site_intent_version BIGINT,
  PRIMARY KEY (org_id, session_id)
);
ALTER TABLE browser_login_sessions ADD COLUMN IF NOT EXISTS cancellation_pending BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE browser_login_sessions ADD COLUMN IF NOT EXISTS browser_generation BIGINT;
ALTER TABLE browser_login_sessions ADD COLUMN IF NOT EXISTS selected_target TEXT;
ALTER TABLE browser_login_sessions ADD COLUMN IF NOT EXISTS startup_token TEXT;
ALTER TABLE browser_login_sessions ADD COLUMN IF NOT EXISTS sealed_copy_snapshot TEXT;
ALTER TABLE browser_login_sessions ADD COLUMN IF NOT EXISTS sealed_copy_versions TEXT;
ALTER TABLE browser_login_sessions ADD COLUMN IF NOT EXISTS site_login_site TEXT;
ALTER TABLE browser_login_sessions ADD COLUMN IF NOT EXISTS site_intent_token TEXT;
ALTER TABLE browser_login_sessions ADD COLUMN IF NOT EXISTS site_intent_version BIGINT;
ALTER TABLE browser_login_sessions ADD COLUMN IF NOT EXISTS stopping_generation BIGINT;
ALTER TABLE browser_login_sessions ADD COLUMN IF NOT EXISTS sealed_copy_removal_epochs TEXT;
ALTER TABLE browser_login_sessions ADD COLUMN IF NOT EXISTS outcome_unknown_call_id TEXT;
ALTER TABLE browser_login_sessions ADD COLUMN IF NOT EXISTS outcome_unknown_origin TEXT;

CREATE TABLE IF NOT EXISTS tenant_browser_login_keys (
  tenant_id TEXT PRIMARY KEY REFERENCES tenants(tenant_id) ON DELETE CASCADE,
  sealed_key TEXT NOT NULL,
  migrated BOOLEAN NOT NULL DEFAULT false
);
-- Older servers must not recreate deployment-encrypted copies after cutover.
CREATE OR REPLACE FUNCTION reject_migrated_browser_login_write() RETURNS trigger AS $$
DECLARE browser_tenant TEXT;
BEGIN
  browser_tenant := CASE WHEN TG_TABLE_NAME = 'person_browser_logins' THEN to_jsonb(NEW)->>'tenant_id'
                        ELSE to_jsonb(NEW)->>'org_id' END;
  PERFORM pg_advisory_xact_lock(hashtextextended('browser-login-migration:' || browser_tenant,0));
  IF EXISTS (SELECT 1 FROM tenant_browser_login_keys WHERE tenant_id=browser_tenant AND migrated) THEN
    RAISE EXCEPTION 'browser login storage moved to tenant database';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS migrated_browser_login_write ON person_browser_logins;
CREATE TRIGGER migrated_browser_login_write BEFORE INSERT OR UPDATE ON person_browser_logins
  FOR EACH ROW EXECUTE FUNCTION reject_migrated_browser_login_write();
DROP TRIGGER IF EXISTS migrated_browser_login_write ON browser_login_sessions;
CREATE TRIGGER migrated_browser_login_write BEFORE INSERT OR UPDATE ON browser_login_sessions
  FOR EACH ROW EXECUTE FUNCTION reject_migrated_browser_login_write();

-- One executor per customer, and at most one: the self-hosted executor server
-- is a single-organization product, so the address and key are properties of
-- the tenant rather than rows it can accumulate. The key is sealed here and
-- opened only in the runtime process.
CREATE TABLE IF NOT EXISTS tenant_executor (
  tenant_id TEXT PRIMARY KEY REFERENCES tenants (tenant_id) ON DELETE CASCADE,
  url TEXT NOT NULL,
  sealed_key TEXT,
  binding_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE tenant_executor ADD COLUMN IF NOT EXISTS binding_id TEXT;
UPDATE tenant_executor SET binding_id = 'legacy' WHERE binding_id IS NULL;
ALTER TABLE tenant_executor ALTER COLUMN binding_id SET NOT NULL;
ALTER TABLE tenant_executor ADD COLUMN IF NOT EXISTS delegation_audience TEXT;

-- A tenant on the embedded Executor (v2) has no executor server: its connectors
-- live in its own tenant database. This row holds the key that encrypts those
-- connectors' credentials, sealed here and opened only in the runtime. The key
-- outlives the enabled flag: disabling and re-enabling v2 must not orphan
-- credentials encrypted under the first key.
CREATE TABLE IF NOT EXISTS tenant_executor_v2 (
  tenant_id TEXT PRIMARY KEY REFERENCES tenants (tenant_id) ON DELETE CASCADE,
  sealed_credential_key TEXT NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- An Executor may renew only the GitHub installation it was explicitly given.
-- The random broker credential is stored as a hash, never as a provider token.
CREATE TABLE IF NOT EXISTS executor_github_grants (
  id UUID PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants (tenant_id) ON DELETE CASCADE,
  binding_id TEXT NOT NULL,
  secret_hash TEXT NOT NULL,
  installation_id TEXT NOT NULL,
  connection_owner TEXT NOT NULL CHECK (connection_owner IN ('org', 'user')),
  connection_name TEXT NOT NULL,
  member_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Who is currently giving one customer an executor. The runtime is serverless,
-- so two requests can want an executor for the same customer at the same moment
-- and neither can see the other's work: this row is the thing they contend for,
-- and the loser waits rather than booting a second instance holding the same
-- customer's credentials. instance_key is what the host is asked to create,
-- derived from the customer and never reused, so asking twice with it is asking
-- for the one instance again.
CREATE TABLE IF NOT EXISTS executor_provisioning (
  tenant_id TEXT PRIMARY KEY REFERENCES tenants (tenant_id) ON DELETE CASCADE,
  instance_key TEXT NOT NULL UNIQUE,
  state TEXT NOT NULL CHECK (state IN ('pending', 'working', 'ready', 'failed')),
  host_instance_id TEXT,
  url TEXT,
  claim_token TEXT,
  claim_generation BIGINT NOT NULL DEFAULT 0,
  claimed_at TIMESTAMPTZ,
  failure_code TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  ready_at TIMESTAMPTZ
);
-- Puffle does not mint keys on a customer's executor: the instance mints one for
-- itself at boot and enrols with it, so there is no key here that an attempt
-- could create and then forget. The columns that tracked such keys are dropped
-- rather than left unread.
ALTER TABLE executor_provisioning DROP COLUMN IF EXISTS minted_generation;
ALTER TABLE executor_provisioning DROP COLUMN IF EXISTS key_audit_due;
ALTER TABLE executor_provisioning DROP COLUMN IF EXISTS bound_generation;
ALTER TABLE executor_provisioning DROP COLUMN IF EXISTS key_audit_after;
CREATE INDEX IF NOT EXISTS executor_provisioning_by_state
  ON executor_provisioning (state, updated_at);
DROP INDEX IF EXISTS executor_provisioning_key_audit;
DROP INDEX IF EXISTS executor_provisioning_key_audit_after;

-- Provider ownership survives tenant deletion and provisioning-record cleanup.
CREATE TABLE IF NOT EXISTS executor_allocations (
  tenant_id TEXT PRIMARY KEY,
  allocation_id UUID NOT NULL UNIQUE,
  instance_key TEXT NOT NULL,
  organization TEXT NOT NULL,
  resources JSONB NOT NULL DEFAULT '[]'::jsonb,
  state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active','pending','retained','deleted')),
  delete_data BOOLEAN NOT NULL DEFAULT false,
  failure_code TEXT,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Internal infrastructure notifications, never customer message content.
CREATE TABLE IF NOT EXISTS executor_alert_deliveries (
  alert_key TEXT PRIMARY KEY,
  delivered_state TEXT NOT NULL DEFAULT 'healthy',
  attempted_state TEXT NOT NULL,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  lease_until TIMESTAMPTZ NOT NULL,
  claim_token UUID NOT NULL
);
-- Daytona storage threshold transitions. This is internal infrastructure state,
-- never tenant or customer content.
CREATE TABLE IF NOT EXISTS daytona_storage_alert_deliveries (
  environment TEXT PRIMARY KEY,
  delivered_state TEXT NOT NULL DEFAULT 'healthy',
  attempted_state TEXT NOT NULL,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  lease_until TIMESTAMPTZ NOT NULL DEFAULT now(),
  claim_token UUID
);
ALTER TABLE executor_provisioning ADD COLUMN IF NOT EXISTS next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now();
ALTER TABLE executor_provisioning ADD COLUMN IF NOT EXISTS failure_count INTEGER NOT NULL DEFAULT 0;

-- The email channel and its permanent inbox assignment are gone. Databases
-- still carry its objects and workers from the previous build keep querying
-- them while a deploy rolls, so only the trigger that rejects tenant renames
-- during a workspace move is removed; the rest retires once nothing can
-- reference it.
DO $$
BEGIN
  IF to_regclass('email_inboxes') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS email_inboxes_preserve_assignment ON email_inboxes;
  END IF;
  DROP FUNCTION IF EXISTS preserve_email_inbox_assignment() CASCADE;
END $$;

CREATE TABLE IF NOT EXISTS automation_webhook_routes (
  public_route_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants (tenant_id) ON DELETE CASCADE,
  automation_id TEXT,
  endpoint_id TEXT NOT NULL,
  generation BIGINT NOT NULL CHECK (generation > 0),
  state TEXT NOT NULL CHECK (state IN ('active','disabled','retired')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE automation_webhook_routes ADD COLUMN IF NOT EXISTS automation_id TEXT;
CREATE INDEX IF NOT EXISTS automation_webhook_routes_by_tenant ON automation_webhook_routes (tenant_id, endpoint_id);

CREATE TABLE IF NOT EXISTS session_owners (
  session_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  owner_generation BIGINT NOT NULL DEFAULT 1 CHECK (owner_generation > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE session_owners ADD COLUMN IF NOT EXISTS owner_generation BIGINT NOT NULL DEFAULT 1;
ALTER TABLE session_owners ADD COLUMN IF NOT EXISTS principal_id TEXT;
ALTER TABLE session_owners ADD COLUMN IF NOT EXISTS first_readiness_refusal_at TIMESTAMPTZ;
-- A chat that read its owner's private content, such as private Slack
-- channels through their personal account, is readable only by that owner.
-- Set once and never cleared; a continuation inherits it.
ALTER TABLE session_owners ADD COLUMN IF NOT EXISTS owner_only BOOLEAN NOT NULL DEFAULT false;
-- A chat is private to its owner until they share it with named members or
-- the whole workspace. Members are Clerk user ids.
ALTER TABLE session_owners ADD COLUMN IF NOT EXISTS shared_with JSONB NOT NULL DEFAULT '{"members":[],"orgWide":false}'::jsonb;
-- The session a continuation was carried from, so a sharing change reaches a
-- continuation before the chat's lineage links it.
ALTER TABLE session_owners ADD COLUMN IF NOT EXISTS continued_from TEXT;
CREATE INDEX IF NOT EXISTS session_owners_by_continued_from ON session_owners (continued_from) WHERE continued_from IS NOT NULL;
CREATE INDEX IF NOT EXISTS session_owners_by_tenant ON session_owners (tenant_id, created_at DESC);

-- Team chat once recorded a collaboration mode and shared model policy per
-- session, with an audit trail. None of that shipped; drop what it left behind.
DROP INDEX IF EXISTS session_owners_pending_owner_projection;
ALTER TABLE session_owners DROP CONSTRAINT IF EXISTS session_owners_collaboration_mode_check;
ALTER TABLE session_owners DROP CONSTRAINT IF EXISTS session_owners_model_policy_check;
ALTER TABLE session_owners DROP CONSTRAINT IF EXISTS session_owners_model_policy_revision_check;
ALTER TABLE session_owners DROP CONSTRAINT IF EXISTS session_owners_owner_revision_check;
ALTER TABLE session_owners DROP CONSTRAINT IF EXISTS session_owners_model_policy_shape_check;
ALTER TABLE session_owners DROP CONSTRAINT IF EXISTS session_owners_team_managed_model_check;
ALTER TABLE session_owners DROP COLUMN IF EXISTS collaboration_mode;
ALTER TABLE session_owners DROP COLUMN IF EXISTS model_policy;
ALTER TABLE session_owners DROP COLUMN IF EXISTS shared_managed_model;
ALTER TABLE session_owners DROP COLUMN IF EXISTS model_policy_revision;
ALTER TABLE session_owners DROP COLUMN IF EXISTS owner_revision;
ALTER TABLE session_owners DROP COLUMN IF EXISTS owner_projection_revision;
DROP TABLE IF EXISTS session_collaboration_audit;

-- Referral routing only. Credit balances and the idempotent grant stay in the
-- referring workspace's tenant database, never in this registry.
CREATE TABLE IF NOT EXISTS referral_codes (
  org_id TEXT PRIMARY KEY REFERENCES tenants(tenant_id),
  code TEXT NOT NULL UNIQUE,
  principal_id TEXT NOT NULL,
  clerk_org_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS workspace_referrals (
  referred_org_id TEXT PRIMARY KEY REFERENCES tenants(tenant_id),
  principal_id TEXT NOT NULL UNIQUE,
  referrer_org_id TEXT NOT NULL REFERENCES referral_codes(org_id) ON UPDATE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  rewarded_at TIMESTAMPTZ,
  CHECK (referred_org_id <> referrer_org_id)
);
CREATE INDEX IF NOT EXISTS workspace_referrals_referrer ON workspace_referrals(referrer_org_id);
-- Set when a reward takes one of the referrer's limited slots, before the grant.
ALTER TABLE workspace_referrals ADD COLUMN IF NOT EXISTS reward_reserved_at TIMESTAMPTZ;
-- When the referred person opened the link, so a plan bought before the claim still counts.
ALTER TABLE workspace_referrals ADD COLUMN IF NOT EXISTS clicked_at TIMESTAMPTZ;
-- When the referrer's own check last looked, so each check reaches different friends.
ALTER TABLE workspace_referrals ADD COLUMN IF NOT EXISTS reward_checked_at TIMESTAMPTZ;
CREATE TABLE IF NOT EXISTS organization_billing_grants (
  organization_id TEXT NOT NULL,
  entitlement TEXT NOT NULL,
  source TEXT NOT NULL,
  source_subject TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'revoked')),
  external_version BIGINT,
  revision BIGINT NOT NULL DEFAULT 1 CHECK (revision > 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, entitlement, source, source_subject),
  CHECK ((source = 'verified_puffle_email' AND external_version IS NOT NULL)
      OR ((source = 'operator' OR source LIKE 'operator:%') AND external_version IS NULL))
);
CREATE INDEX IF NOT EXISTS organization_billing_grants_effective
  ON organization_billing_grants (organization_id, entitlement)
  WHERE status = 'active';

CREATE TABLE IF NOT EXISTS organization_billing_policy_revisions (
  organization_id TEXT NOT NULL,
  entitlement TEXT NOT NULL,
  revision BIGINT NOT NULL CHECK (revision > 0),
  PRIMARY KEY (organization_id, entitlement)
);

CREATE TABLE IF NOT EXISTS organization_billing_grant_history (
  mutation_id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  entitlement TEXT NOT NULL,
  source TEXT NOT NULL,
  source_subject TEXT NOT NULL,
  desired_status TEXT NOT NULL CHECK (desired_status IN ('active', 'revoked')),
  external_version BIGINT,
  expected_revision BIGINT,
  resulting_revision BIGINT NOT NULL CHECK (resulting_revision >= 0),
  actor_id TEXT NOT NULL,
  reason_code TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('accepted', 'stale')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((source = 'verified_puffle_email' AND external_version IS NOT NULL AND expected_revision IS NULL)
      OR ((source = 'operator' OR source LIKE 'operator:%') AND external_version IS NULL AND expected_revision IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS organization_billing_grant_history_by_org
  ON organization_billing_grant_history (organization_id, created_at DESC);

-- Before an executor, a customer's outside services were reached through
-- credentials and installations recorded here, and a service was described by
-- rows a discovery pass wrote. All of it is now the customer's own executor's,
-- so these hold credentials nothing can open and nothing may use.
DROP TABLE IF EXISTS
  integration_candidates,
  integration_discovery_searches,
  integration_install_requests,
  integration_nominations,
  legacy_integration_migrations,
  tenant_connections,
  tenant_integrations,
  tenant_mcp_servers,
  tenant_oauth_connections,
  tenant_oauth_installations;

-- Tenant automation rows are removed by the matching tenant migration. Retire
-- their control-plane routes once so no public route outlives that hard cut.
CREATE TABLE IF NOT EXISTS puffle_control_plane_data_migrations (
  migration_id TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM puffle_control_plane_data_migrations
     WHERE migration_id = '2026-09-01-automation-inference-hard-cut'
  ) THEN
    DELETE FROM automation_webhook_routes AS route
      USING tenants AS tenant
     WHERE route.tenant_id = tenant.tenant_id;
    INSERT INTO puffle_control_plane_data_migrations (migration_id)
      VALUES ('2026-09-01-automation-inference-hard-cut');
  END IF;
END $$;
`;

/**
 * Which tenant a runtime session belongs to. eve keeps every session in one
 * world, addressed by an id that carries no tenant, so a request naming a
 * session id is answerable only against a record of who that session is for.
 * This is that record, and it lives here rather than in a tenant database for
 * the same reason the bindings do: the lookup has to happen before a tenant
 * database can be chosen.
 *
 * First write wins. A session belongs permanently to whoever started it, and
 * `ON CONFLICT DO NOTHING` means a later turn on the same session cannot
 * rewrite that, whatever it claims to be.
 *
 * `chat` marks a person's console chat: it starts shared with the workspace
 * when the workspace's default chat visibility says so. Other sessions, such
 * as agent runs, keep their own visibility rules.
 */
export interface SessionOwnerOptions {
  readonly chat?: boolean;
  readonly continuedFrom?: string;
}

export async function recordSessionOwner(
  sessionId: string,
  tenantId: string,
  principalId?: string,
  options: SessionOwnerOptions = {}
): Promise<void> {
  if (sessionId.length === 0 || sessionId.length > 200) throw new Error("invalid session id");
  const id = assertTenantId(tenantId);
  // Every turn registers its session, but only the first insert can change
  // anything. Once this process has seen the row exist, the insert would be a
  // control-plane round trip that does nothing.
  if (knownSessionOwners.has(sessionId)) return;
  const generation = sessionOwnersGeneration;
  if (options.continuedFrom !== undefined) {
    const source = options.continuedFrom;
    if (source.length === 0 || source.length > 200 || source === sessionId || !principalId) {
      throw new Error("invalid chat continuation");
    }
    await withControlPlaneTransaction(async (client) => {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`session-sharing:${id}`]);
      const result = await client.query(
        `INSERT INTO session_owners (session_id, tenant_id, principal_id, owner_only, shared_with, continued_from)
         SELECT $1, $2, $3, source.owner_only, source.shared_with, source.session_id
           FROM session_owners AS source
          WHERE source.session_id = $4 AND source.tenant_id = $2
            AND source.principal_id IN ($5, 'clerk:' || $5)
         ON CONFLICT (session_id) DO NOTHING RETURNING session_id`,
        [sessionId, id, principalId, source, clerkUserIdOf(principalId)]
      );
      // A concurrent first registration is fine; an absent or foreign source
      // must never fall back to the workspace's default sharing.
      if (result.rows.length === 0) {
        const existing = await client.query("SELECT 1 FROM session_owners WHERE session_id = $1 AND tenant_id = $2", [sessionId, id]);
        if (existing.rows.length === 0) throw new Error("chat continuation source is unavailable");
      }
    }, { operation: "session-sharing" });
  } else await controlPlaneQuery(
    `INSERT INTO session_owners (session_id, tenant_id, principal_id, shared_with)
     VALUES ($1, $2, $3::text, jsonb_build_object('members', '[]'::jsonb, 'orgWide',
       $4::boolean AND $3::text IS NOT NULL AND EXISTS (
         SELECT 1 FROM tenants WHERE tenant_id = $2 AND chat_default_visibility = 'workspace')))
     ON CONFLICT (session_id) DO NOTHING`,
    [sessionId, id, principalId ?? null, options.chat === true]
  );
  if (generation === sessionOwnersGeneration) rememberSessionOwner(sessionId);
}

/** Who a new console chat is readable by: its owner, or the whole workspace. */
export type ChatDefaultVisibility = "private" | "workspace";

export async function chatDefaultVisibility(tenantId: string): Promise<ChatDefaultVisibility> {
  const rows = await controlPlaneQuery<{ chat_default_visibility: string }>(
    "SELECT chat_default_visibility FROM tenants WHERE tenant_id = $1",
    [assertTenantId(tenantId)]
  );
  return rows[0]?.chat_default_visibility === "workspace" ? "workspace" : "private";
}

/** Changes the default for chats started from now on; existing chats keep their sharing. */
export async function setChatDefaultVisibility(tenantId: string, visibility: ChatDefaultVisibility): Promise<void> {
  await controlPlaneQuery(
    "UPDATE tenants SET chat_default_visibility = $2 WHERE tenant_id = $1",
    [assertTenantId(tenantId), visibility === "workspace" ? "workspace" : "private"]
  );
}

/**
 * Sessions this process has seen exist, so the owner insert every turn makes
 * can be skipped. Only existence is kept: an owner can be rewritten by an
 * operator workspace move or merge, so every authorization check reads the
 * owner from the control plane instead of from here.
 */
const SESSION_OWNER_CACHE_MAX = 5_000;
const knownSessionOwners = new Set<string>();
let sessionOwnersGeneration = 0;

function rememberSessionOwner(sessionId: string): void {
  knownSessionOwners.delete(sessionId);
  if (knownSessionOwners.size >= SESSION_OWNER_CACHE_MAX) {
    const oldest = knownSessionOwners.values().next().value;
    if (oldest !== undefined) knownSessionOwners.delete(oldest);
  }
  knownSessionOwners.add(sessionId);
}

function forgetSessionOwners(): void {
  sessionOwnersGeneration += 1;
  knownSessionOwners.clear();
}

/**
 * The first time a session refused a send as not ready. A session is expected
 * to open its command inbox seconds after creation; a refusal that survives
 * retries and repeats is the signature of a workflow that died without
 * updating its run record, which keeps answering not-ready forever. The
 * marker records when refusals began so callers can stop treating them as
 * warmup once they have lasted far past it. A session row the first send
 * predates returns null: the marker never manufactures an owner record.
 * The update is scoped by the caller's verified org, so only the owning
 * tenant's row can carry the marker.
 */
export async function markSessionReadinessRefusal(sessionId: string, tenantId: string): Promise<Date | null> {
  if (sessionId.length === 0 || sessionId.length > 200) throw new Error("invalid session id");
  const rows = await controlPlaneQuery<{ first_readiness_refusal_at: Date }>(
    `UPDATE session_owners
        SET first_readiness_refusal_at = COALESCE(first_readiness_refusal_at, now())
      WHERE session_id = $1 AND tenant_id = $2
      RETURNING first_readiness_refusal_at`,
    [sessionId, assertTenantId(tenantId)]
  );
  return rows[0]?.first_readiness_refusal_at ?? null;
}

/** An accepted send proves the inbox opened; the next refusal starts a fresh episode. */
export async function clearSessionReadinessRefusal(sessionId: string, tenantId: string): Promise<void> {
  if (sessionId.length === 0 || sessionId.length > 200) throw new Error("invalid session id");
  await controlPlaneQuery(
    `UPDATE session_owners
        SET first_readiness_refusal_at = NULL
      WHERE session_id = $1 AND tenant_id = $2 AND first_readiness_refusal_at IS NOT NULL`,
    [sessionId, assertTenantId(tenantId)]
  );
}

export interface SessionOwner {
  readonly tenantId: string;
  readonly principalId: string | null;
  /** Present and true when only the owner may read this session. */
  readonly ownerOnly?: true;
  /** Present when the owner shared the session; otherwise it is private to them. */
  readonly sharing?: SessionSharing;
}

/** Who besides its owner may read a session. Members are Clerk user ids. */
export interface SessionSharing {
  readonly members: readonly string[];
  readonly orgWide: boolean;
  /** Anyone with the link may read the chat, signed in or not. */
  readonly public?: boolean;
}

const SESSION_SHARING_MEMBER_LIMIT = 200;

function sharingField(value: unknown): { sharing?: SessionSharing } {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const raw = value as { members?: unknown; orgWide?: unknown; public?: unknown };
  const members = Array.isArray(raw.members)
    ? raw.members.filter((member): member is string => typeof member === "string" && member.length > 0)
    : [];
  const orgWide = raw.orgWide === true;
  const published = raw.public === true;
  return orgWide || published || members.length > 0
    ? { sharing: { members, orgWide, ...(published ? { public: true } : {}) } }
    : {};
}

function clerkUserIdOf(principalId: string): string {
  return principalId.startsWith("clerk:") ? principalId.slice("clerk:".length) : principalId;
}

/**
 * Whether a member other than the owner may read this session: the owner
 * shared it with them or with the workspace, and it never read the owner's
 * private content. A session with no personal owner predates members and
 * stays readable by the workspace.
 */
export function sessionSharedWith(owner: SessionOwner, member: string | null | undefined): boolean {
  if (owner.principalId === null) return true;
  if (owner.ownerOnly === true || owner.sharing === undefined || !member) return false;
  return owner.sharing.orgWide || owner.sharing.members.includes(clerkUserIdOf(member));
}

/**
 * Whether anyone with the link may read this session: its personal owner
 * published it and it never read their private content.
 */
export function sessionPublished(owner: SessionOwner): boolean {
  return owner.principalId !== null && owner.ownerOnly !== true && owner.sharing?.public === true;
}

/**
 * Replaces who the owner shares a session with, together with the earlier
 * sessions of its chat in one statement, so overlapping saves cannot leave
 * part of a chat shared. Only the verified owner of a personally owned session
 * can share it, and never one kept private because it read the owner's
 * private content. False means nothing changed.
 */
export async function setSessionSharing(
  sessionId: string,
  tenantId: string,
  ownerPrincipalId: string,
  sharing: SessionSharing,
  priorSessionIds: readonly string[] = []
): Promise<boolean> {
  if (sessionId.length === 0 || sessionId.length > 200) return false;
  const owner = clerkUserIdOf(ownerPrincipalId);
  const members = [...new Set(sharing.members.map(clerkUserIdOf))]
    .filter((member) => member.length > 0 && member !== owner)
    .slice(0, SESSION_SHARING_MEMBER_LIMIT);
  const sessions = [...new Set([sessionId, ...priorSessionIds.filter((prior) => prior.length > 0 && prior.length <= 200)])];
  const tenant = assertTenantId(tenantId);
  // Serialized with carrySessionOwnerOnly, so a continuation being created
  // either copies the new sharing or is reached here through continued_from.
  const rows = await withControlPlaneTransaction(async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`session-sharing:${tenant}`]);
    return (await client.query<{ session_id: string }>(
      `WITH RECURSIVE lineage(session_id) AS (
         SELECT session_id FROM session_owners
          WHERE session_id = ANY($1::text[]) AND tenant_id = $2
            AND EXISTS (
              SELECT 1 FROM session_owners AS addressed
               WHERE addressed.session_id = $5 AND addressed.tenant_id = $2 AND NOT addressed.owner_only
                 AND addressed.principal_id IN ($3, 'clerk:' || $3)
            )
         UNION
         SELECT child.session_id FROM session_owners AS child
           JOIN lineage ON child.continued_from = lineage.session_id
          WHERE child.tenant_id = $2
       )
       UPDATE session_owners SET shared_with = $4::jsonb
        WHERE session_id IN (SELECT session_id FROM lineage) AND tenant_id = $2 AND NOT owner_only
          AND principal_id IN ($3, 'clerk:' || $3)
        RETURNING session_id`,
      [sessions, tenant, owner, JSON.stringify({ members, orgWide: sharing.orgWide === true, ...(sharing.public === true ? { public: true } : {}) }), sessionId]
    )).rows;
  }, { operation: "session-sharing" });
  return rows.some((row) => row.session_id === sessionId);
}

/** The owner of a session, read from the control plane: authorization never trusts a remembered owner. */
export async function sessionOwnerIdentity(sessionId: string): Promise<SessionOwner | null> {
  if (sessionId.length === 0 || sessionId.length > 200) return null;
  const generation = sessionOwnersGeneration;
  const rows = await scopedRead(`sessionOwnerIdentity:${sessionId}`, () => controlPlaneQuery<{ tenant_id: string; principal_id: string | null; owner_only: boolean; shared_with: unknown }>(
    `SELECT tenant_id, principal_id, owner_only, shared_with FROM session_owners WHERE session_id = $1`,
    [sessionId]
  ), { source: "control" });
  const row = rows[0];
  if (row === undefined) return null;
  const owner: SessionOwner = { tenantId: row.tenant_id, principalId: row.principal_id, ...(row.owner_only ? { ownerOnly: true as const } : {}), ...sharingField(row.shared_with) };
  if (generation === sessionOwnersGeneration) rememberSessionOwner(sessionId);
  return owner;
}

/**
 * The session's owner read straight from the control plane, never from a
 * request's read cache, for a stream that must notice a chat turning private
 * while it is open.
 */
export async function freshSessionOwnerIdentity(sessionId: string): Promise<SessionOwner | null> {
  if (sessionId.length === 0 || sessionId.length > 200) return null;
  const rows = await controlPlaneQuery<{ tenant_id: string; principal_id: string | null; owner_only: boolean; shared_with: unknown }>(
    `SELECT tenant_id, principal_id, owner_only, shared_with FROM session_owners WHERE session_id = $1`,
    [sessionId]
  );
  const row = rows[0];
  return row === undefined ? null
    : { tenantId: row.tenant_id, principalId: row.principal_id, ...(row.owner_only ? { ownerOnly: true as const } : {}), ...sharingField(row.shared_with) };
}

/**
 * Keeps a session readable only by its owner, before it receives the owner's
 * private content. Only a personally owned session of the verified tenant can
 * be marked; false means nothing was marked and the content must not be read.
 */
export async function markSessionOwnerOnly(sessionId: string, tenantId: string): Promise<boolean> {
  if (sessionId.length === 0 || sessionId.length > 200) return false;
  const rows = await controlPlaneQuery<{ session_id: string }>(
    `UPDATE session_owners SET owner_only = true
      WHERE session_id = $1 AND tenant_id = $2 AND principal_id IS NOT NULL
      RETURNING session_id`,
    [sessionId, assertTenantId(tenantId)]
  );
  return rows.length > 0;
}

/**
 * A continuation carries its source's history, so it inherits owner-only
 * reading and whoever the source was shared with.
 */
export async function carrySessionOwnerOnly(from: string, to: string, tenantId: string): Promise<void> {
  if (from.length === 0 || from.length > 200 || to.length === 0 || to.length > 200) return;
  const tenant = assertTenantId(tenantId);
  await withControlPlaneTransaction(async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`session-sharing:${tenant}`]);
    await client.query(
      `UPDATE session_owners AS target
          SET owner_only = target.owner_only OR source.owner_only,
              shared_with = CASE WHEN target.owner_only OR source.owner_only
                THEN '{"members":[],"orgWide":false}'::jsonb ELSE source.shared_with END,
              continued_from = source.session_id
         FROM session_owners AS source
        WHERE target.session_id = $2 AND target.tenant_id = $3
          AND source.session_id = $1 AND source.tenant_id = $3
          AND target.session_id <> source.session_id`,
      [from, to, tenant]
    );
  }, { operation: "session-sharing" });
}

export interface SessionOwnerIdentity extends SessionOwner {
  readonly sessionId: string;
}

const SESSION_OWNER_QUERY_BATCH_SIZE = 256;

/** Resolves every source in a trusted lineage using bounded control-plane queries. */
export async function sessionOwnerIdentities(sessionIds: readonly string[]): Promise<SessionOwnerIdentity[]> {
  const unique = [...new Set(sessionIds)];
  if (unique.some((sessionId) => sessionId.length === 0 || sessionId.length > 200)) return [];
  const owners: SessionOwnerIdentity[] = [];
  for (let start = 0; start < unique.length; start += SESSION_OWNER_QUERY_BATCH_SIZE) {
    const rows = await controlPlaneQuery<{
      session_id: string;
      tenant_id: string;
      principal_id: string | null;
      owner_only: boolean;
      shared_with: unknown;
    }>(
      `SELECT session_id, tenant_id, principal_id, owner_only, shared_with
         FROM session_owners
        WHERE session_id = ANY($1::text[])`,
      [unique.slice(start, start + SESSION_OWNER_QUERY_BATCH_SIZE)]
    );
    owners.push(...rows.map((row) => ({
      sessionId: row.session_id,
      tenantId: row.tenant_id,
      principalId: row.principal_id,
      ...(row.owner_only ? { ownerOnly: true as const } : {}), ...sharingField(row.shared_with)
    })));
  }
  return owners;
}

/** The tenant a session belongs to, or null for a session nothing has claimed. */
export async function sessionOwner(sessionId: string): Promise<string | null> {
  return (await sessionOwnerIdentity(sessionId))?.tenantId ?? null;
}

/** The durable owner and generation that fence a session computer identity. */
export interface SessionComputerOwner {
  readonly tenantId: string;
  readonly generation: number;
}

export async function sessionComputerOwner(sessionId: string): Promise<SessionComputerOwner | null> {
  if (sessionId.length === 0 || sessionId.length > 200) return null;
  const rows = await scopedRead(`sessionComputerOwner:${sessionId}`, () => controlPlaneQuery<{ tenant_id: string; owner_generation: string | number }>(
    `SELECT tenant_id, owner_generation FROM session_owners WHERE session_id = $1`,
    [sessionId]
  ), { source: "control" });
  const row = rows[0];
  if (row === undefined) return null;
  const generation = Number(row.owner_generation);
  if (!Number.isSafeInteger(generation) || generation < 1) return null;
  return { tenantId: row.tenant_id, generation };
}

/**
 * One clerk organization per company email domain, so colleagues land beside
 * each other instead of each getting an organization of one. Clerk sells this
 * as verified domains, which this instance's plan does not include.
 *
 * It lives in the control plane rather than in clerk metadata because the
 * decision has to be made once for a domain and then never revisited: clerk
 * offers no way to look an organization up by domain, so two people signing up
 * at the same moment would each create one. The primary key is the arbiter.
 *
 * A row is not permission to read anything. A workspace is still one person, so
 * sharing an organization gives nobody another member's chats or memory.
 */
function assertEmailDomain(domain: string): string {
  const value = domain.trim().toLowerCase();
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(value) || value.length > 253) {
    throw new Error(`invalid email domain ${domain}`);
  }
  return value;
}

function assertClerkOrganizationId(organizationId: string): string {
  if (!/^org_[A-Za-z0-9]+$/.test(organizationId)) {
    throw new Error(`invalid clerk organization id ${organizationId}`);
  }
  return organizationId;
}

/** The organization a domain already belongs to, or null when it has none. */
export async function emailDomainOrganization(domain: string): Promise<string | null> {
  const rows = await controlPlaneQuery<{ clerk_organization_id: string }>(
    `SELECT clerk_organization_id FROM email_domain_organizations WHERE email_domain = $1`,
    [assertEmailDomain(domain)]
  );
  return rows[0]?.clerk_organization_id ?? null;
}

/**
 * The domain an organization holds, or null when it is not a company
 * organization at all. Reconciliation asks this: a membership in an
 * organization no domain claimed is somebody's own organization, and removing
 * it because their address changed would take away an organization they made.
 */
export async function organizationEmailDomain(organizationId: string): Promise<string | null> {
  const rows = await controlPlaneQuery<{ email_domain: string }>(
    `SELECT email_domain FROM email_domain_organizations WHERE clerk_organization_id = $1`,
    [assertClerkOrganizationId(organizationId)]
  );
  return rows[0]?.email_domain ?? null;
}

/**
 * Claims a domain for an organization and answers whichever organization holds
 * it afterwards, which is the existing one when the domain was already claimed.
 * The caller compares that against what it offered to learn whether it won: a
 * loser has an organization it created and must clean up.
 */
export async function claimEmailDomainOrganization(
  domain: string,
  organizationId: string
): Promise<string> {
  const emailDomain = assertEmailDomain(domain);
  const clerkOrganizationId = assertClerkOrganizationId(organizationId);
  const rows = await controlPlaneQuery<{ clerk_organization_id: string }>(
    `INSERT INTO email_domain_organizations (email_domain, clerk_organization_id)
          VALUES ($1, $2)
     ON CONFLICT (email_domain) DO UPDATE
            SET clerk_organization_id = email_domain_organizations.clerk_organization_id
      RETURNING clerk_organization_id`,
    [emailDomain, clerkOrganizationId]
  );
  return rows[0]?.clerk_organization_id ?? clerkOrganizationId;
}

/**
 * Forgets a domain's claim, but only while it still names the organization the
 * caller found gone, so a claim that moved in the meantime is left alone.
 */
export async function releaseEmailDomainOrganization(
  domain: string,
  organizationId: string
): Promise<void> {
  await controlPlaneQuery(
    `DELETE FROM email_domain_organizations WHERE email_domain = $1 AND clerk_organization_id = $2`,
    [assertEmailDomain(domain), assertClerkOrganizationId(organizationId)]
  );
}

/**
 * Points a domain at an organization, existing claim or not. This is the
 * operator's override and the way an organization that predates the registry is
 * adopted rather than duplicated; ordinary signups use the claim above.
 */
export async function setEmailDomainOrganization(
  domain: string,
  organizationId: string
): Promise<void> {
  await controlPlaneQuery(
    `INSERT INTO email_domain_organizations (email_domain, clerk_organization_id)
          VALUES ($1, $2)
     ON CONFLICT (email_domain) DO UPDATE SET clerk_organization_id = EXCLUDED.clerk_organization_id`,
    [assertEmailDomain(domain), assertClerkOrganizationId(organizationId)]
  );
}

/**
 * Runs `place` if this event is still the newest word on where a user belongs,
 * and answers whether it ran. Clerk can deliver an older `user.updated` after a
 * newer one, and placement is a projection of the address in the event rather
 * than a merge, so a stale delivery would otherwise put the user back in the
 * company they just left and take away the one they just joined. The version is
 * the event's own timestamp, the same one the entitlement write is fenced on,
 * and an equal version still passes so a redelivery of the newest event is
 * applied again.
 *
 * The lock is held for the whole of `place`, not just the version write, because
 * two deliveries that overlap are the same problem: the older one could win the
 * version, be overtaken while it talks to clerk, and land its memberships last.
 * Serialized, whichever event runs second sees the version the first recorded,
 * so the newer address is always the one left standing. A `place` that throws
 * rolls the version back, leaving the next delivery to apply it again.
 *
 * Because that means a connection is held while clerk is called, the connection
 * comes from a pool of its own rather than the small shared one: a slow clerk
 * must not starve tenant resolution, entitlements, or webhook routing. The waits
 * are bounded in both directions, so a placement that hangs gives up instead of
 * holding the user's lock or a connection for as long as clerk is unwell.
 */
export async function withUserDomainPlacement(
  clerkUserId: string,
  sourceVersion: number,
  place: () => Promise<unknown>
): Promise<boolean> {
  const subject = assertClerkSubject(clerkUserId, "user_");
  if (!Number.isSafeInteger(sourceVersion) || sourceVersion < 0) throw new Error("invalid placement source version");
  const db = await placementDb();
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL lock_timeout = '30s'");
    await client.query("SET LOCAL idle_in_transaction_session_timeout = '60s'");
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`domain-placement:${subject}`]);
    const claimed = await client.query<{ clerk_user_id: string }>(
      `INSERT INTO user_domain_placements (clerk_user_id, source_version)
            VALUES ($1, $2)
       ON CONFLICT (clerk_user_id) DO UPDATE
              SET source_version = EXCLUDED.source_version, updated_at = now()
            WHERE user_domain_placements.source_version <= EXCLUDED.source_version
        RETURNING clerk_user_id`,
      [subject, sourceVersion]
    );
    if (claimed.rowCount === 0) {
      await client.query("ROLLBACK");
      return false;
    }
    await place();
    await client.query("COMMIT");
    return true;
  } catch (cause) {
    await client.query("ROLLBACK").catch(() => {});
    throw cause;
  } finally {
    client.release();
  }
}

export interface Tenant {
  tenantId: string;
  postgresUrl: string;
  status: string;
}

const INTERNAL_FREE_ACCESS = "internal_free_access";
const ORGANIZATION_METER_ONLY = "managed_billing_meter_only";

export type OrganizationBillingMode = "billable" | "meter-only";
export interface OrganizationBillingPolicy {
  mode: OrganizationBillingMode;
  revision: number;
}
export type OrganizationBillingGrantOutcome = "accepted" | "stale";
export interface OrganizationBillingGrantReceipt {
  organizationId: string;
  mode: OrganizationBillingMode;
  revision: number;
  outcome: OrganizationBillingGrantOutcome;
}

interface BillingGrantInput {
  active: boolean;
  idempotencyKey: string;
  actorId: string;
  reasonCode: string;
}

interface VerifiedEmailBillingGrantInput extends BillingGrantInput {
  clerkUserId: string;
  sourceVersion: number;
}

export type VerifiedEmailInternalAccessInput = VerifiedEmailBillingGrantInput;

export interface VerifiedEmailOrganizationBillingState {
  clerkUserId: string;
  active: boolean;
  sourceVersion: number;
  revision: number;
}

type PersonalMutationStep = "legacy-current" | "organization-current" | "audit";
let personalMutationTestFailure: PersonalMutationStep | null = null;

/** Test-only seam. Deliberately omitted from the package entrypoint. */
export function setPersonalMutationFailureForTest(step: PersonalMutationStep | null): void {
  personalMutationTestFailure = step;
}

function failPersonalMutationForTest(step: PersonalMutationStep): void {
  if (personalMutationTestFailure === step) throw new Error(`injected personal mutation failure after ${step}`);
}

interface OperatorBillingGrantInput extends BillingGrantInput {
  clerkOrganizationId: string;
  expectedRevision: number;
  organizationId?: string;
  sourceSubject?: string;
  source?: string;
}

function organizationIdForClerk(subject: string): string {
  return `org-${createHash("sha256").update(subject).digest("hex").slice(0, 24)}`;
}

function assertOpaqueAuditValue(value: string, label: string, maximum: number): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]*$/.test(value) || value.length > maximum) {
    throw new Error(`invalid ${label}`);
  }
  return value;
}

function assertClerkSubject(value: string, prefix: "user_" | "org_"): string {
  if (!value.startsWith(prefix) || !/^[A-Za-z0-9_]+$/.test(value) || value.length > 200) {
    throw new Error(`invalid Clerk ${prefix === "user_" ? "user" : "organization"} id`);
  }
  return value;
}

async function mutateOrganizationBillingGrant(input: {
  organizationId: string;
  source: string;
  sourceSubject: string;
  status: "active" | "revoked";
  externalVersion: number | null;
  expectedRevision: number | null;
  idempotencyKey: string;
  actorId: string;
  reasonCode: string;
}, connectedClient?: PoolClient, injectPersonalFailure = false): Promise<OrganizationBillingGrantReceipt> {
  const db = connectedClient ? null : await controlPlaneDb();
  const client = connectedClient ?? await db!.connect();
  const ownsTransaction = connectedClient === undefined;
  try {
    if (ownsTransaction) {
      await beginTransaction(client, DEFAULT_TRANSACTION_SETTINGS);
    }
    // Empty-row SELECT locks do not serialize competing first writes. These
    // transaction-scoped locks make both idempotency and a source-local clock
    // linearizable without introducing a deployment-wide mutex.
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`billing-mutation:${input.idempotencyKey}`]);
    const prior = await client.query<{
      organization_id: string; source: string; source_subject: string; desired_status: string;
      external_version: string | null; expected_revision: string | null; resulting_revision: string;
      actor_id: string; reason_code: string; outcome: OrganizationBillingGrantOutcome;
    }>(`SELECT organization_id, source, source_subject, desired_status, external_version,
               expected_revision, resulting_revision, actor_id, reason_code, outcome
          FROM organization_billing_grant_history WHERE mutation_id = $1`, [input.idempotencyKey]);
    if (prior.rows[0]) {
      const row = prior.rows[0];
      const same = row.organization_id === input.organizationId && row.source === input.source
        && row.source_subject === input.sourceSubject && row.desired_status === input.status
        && (row.external_version === null ? null : Number(row.external_version)) === input.externalVersion
        && (row.expected_revision === null ? null : Number(row.expected_revision)) === input.expectedRevision
        && row.actor_id === input.actorId && row.reason_code === input.reasonCode;
      if (!same) throw new Error("billing grant idempotency key conflict");
      const mode = await organizationBillingModeWithClient(client, input.organizationId);
      if (ownsTransaction) await client.query("COMMIT");
      return { organizationId: input.organizationId, mode, revision: Number(row.resulting_revision), outcome: row.outcome };
    }

    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
      `billing-source:${input.organizationId}:${input.source}:${input.sourceSubject}`
    ]);
    if (input.source !== "verified_puffle_email") {
      const tenant = await client.query(`SELECT tenant_id FROM tenants WHERE tenant_id = $1 FOR SHARE`, [input.organizationId]);
      if (!tenant.rows[0]) throw new Error("operator billing grant requires an existing tenant");
    }

    const current = await client.query<{ status: "active" | "revoked"; external_version: string | null; revision: string }>(
      `SELECT status, external_version, revision FROM organization_billing_grants
        WHERE organization_id = $1 AND entitlement = $2 AND source = $3 AND source_subject = $4
        FOR UPDATE`, [input.organizationId, ORGANIZATION_METER_ONLY, input.source, input.sourceSubject]
    );
    const row = current.rows[0];
    let accepted: boolean;
    if (input.source !== "verified_puffle_email") {
      const revision = row ? Number(row.revision) : 0;
      if (revision !== input.expectedRevision) throw new Error("billing grant revision changed");
      accepted = true;
    } else {
      const oldVersion = row?.external_version === null || row?.external_version === undefined ? -1 : Number(row.external_version);
      accepted = input.externalVersion! > oldVersion
        || (input.externalVersion === oldVersion && row?.status === "active" && input.status === "revoked");
    }
    const resultingRevision = accepted ? (row ? Number(row.revision) + 1 : 1) : (row ? Number(row.revision) : 0);
    if (accepted) {
      await client.query(
        `INSERT INTO organization_billing_grants
           (organization_id, entitlement, source, source_subject, status, external_version, revision)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (organization_id, entitlement, source, source_subject) DO UPDATE
           SET status = EXCLUDED.status, external_version = EXCLUDED.external_version,
               revision = EXCLUDED.revision, updated_at = now()`,
        [input.organizationId, ORGANIZATION_METER_ONLY, input.source, input.sourceSubject,
          input.status, input.externalVersion, resultingRevision]
      );
      await client.query(
        `INSERT INTO organization_billing_policy_revisions (organization_id, entitlement, revision)
         VALUES ($1,$2,1) ON CONFLICT (organization_id, entitlement) DO UPDATE
         SET revision=organization_billing_policy_revisions.revision+1`,
        [input.organizationId, ORGANIZATION_METER_ONLY]
      );
      if (injectPersonalFailure) failPersonalMutationForTest("organization-current");
    }
    const outcome: OrganizationBillingGrantOutcome = accepted ? "accepted" : "stale";
    await client.query(
      `INSERT INTO organization_billing_grant_history
         (mutation_id, organization_id, entitlement, source, source_subject, desired_status,
          external_version, expected_revision, resulting_revision, actor_id, reason_code, outcome)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [input.idempotencyKey, input.organizationId, ORGANIZATION_METER_ONLY, input.source,
        input.sourceSubject, input.status, input.externalVersion, input.expectedRevision,
        resultingRevision, input.actorId, input.reasonCode, outcome]
    );
    if (injectPersonalFailure) failPersonalMutationForTest("audit");
    const mode = await organizationBillingModeWithClient(client, input.organizationId);
    if (ownsTransaction) await client.query("COMMIT");
    return { organizationId: input.organizationId, mode, revision: resultingRevision, outcome };
  } catch (cause) {
    if (ownsTransaction) await client.query("ROLLBACK").catch(() => undefined);
    throw cause;
  } finally {
    if (ownsTransaction) client.release();
  }
}

export async function setVerifiedEmailOrganizationBillingGrant(
  input: VerifiedEmailBillingGrantInput
): Promise<OrganizationBillingGrantReceipt> {
  if (Object.prototype.hasOwnProperty.call(input, "organizationId")) {
    throw new Error("verified-email billing grant derives its organization internally");
  }
  const clerkUserId = assertClerkSubject(input.clerkUserId, "user_");
  if (!Number.isSafeInteger(input.sourceVersion) || input.sourceVersion < 0) throw new Error("invalid entitlement source version");
  return mutateOrganizationBillingGrant({
    organizationId: organizationIdForClerk(clerkUserId), source: "verified_puffle_email",
    sourceSubject: clerkUserId, status: input.active ? "active" : "revoked", externalVersion: input.sourceVersion,
    expectedRevision: null, idempotencyKey: assertOpaqueAuditValue(input.idempotencyKey, "idempotency key", 200),
    actorId: assertOpaqueAuditValue(input.actorId, "actor id", 100), reasonCode: assertOpaqueAuditValue(input.reasonCode, "reason code", 100)
  });
}

/** Rollback-safe dual population used while legacy browser reads remain live. */
export async function applyVerifiedEmailInternalAccess(
  input: VerifiedEmailInternalAccessInput
): Promise<OrganizationBillingGrantReceipt> {
  const clerkUserId = assertClerkSubject(input.clerkUserId, "user_");
  if (!Number.isSafeInteger(input.sourceVersion) || input.sourceVersion < 0) throw new Error("invalid entitlement source version");
  const db = await controlPlaneDb();
  const client = await db.connect();
  try {
    await beginTransaction(client, DEFAULT_TRANSACTION_SETTINGS);
    await client.query(
      `INSERT INTO user_entitlements (clerk_user_id, entitlement, status, source, source_version)
       VALUES ($1, $2, $3, 'verified_puffle_email', $4)
       ON CONFLICT (clerk_user_id, entitlement) DO UPDATE
         SET status = EXCLUDED.status, source = EXCLUDED.source,
             source_version = EXCLUDED.source_version, updated_at = now()
       WHERE user_entitlements.source_version < EXCLUDED.source_version
          OR (user_entitlements.source_version = EXCLUDED.source_version
              AND user_entitlements.status = 'active' AND EXCLUDED.status = 'revoked')`,
      [clerkUserId, INTERNAL_FREE_ACCESS, input.active ? "active" : "revoked", input.sourceVersion]
    );
    failPersonalMutationForTest("legacy-current");
    const receipt = await mutateOrganizationBillingGrant({
      organizationId: organizationIdForClerk(clerkUserId), source: "verified_puffle_email",
      sourceSubject: clerkUserId, status: input.active ? "active" : "revoked", externalVersion: input.sourceVersion,
      expectedRevision: null, idempotencyKey: assertOpaqueAuditValue(input.idempotencyKey, "idempotency key", 200),
      actorId: assertOpaqueAuditValue(input.actorId, "actor id", 100), reasonCode: assertOpaqueAuditValue(input.reasonCode, "reason code", 100)
    }, client, true);
    await client.query("COMMIT");
    return receipt;
  } catch (cause) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw cause;
  } finally {
    client.release();
  }
}

export interface OrganizationBillingGrantState {
  organizationId: string;
  source: string;
  status: "active" | "revoked";
  revision: number;
}

/** Sanitized operator read-back. Subjects, actor ids, and raw audit values stay private. */
export async function listOrganizationBillingGrants(input: { clerkOrganizationId: string }): Promise<OrganizationBillingGrantState[]> {
  const organizationId = organizationIdForClerk(assertClerkSubject(input.clerkOrganizationId, "org_"));
  const tenant = await getTenant(organizationId);
  if (!tenant) throw new Error("operator billing grant requires an existing tenant");
  const rows = await controlPlaneQuery<{ source: string; status: "active" | "revoked"; revision: string }>(
    `SELECT source, status, revision FROM organization_billing_grants
      WHERE organization_id = $1 AND entitlement = $2 ORDER BY source, source_subject`,
    [organizationId, ORGANIZATION_METER_ONLY]
  );
  return rows.map((row) => ({ organizationId, source: row.source, status: row.status, revision: Number(row.revision) }));
}

export async function setOperatorOrganizationBillingGrant(
  input: OperatorBillingGrantInput
): Promise<OrganizationBillingGrantReceipt> {
  const clerkOrganizationId = assertClerkSubject(input.clerkOrganizationId, "org_");
  if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0) throw new Error("invalid expected revision");
  const organizationId = organizationIdForClerk(clerkOrganizationId);
  if (input.organizationId !== undefined && assertTenantId(input.organizationId) !== organizationId) {
    throw new Error("Clerk organization does not match tenant");
  }
  const sourceSubject = input.sourceSubject === undefined
    ? clerkOrganizationId
    : assertOpaqueAuditValue(input.sourceSubject, "source subject", 200);
  const source = input.source === undefined ? "operator" : assertOpaqueAuditValue(input.source, "source", 100);
  if (source !== "operator" && !source.startsWith("operator:")) throw new Error("invalid operator source");
  return mutateOrganizationBillingGrant({
    organizationId, source, sourceSubject,
    status: input.active ? "active" : "revoked", externalVersion: null, expectedRevision: input.expectedRevision,
    idempotencyKey: assertOpaqueAuditValue(input.idempotencyKey, "idempotency key", 200),
    actorId: assertOpaqueAuditValue(input.actorId, "actor id", 100), reasonCode: assertOpaqueAuditValue(input.reasonCode, "reason code", 100)
  });
}

async function organizationBillingModeWithClient(client: PoolClient, organizationId: string): Promise<OrganizationBillingMode> {
  const result = await client.query<{ active: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM organization_billing_grants
      WHERE organization_id = $1 AND entitlement = $2 AND status = 'active') AS active`,
    [assertTenantId(organizationId), ORGANIZATION_METER_ONLY]
  );
  return result.rows[0]?.active === true ? "meter-only" : "billable";
}

export async function organizationBillingMode(organizationId: string): Promise<OrganizationBillingMode> {
  const checkedOrgId = assertTenantId(organizationId);
  const rows = await scopedRead(`organizationBillingMode:${checkedOrgId}`, () => controlPlaneQuery<{ active: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM organization_billing_grants
      WHERE organization_id = $1 AND entitlement = $2 AND status = 'active') AS active`,
    [checkedOrgId, ORGANIZATION_METER_ONLY]
  ), { source: "control" });
  return rows[0]?.active === true ? "meter-only" : "billable";
}

/** Organization compute policy and ordering fence; admission can require a fresh read. */
export async function organizationBillingPolicy(organizationId: string, options?: { fresh?: boolean }): Promise<OrganizationBillingPolicy> {
  const checkedOrgId = assertTenantId(organizationId);
  const read = () => controlPlaneQuery<{ active: boolean; revision: string }>(
    `SELECT EXISTS (SELECT 1 FROM organization_billing_grants
       WHERE organization_id=$1 AND entitlement=$2 AND status='active') AS active,
       COALESCE((SELECT revision FROM organization_billing_policy_revisions
         WHERE organization_id=$1 AND entitlement=$2), 0)::text AS revision`,
    [checkedOrgId, ORGANIZATION_METER_ONLY]
  );
  const rows = await (options?.fresh ? read() : scopedRead(`organizationBillingPolicy:${checkedOrgId}`, read, { source: "control" }));
  return {
    mode: rows[0]?.active === true ? "meter-only" : "billable",
    revision: Number(rows[0]?.revision ?? 0)
  };
}

/**
 * Whether a Clerk user's verified staff email currently grants internal
 * access, read from the organization billing grant the Clerk webhook keeps on
 * their personal workspace. Operator grants on another organization do not
 * count, so the answer is about the person, not about a workspace's bill.
 * Anything that is not a Clerk user id has no grant to find.
 */
export async function verifiedEmailInternalAccess(clerkUserId: string): Promise<boolean> {
  if (!/^user_[A-Za-z0-9_]+$/.test(clerkUserId) || clerkUserId.length > 200) return false;
  const rows = await scopedRead(`verifiedEmailInternalAccess:${clerkUserId}`, () => controlPlaneQuery<{ active: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM organization_billing_grants
        WHERE organization_id = $1 AND entitlement = $2 AND status = 'active'
          AND source = 'verified_puffle_email' AND source_subject = $3
     ) AS active`,
    [organizationIdForClerk(clerkUserId), ORGANIZATION_METER_ONLY, clerkUserId]
  ), { source: "control" });
  return rows[0]?.active === true;
}

export async function setInternalFreeAccess(clerkUserId: string, active: boolean, sourceVersion: number): Promise<void> {
  if (!/^user_[A-Za-z0-9]+$/.test(clerkUserId)) throw new Error("invalid Clerk user id");
  if (!Number.isSafeInteger(sourceVersion) || sourceVersion < 0) throw new Error("invalid entitlement source version");
  await controlPlaneQuery(
    `INSERT INTO user_entitlements (clerk_user_id, entitlement, status, source, source_version)
     VALUES ($1, $2, $3, 'verified_puffle_email', $4)
     ON CONFLICT (clerk_user_id, entitlement) DO UPDATE
       SET status = EXCLUDED.status, source = EXCLUDED.source,
           source_version = EXCLUDED.source_version, updated_at = now()
     WHERE user_entitlements.source_version < EXCLUDED.source_version
        OR (user_entitlements.source_version = EXCLUDED.source_version
            AND user_entitlements.status = 'active' AND EXCLUDED.status = 'revoked')`,
    [clerkUserId, INTERNAL_FREE_ACCESS, active ? "active" : "revoked", sourceVersion]
  );
}

export async function hasInternalFreeAccess(clerkUserId: string): Promise<boolean> {
  if (!/^user_[A-Za-z0-9]+$/.test(clerkUserId)) return false;
  const rows = await scopedRead(`hasInternalFreeAccess:${clerkUserId}`, () => controlPlaneQuery<{ active: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM user_entitlements
        WHERE clerk_user_id = $1 AND entitlement = $2 AND status = 'active'
     ) AS active`,
    [clerkUserId, INTERNAL_FREE_ACCESS]
  ), { source: "control" });
  return rows[0]?.active === true;
}

export async function listInternalFreeAccessUserIds(): Promise<string[]> {
  const rows = await controlPlaneQuery<{ clerk_user_id: string }>(
    `SELECT clerk_user_id FROM user_entitlements
      WHERE entitlement = $1 AND status = 'active'
      ORDER BY clerk_user_id`,
    [INTERNAL_FREE_ACCESS]
  );
  return rows.map((row) => row.clerk_user_id);
}

export interface VerifiedEmailInternalAccessState {
  clerkUserId: string;
  active: boolean;
  sourceVersion: number;
}

export async function listVerifiedEmailInternalAccessStates(): Promise<VerifiedEmailInternalAccessState[]> {
  const rows = await controlPlaneQuery<{ clerk_user_id: string; status: "active" | "revoked"; source_version: string }>(
    `SELECT clerk_user_id, status, source_version FROM user_entitlements
      WHERE entitlement = $1 AND source = 'verified_puffle_email' ORDER BY clerk_user_id`,
    [INTERNAL_FREE_ACCESS]
  );
  return rows.map((row) => ({ clerkUserId: row.clerk_user_id, active: row.status === "active", sourceVersion: Number(row.source_version) }));
}

/** Operator-only migration read. Runtime billing must use organizationBillingPolicy instead. */
export async function listVerifiedEmailOrganizationBillingStates(): Promise<VerifiedEmailOrganizationBillingState[]> {
  const rows = await controlPlaneQuery<{
    source_subject: string;
    status: "active" | "revoked";
    external_version: string;
    revision: string;
  }>(
    `SELECT source_subject, status, external_version, revision FROM organization_billing_grants
      WHERE entitlement = $1 AND source = 'verified_puffle_email' ORDER BY source_subject`,
    [ORGANIZATION_METER_ONLY]
  );
  return rows.map((row) => ({
    clerkUserId: row.source_subject,
    active: row.status === "active",
    sourceVersion: Number(row.external_version),
    revision: Number(row.revision)
  }));
}

export type AutomationWebhookRouteState = "active" | "disabled" | "retired";
export interface AutomationWebhookRoute {
  publicRouteId: string;
  tenantId: string;
  automationId?: string | null;
  endpointId: string;
  generation: number;
  state: AutomationWebhookRouteState;
}

/** A live channel binding and the minimal credential health needed to route it safely. */
export interface ActiveChannelInstallation {
  channel: ChannelName;
  externalId: string;
  tenant: Tenant;
  hasCredential: boolean;
}

export const CHANNEL_NAMES = ["slack", "teams"] as const;

export type ChannelName = (typeof CHANNEL_NAMES)[number];

const TENANT_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

export function assertTenantId(tenantId: string): string {
  if (!TENANT_ID.test(tenantId)) throw new Error("tenantId must be a lowercase slug.");
  return tenantId;
}

/**
 * The channel names are a compile-time union, so a plain js caller such as the
 * tenant script can store `Slack` and nothing will ever match the lowercase
 * name the inbound lookup uses. That failure is invisible, a workspace that
 * quietly belongs to nobody, so refuse the name at write time instead.
 */
export function assertChannelName(channel: string): ChannelName {
  const known = CHANNEL_NAMES.find((name) => name === channel);
  if (known === undefined) throw new Error(`channel must be one of ${CHANNEL_NAMES.join(", ")}`);
  return known;
}

export function controlPlaneConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.CONTROL_PLANE_POSTGRES_URL) || (singleTenantMode(env) && memoryDatabaseConfigured(env));
}

/** The app is multi-tenant, so starting without its tenant directory is unsafe. */
export function requireControlPlaneConfigured(env: NodeJS.ProcessEnv = process.env): void {
  if (!controlPlaneConfigured(env)) {
    throw new Error("CONTROL_PLANE_POSTGRES_URL is required");
  }
}

export function controlPlaneConnectionString(): string {
  requireControlPlaneConfigured();
  return libpqCompatibleUrl(process.env.CONTROL_PLANE_POSTGRES_URL || memoryConnectionString());
}

let pool: Pool | null = null;
let ready: Promise<Pool> | null = null;
let placementPool: Pool | null = null;
let fencePool: Pool | null = null;

/**
 * Connections for `withActiveTenant`, kept apart from the shared pool because
 * a fence holds its connection across the tenant work it guards, which can
 * include a model call. Sharing the pool let a few memory extractions starve
 * every tenant, owner and billing lookup on the instance.
 */
async function fenceDb(): Promise<Pool> {
  await controlPlaneDb();
  if (fencePool === null) {
    fencePool = new Pool({
      connectionString: controlPlaneConnectionString(),
      max: configuredPoolSize(process.env.CONTROL_PLANE_POSTGRES_MAX_CONNECTIONS),
      idleTimeoutMillis: databasePoolIdleMs(DATABASE_POOL_IDLE_MS),
      connectionTimeoutMillis: CONNECTION_TIMEOUT_MS,
      query_timeout: QUERY_TIMEOUT_MS
    });
    fencePool.on("error", () => {});
  }
  return fencePool;
}

/**
 * Connections for org placement, kept apart from the shared control-plane pool
 * because a placement holds its connection across calls to clerk.
 */
async function placementDb(): Promise<Pool> {
  await controlPlaneDb();
  placementPool ??= new Pool({
    connectionString: controlPlaneConnectionString(),
    max: 4,
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 10_000,
    query_timeout: QUERY_TIMEOUT_MS
  });
  return placementPool;
}

const BILLING_SCHEMA_COLUMNS = {
  organization_billing_grants: [
    "organization_id", "entitlement", "source", "source_subject", "status",
    "external_version", "revision", "updated_at"
  ],
  organization_billing_grant_history: [
    "mutation_id", "organization_id", "entitlement", "source", "source_subject",
    "desired_status", "external_version", "expected_revision", "resulting_revision",
    "actor_id", "reason_code", "outcome", "created_at"
  ]
} as const;

async function validateOrganizationBillingSchema(handle: Pool | PoolClient): Promise<void> {
  const columns = await handle.query<{ table_name: string; column_name: string }>(
    `SELECT table_name, column_name FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = ANY($1::text[])`,
    [Object.keys(BILLING_SCHEMA_COLUMNS)]
  );
  const found = new Map<string, Set<string>>();
  for (const row of columns.rows) {
    const names = found.get(row.table_name) ?? new Set<string>();
    names.add(row.column_name);
    found.set(row.table_name, names);
  }
  for (const [table, required] of Object.entries(BILLING_SCHEMA_COLUMNS)) {
    for (const column of required) {
      if (!found.get(table)?.has(column)) throw new Error(`control-plane schema incomplete: ${table}.${column}`);
    }
  }
  const constraints = await handle.query<{ table_name: string; constraint_type: string; definition: string }>(
    `SELECT relation.relname AS table_name, item.contype AS constraint_type,
            pg_get_constraintdef(item.oid) AS definition
       FROM pg_constraint AS item
       JOIN pg_class AS relation ON relation.oid = item.conrelid
       JOIN pg_namespace AS namespace ON namespace.oid = relation.relnamespace
      WHERE namespace.nspname = current_schema()
        AND relation.relname = ANY($1::text[])`,
    [Object.keys(BILLING_SCHEMA_COLUMNS)]
  );
  const grantConstraints = constraints.rows.filter((row) => row.table_name === "organization_billing_grants");
  const historyConstraints = constraints.rows.filter((row) => row.table_name === "organization_billing_grant_history");
  const grantPrimary = grantConstraints.find((row) => row.constraint_type === "p")?.definition ?? "";
  const historyPrimary = historyConstraints.find((row) => row.constraint_type === "p")?.definition ?? "";
  if (grantPrimary !== "PRIMARY KEY (organization_id, entitlement, source, source_subject)") {
    throw new Error("control-plane schema incomplete: organization billing grant primary key");
  }
  if (historyPrimary !== "PRIMARY KEY (mutation_id)") {
    throw new Error("control-plane schema incomplete: organization billing history primary key");
  }
  for (const token of ["status", "source", "external_version", "revision"]) {
    if (!grantConstraints.some((row) => row.constraint_type === "c" && row.definition.includes(token))) {
      throw new Error(`control-plane schema incomplete: organization billing grant ${token} constraint`);
    }
  }
  for (const token of ["desired_status", "source", "expected_revision", "resulting_revision", "outcome"]) {
    if (!historyConstraints.some((row) => row.constraint_type === "c" && row.definition.includes(token))) {
      throw new Error(`control-plane schema incomplete: organization billing history ${token} constraint`);
    }
  }
  const indexes = await handle.query<{ indexname: string; indexdef: string }>(
    `SELECT indexname, indexdef FROM pg_indexes
      WHERE schemaname = current_schema() AND indexname = ANY($1::text[])`,
    [["organization_billing_grants_effective", "organization_billing_grant_history_by_org"]]
  );
  const effective = indexes.rows.find((row) => row.indexname === "organization_billing_grants_effective")?.indexdef ?? "";
  const history = indexes.rows.find((row) => row.indexname === "organization_billing_grant_history_by_org")?.indexdef ?? "";
  if (!effective.includes("(organization_id, entitlement)") || !effective.includes("WHERE (status = 'active'")) {
    throw new Error("control-plane schema incomplete: organization billing effective index");
  }
  if (!history.includes("(organization_id, created_at DESC)")) {
    throw new Error("control-plane schema incomplete: organization billing history index");
  }
}

async function controlPlaneDb(): Promise<Pool> {
  assertTestDatabaseBoundary();
  if (!ready) {
    pool ??= new Pool({
      connectionString: controlPlaneConnectionString(),
      max: configuredPoolSize(process.env.CONTROL_PLANE_POSTGRES_MAX_CONNECTIONS),
      idleTimeoutMillis: databasePoolIdleMs(DATABASE_POOL_IDLE_MS),
      connectionTimeoutMillis: CONNECTION_TIMEOUT_MS,
      query_timeout: QUERY_TIMEOUT_MS
    });
    const handle = pool;
    handle.on("error", () => {});
    // pg calls `connect(callback)` internally from `pool.query`, so the guard
    // wraps the callback and lets the pool keep its own release wiring.
    const connect = handle.connect.bind(handle);
    handle.connect = ((callback?: (error: Error | undefined, client?: PoolClient, release?: (releaseErr?: Error | boolean) => void) => void) => {
      if (typeof callback === "function") {
        return connect((error, client, release) => callback(error, client === undefined ? client : readScopeGuardedClient(client), release));
      }
      return connect().then((client) => readScopeGuardedClient(client));
    }) as Pool["connect"];
    ready = ensureSchema(handle, {
      scope: "control-plane",
      schema: CONTROL_PLANE_SCHEMA,
      validate: validateOrganizationBillingSchema
    }, { connectionString: controlPlaneConnectionString() })
      .then(() => bootstrapDeploymentSecrets(handle, process.env))
      .then(() => handle)
      .catch((cause: unknown) => {
        ready = null;
        throw cause;
      });
  }
  // Bound the caller's wait before it can run any application query or begin
  // an incident transaction. Schema initialization may finish later, but a
  // timed-out caller cannot resume and commit an abandoned receipt. Keep the
  // shared initialization promise so retries do not start competing migrations.
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      ready,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("control-plane initialization timed out")), 10_000);
      })
    ]);
  } finally { clearTimeout(timer); }
}

/**
 * Values only the deployment itself consumes, generated once so a self-hosted
 * install never has to hand-roll them. A set environment variable always wins.
 */
const BOOTSTRAP_SECRETS = [
  { env: "PUFFLE_CONFIG_KEY", generate: () => randomBytes(32).toString("base64") },
  { env: "PUFFLE_GATEWAY_TOKEN", generate: () => randomBytes(32).toString("hex") },
  { env: "PUFFLE_AUTH_SECRET", generate: () => randomBytes(32).toString("base64") }
] as const;

/** Runs inside the schema-init chain, so it must use the raw pool, never a control-plane query. */
async function bootstrapDeploymentSecrets(handle: Pool, env: NodeJS.ProcessEnv): Promise<void> {
  for (const secret of BOOTSTRAP_SECRETS) {
    if (env[secret.env]?.trim()) continue;
    const inserted = await handle.query<{ value: string }>(
      `INSERT INTO deployment_bootstrap (name, value) VALUES ($1, $2)
       ON CONFLICT (name) DO NOTHING RETURNING value`,
      [secret.env, secret.generate()]
    );
    const stored = inserted.rows[0] ?? (
      await handle.query<{ value: string }>("SELECT value FROM deployment_bootstrap WHERE name = $1", [secret.env])
    ).rows[0];
    if (!stored) throw new Error(`deployment bootstrap could not resolve ${secret.env}`);
    env[secret.env] = stored.value;
  }
}

/**
 * Fills any unset deployment secret onto `env` from the control plane,
 * creating it on first boot. The schema-init chain runs this for
 * `process.env`; callers needing an early or custom env may await it too.
 */
export async function ensureDeploymentSecrets(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  if (BOOTSTRAP_SECRETS.every((secret) => env[secret.env]?.trim())) return;
  await controlPlaneDb();
  for (const secret of BOOTSTRAP_SECRETS) {
    if (!env[secret.env]?.trim() && process.env[secret.env]) env[secret.env] = process.env[secret.env];
  }
}

/** The opt-in auth tables use the same locked schema ledger as the control plane. */
export async function ensureSelfhostAuthSchema(): Promise<void> {
  const db = await controlPlaneDb();
  await ensureSchema(db, {
    scope: "selfhost-auth",
    schema: SELFHOST_AUTH_SCHEMA,
    validate: validateSelfhostAuthSchema
  }, { connectionString: controlPlaneConnectionString() });
  // A recorded fingerprint alone must not hide a missing or incompatible table.
  const client = await db.connect();
  try {
    await validateSelfhostAuthSchema(client);
  } finally {
    client.release();
  }
}

/** @internal Shared only by focused control-plane state modules. */
export async function controlPlaneQuery<Row extends QueryResultRow>(
  sql: string,
  parameters: readonly unknown[] = []
): Promise<Row[]> {
  const db = await controlPlaneDb();
  // timedQuery drops the memoized control-plane reads before a write lands:
  // a failed write leaves them dropped, never stale.
  if (!/^\s*select\b/iu.test(sql)) forgetCachedRowsWrittenBy(sql);
  return timedQuery<Row>("control", db, sql, parameters);
}

interface BrowserLoginStoreMetadata extends QueryResultRow {
  postgres_url: string;
  status: string;
  sealed_key: string | null;
  migrated: boolean | null;
  membership_active: boolean;
}

/** @internal Fresh metadata, never a request-cached authorization decision.
 * Mutations must acquire the owner lock before reading through their client. */
export async function browserLoginStoreMetadata(orgId: string, principalId: string, client?: PoolClient): Promise<BrowserLoginStoreMetadata | undefined> {
  const rows = await controlPlaneQueryWithClient<BrowserLoginStoreMetadata>(client,
    `SELECT t.postgres_url,t.status,k.sealed_key,k.migrated,NOT EXISTS (
      SELECT 1 FROM clerk_membership_events m WHERE m.tenant_id=t.tenant_id
        AND m.clerk_user_id=regexp_replace($2::text,'^clerk:','') AND NOT m.active
    ) AS membership_active FROM tenants t LEFT JOIN tenant_browser_login_keys k ON k.tenant_id=t.tenant_id
    WHERE t.tenant_id=$1`, [assertTenantId(orgId), principalId]);
  return rows[0];
}

/** A dedicated transaction lock also works through transaction-mode poolers.
 * Do not reserve a shared-pool connection while work needs another one: callers
 * waiting for this lock could otherwise exhaust the pool and deadlock its owner.
 */
export async function withExecutorLifecycleLock<T>(tenantId: string, work: () => Promise<T>): Promise<T> {
  return withExecutorLock(`executor:${assertTenantId(tenantId)}`, work);
}

/** Branch-scoped Vercel variables are shared by every PR that uses the branch.
 * Hold a dedicated transaction lock across the complete remote mutation so cleanup
 * from an older PR cannot delete variables written by a later PR.
 */
export async function withPreviewBranchVariablesLock<T>(
  repository: string,
  branch: string,
  work: () => Promise<T>
): Promise<T> {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u.test(repository)) {
    throw new Error("preview repository is invalid");
  }
  if (
    branch.length === 0 || branch.length > 250 || branch.startsWith("-") || branch.includes("..")
    || !/^[A-Za-z0-9._/-]+$/u.test(branch)
  ) throw new Error("preview branch is invalid");

  const key = `preview-branch-variables:${repository.toLowerCase()}:${branch}`;
  return withExecutorLock(key, work, "90s");
}

async function withExecutorLock<T>(key: string, work: () => Promise<T>, lockTimeout: "15s" | "90s" = "15s"): Promise<T> {
  await controlPlaneDb();
  const client = new Client({ connectionString: controlPlaneConnectionString(), connectionTimeoutMillis: CONNECTION_TIMEOUT_MS });
  await client.connect();
  readScopeGuardedClient(client);
  try {
    // The timeout is one of this module's literals, so BEGIN and the setting
    // go as one simple-protocol message.
    await client.query(`BEGIN; SET LOCAL lock_timeout = '${lockTimeout}'`);
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [key]);
    const result = await work();
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally { await client.end(); }
}

/**
 * Transaction blocks `connect()` a client and issue writes through
 * `client.query`, bypassing `controlPlaneQuery`'s write invalidation. Guard
 * every client the pool hands out so a transactional write drops the
 * invocation's memoized reads the same way. The matching `SELECT`s inside
 * the transaction are served by postgres directly, not the read scope.
 */
const readScopeGuarded = Symbol.for("puffle.read-scope-guarded");

function readScopeGuardedClient<C extends { query: PoolClient["query"] }>(client: C): C {
  const target = client as C & { [readScopeGuarded]?: true };
  if (target[readScopeGuarded]) return client;
  const query = target.query.bind(target);
  target.query = function (this: C, ...args: Parameters<PoolClient["query"]>) {
    const first: unknown = args[0];
    const text = typeof first === "string" ? first : (first as { text?: unknown } | undefined)?.text;
    if (typeof text !== "string" || !/^\s*select\b/iu.test(text)) {
      clearReadScope("control", typeof text === "string" ? text : undefined);
      forgetCachedRowsWrittenBy(typeof text === "string" ? text : undefined);
    }
    return (query as (...forwarded: unknown[]) => unknown).apply(this, args);
  } as PoolClient["query"];
  target[readScopeGuarded] = true;
  return client;
}

/** @internal Runs a focused control-plane state change atomically. */
export async function withControlPlaneTransaction<T>(work: (client: PoolClient) => Promise<T>, options?: { operation?: string }): Promise<T> {
  const db = await controlPlaneDb();
  const client = await db.connect();
  let failure: Error | undefined;
  const ambient = options?.operation === undefined ? undefined : currentDatabaseDiagnostics();
  const observed = ambient === undefined ? undefined : {
    operation: options!.operation!,
    scope: { ...ambient, context: { ...ambient.context, store: "control" as const, connectionString: controlPlaneConnectionString() } }
  };
  let identity: TransactionIdentity | undefined;
  const started = performance.now();
  try {
    await beginTransaction(client, DEFAULT_TRANSACTION_SETTINGS);
    if (observed) {
      identity = await beginObservedTransaction(client, observed.scope, observed.operation)
        .catch(() => ({ transactionId: "unavailable" }));
    }
    const observedClient = observed && identity ? wrapObservedClient(client, {
      context: observed.scope.context, connectionString: observed.scope.context.connectionString,
      sink: observed.scope.sink, operation: observed.operation, identity
    }, { fired: false }) : client;
    const value = await work(observedClient);
    await client.query("COMMIT");
    if (observed && identity) {
      finishObservedTransaction(observed.scope, observed.operation, identity, "committed", Math.max(0, performance.now() - started));
    }
    return value;
  } catch (cause) {
    failure = cause instanceof Error ? cause : new Error(String(cause));
    const rolledBack = await client.query("ROLLBACK").then(() => true, () => false);
    if (observed && identity) {
      finishObservedTransaction(observed.scope, observed.operation, identity, rolledBack ? "rolled_back" : "cleanup_failed",
        Math.max(0, performance.now() - started), (cause as { code?: string })?.code);
    }
    throw cause;
  } finally {
    // As in transaction(): a failed unit of work can leave the client's
    // protocol stream desynced, so it is destroyed rather than reused.
    client.release(failure);
  }
}

/** @internal Commit a browser key before an independently committed tenant
 * import. Use a dedicated connection: the caller holds an owner transaction,
 * and a full application pool must not deadlock key creation. */
export async function persistBrowserLoginKey(orgId: string, sealedKey: string): Promise<void> {
  await controlPlaneDb();
  const client = new Client({
    connectionString: controlPlaneConnectionString(),
    connectionTimeoutMillis: CONNECTION_TIMEOUT_MS,
    query_timeout: QUERY_TIMEOUT_MS
  });
  try {
    await client.connect();
    readScopeGuardedClient(client);
    await client.query(`INSERT INTO tenant_browser_login_keys (tenant_id,sealed_key)
      VALUES ($1,$2) ON CONFLICT DO NOTHING`, [assertTenantId(orgId), sealedKey]);
  } finally {
    await client.end();
  }
}

async function controlPlaneQueryWithClient<Row extends QueryResultRow>(
  client: PoolClient | undefined,
  sql: string,
  parameters: readonly unknown[] = []
): Promise<Row[]> {
  if (client) {
    const result = await client.query<Row>(sql, parameters as unknown[]);
    return result.rows;
  }
  return controlPlaneQuery<Row>(sql, parameters);
}

interface AutomationWebhookRouteRow extends QueryResultRow {
  public_route_id:string; tenant_id:string; automation_id:string|null; endpoint_id:string; generation:string; state:AutomationWebhookRouteState;
}
const automationWebhookRouteFromRow=(row:AutomationWebhookRouteRow):AutomationWebhookRoute=>({publicRouteId:row.public_route_id,tenantId:row.tenant_id,automationId:row.automation_id,endpointId:row.endpoint_id,generation:Number(row.generation),state:row.state});

/** Publishes or rotates a content-free route. Older generations cannot overwrite newer state. */
export async function publishAutomationWebhookRoute(input:{publicRouteId:string;tenantId:string;automationId:string;endpointId:string;generation:number}):Promise<AutomationWebhookRoute>{
  if(!Number.isSafeInteger(input.generation)||input.generation<1) throw new Error("generation must be a positive integer");
  const rows=await controlPlaneQuery<AutomationWebhookRouteRow>(`INSERT INTO automation_webhook_routes (public_route_id,tenant_id,automation_id,endpoint_id,generation,state) VALUES ($1,$2,$3,$4,$5,'active') ON CONFLICT (public_route_id) DO UPDATE SET tenant_id=EXCLUDED.tenant_id,automation_id=EXCLUDED.automation_id,endpoint_id=EXCLUDED.endpoint_id,generation=EXCLUDED.generation,state='active',updated_at=now() WHERE automation_webhook_routes.tenant_id=EXCLUDED.tenant_id AND automation_webhook_routes.endpoint_id=EXCLUDED.endpoint_id AND automation_webhook_routes.generation<=EXCLUDED.generation RETURNING *`,[input.publicRouteId,assertTenantId(input.tenantId),input.automationId,input.endpointId,input.generation]);
  if(!rows[0]) throw new Error("webhook route generation changed"); return automationWebhookRouteFromRow(rows[0]);
}
export async function disableAutomationWebhookRoute(input:{publicRouteId:string;tenantId:string;endpointId:string;generation:number}):Promise<boolean>{return (await controlPlaneQuery(`UPDATE automation_webhook_routes SET state='disabled',updated_at=now() WHERE public_route_id=$1 AND tenant_id=$2 AND endpoint_id=$3 AND generation=$4 AND state='active' RETURNING public_route_id`,[input.publicRouteId,input.tenantId,input.endpointId,input.generation])).length===1}
export async function retireAutomationWebhookRoute(input:{publicRouteId:string;tenantId:string;endpointId:string;generation:number}):Promise<boolean>{return (await controlPlaneQuery(`UPDATE automation_webhook_routes SET state='retired',updated_at=now() WHERE public_route_id=$1 AND tenant_id=$2 AND endpoint_id=$3 AND generation=$4 AND state IN ('active','disabled') RETURNING public_route_id`,[input.publicRouteId,input.tenantId,input.endpointId,input.generation])).length===1}
export async function deleteAutomationWebhookRoute(input:{publicRouteId:string;tenantId:string;endpointId:string;generation:number}):Promise<boolean>{return (await controlPlaneQuery(`DELETE FROM automation_webhook_routes WHERE public_route_id=$1 AND tenant_id=$2 AND endpoint_id=$3 AND generation=$4 RETURNING public_route_id`,[input.publicRouteId,assertTenantId(input.tenantId),input.endpointId,input.generation])).length===1}
export async function deleteAutomationWebhookRoutes(tenantId:string,automationId:string,endpointIds:string[]=[]):Promise<number>{
  return (await controlPlaneQuery(`DELETE FROM automation_webhook_routes WHERE tenant_id=$1 AND (automation_id=$2 OR endpoint_id=ANY($3::text[])) RETURNING public_route_id`,[assertTenantId(tenantId),automationId,endpointIds])).length;
}
export async function tagAutomationWebhookRoutes(tenantId:string,automationId:string,endpointIds:string[]):Promise<number>{
  if(endpointIds.length===0)return 0;
  return (await controlPlaneQuery(`UPDATE automation_webhook_routes SET automation_id=$2,updated_at=now() WHERE tenant_id=$1 AND endpoint_id=ANY($3::text[]) AND automation_id IS NULL RETURNING public_route_id`,[assertTenantId(tenantId),automationId,endpointIds])).length;
}
export async function listAutomationWebhookRoutes(tenantId:string):Promise<AutomationWebhookRoute[]>{return (await controlPlaneQuery<AutomationWebhookRouteRow>(`SELECT public_route_id,tenant_id,automation_id,endpoint_id,generation,state FROM automation_webhook_routes WHERE tenant_id=$1 ORDER BY public_route_id`,[assertTenantId(tenantId)])).map(automationWebhookRouteFromRow)}
export async function resolveAutomationWebhookRoute(publicRouteId:string):Promise<(AutomationWebhookRoute & {tenant:Tenant})|null>{const rows=await controlPlaneQuery<AutomationWebhookRouteRow & TenantRow>(`SELECT r.public_route_id,r.tenant_id,r.automation_id,r.endpoint_id,r.generation,r.state,t.postgres_url,t.status FROM automation_webhook_routes r JOIN tenants t ON t.tenant_id=r.tenant_id WHERE r.public_route_id=$1 AND r.state='active' AND t.status='active'`,[publicRouteId]);const row=rows[0];return row?{...automationWebhookRouteFromRow(row),tenant:toTenant(row)}:null}

interface TenantRow extends QueryResultRow {
  tenant_id: string;
  postgres_url: string;
  status: string;
}

function toTenant(row: TenantRow): Tenant {
  return { tenantId: row.tenant_id, postgresUrl: row.postgres_url, status: row.status };
}

/**
 * The tenant a request belongs to, or nothing. A tenant that is not active is
 * nothing here too: a suspended customer that still resolves on one path is a
 * customer who is not really suspended. Use `findTenant` to see a tenant
 * whatever its status, which is an administrative question, not a request one.
 */
export async function getTenant(tenantId: string): Promise<Tenant | null> {
  const tenant = await findTenant(tenantId);
  return tenant?.status === "active" ? tenant : null;
}

/**
 * Active tenant rows this process read recently. Every hook, recall, tool
 * call and console request resolves its tenant, and the row (database and
 * status) almost never changes, so each one paid a control-plane round trip
 * for the same answer. An active row serves for the same bound a turn already
 * accepts for a suspension; a missing or inactive row is never kept, so a new
 * or restored workspace is seen at once. Writes in this process forget the
 * row immediately.
 */
/**
 * How long another process may still use an active tenant row it cached. An
 * operator step that suspends a workspace and then moves its data waits this
 * long first, so no server is still writing to the database being copied.
 */
export const ACTIVE_TENANT_ROW_CACHE_MS = STATUS_READ_FRESH_MS;
const ACTIVE_TENANT_ROWS_MAX = 1_000;
const activeTenantRows = new Map<string, { row: TenantRow; at: number }>();
const pendingTenantRows = new Map<string, Promise<TenantRow | undefined>>();
let tenantRowsGeneration = 0;

/**
 * Drops the process caches a control-plane write may have changed. Unknown
 * statement text drops them all. A session owner only changes when a
 * workspace move or merge rewrites or deletes it; the readiness marker
 * updates leave the owner alone.
 */
function forgetCachedRowsWrittenBy(text: string | undefined): void {
  if (text === undefined || /\btenants\b/iu.test(text)) forgetActiveTenantRows();
  if (text === undefined || (/\bsession_owners\b/iu.test(text) && (
    /^\s*(with\b[\s\S]*)?\bdelete\b/iu.test(text)
    || /\b(tenant_id|principal_id)"?\s*=/iu.test(/\bset\b([\s\S]*?)(\bwhere\b|$)/iu.exec(text)?.[1] ?? "")
  ))) forgetSessionOwners();
}

/** Forgets the named rows, or every row when none is named. */
function forgetActiveTenantRows(...tenantIds: string[]): void {
  tenantRowsGeneration += 1;
  if (tenantIds.length === 0) {
    activeTenantRows.clear();
    pendingTenantRows.clear();
  }
  for (const tenantId of tenantIds) {
    activeTenantRows.delete(tenantId);
    pendingTenantRows.delete(tenantId);
  }
}

export async function findTenant(tenantId: string): Promise<Tenant | null> {
  const cached = activeTenantRows.get(tenantId);
  if (cached !== undefined && Date.now() - cached.at <= ACTIVE_TENANT_ROW_CACHE_MS) return toTenant(cached.row);
  let pending = pendingTenantRows.get(tenantId);
  if (pending === undefined) {
    // A read that started before a write in this process may return the old
    // row, so it is only kept when no tenant write landed while it ran.
    const generation = tenantRowsGeneration;
    const read: Promise<TenantRow | undefined> = controlPlaneQuery<TenantRow>(
      "SELECT tenant_id, postgres_url, status FROM tenants WHERE tenant_id = $1",
      [tenantId]
    ).then(rows => {
      const row = rows[0];
      activeTenantRows.delete(tenantId);
      if (row?.status === "active" && generation === tenantRowsGeneration) {
        if (activeTenantRows.size >= ACTIVE_TENANT_ROWS_MAX) {
          const oldest = activeTenantRows.keys().next().value;
          if (oldest !== undefined) activeTenantRows.delete(oldest);
        }
        activeTenantRows.set(tenantId, { row, at: Date.now() });
      }
      return row;
    }).finally(() => {
      if (pendingTenantRows.get(tenantId) === read) pendingTenantRows.delete(tenantId);
    });
    pending = read;
    pendingTenantRows.set(tenantId, read);
  }
  const row = await pending;
  return row ? toTenant(row) : null;
}

export async function listTenants(): Promise<Tenant[]> {
  const rows = await controlPlaneQuery<TenantRow>(
    "SELECT tenant_id, postgres_url, status FROM tenants ORDER BY tenant_id"
  );
  return rows.map(toTenant);
}

/**
 * The tenant snapshot used by background work. Filtering in the control plane
 * keeps suspended tenants out of work that would otherwise open their memory
 * databases, while callers that need the administrative view use listTenants.
 */
export async function listActiveTenants(): Promise<Tenant[]> {
  const rows = await controlPlaneQuery<TenantRow>(
    "SELECT tenant_id, postgres_url, status FROM tenants WHERE status = 'active' ORDER BY tenant_id"
  );
  return rows.map(toTenant);
}

/**
 * Runs work for an active tenant while holding a shared control-plane row lock.
 *
 * Long-running tenant work normally should not hold a control-plane
 * transaction. Use this only for work that must finish before a suspension or
 * tenant database reconfiguration can take effect. Both operations update the
 * same row, so PostgreSQL makes their commits wait until `work` finishes.
 */
export async function withActiveTenant<T>(
  tenantId: string,
  work: (tenant: Tenant) => Promise<T>
): Promise<T | null> {
  const id = assertTenantId(tenantId);
  const db = await fenceDb();
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const rows = await client.query<TenantRow>(
      `SELECT tenant_id, postgres_url, status
         FROM tenants
        WHERE tenant_id = $1 AND status = 'active'
        FOR SHARE`,
      [id]
    );
    const row = rows.rows[0];
    if (!row) {
      await client.query("COMMIT");
      return null;
    }
    const value = await work(toTenant(row));
    await client.query("COMMIT");
    return value;
  } catch (cause) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw cause;
  } finally {
    client.release();
  }
}

/**
 * The address to tenant lookup every inbound channel makes. An address nobody
 * has claimed resolves to nothing, and the caller is expected to reject the
 * message rather than pick a default tenant: a message delivered to the wrong
 * customer's memory cannot be taken back.
 */
export async function tenantForBinding(channel: ChannelName, externalId: string): Promise<Tenant | null> {
  const normalized = externalId.trim().toLowerCase();
  const rows = await scopedRead(`tenantForBinding:${channel}:${normalized}`, () => controlPlaneQuery<TenantRow>(
    `SELECT t.tenant_id, t.postgres_url, t.status
       FROM channel_bindings b
       JOIN tenants t ON t.tenant_id = b.tenant_id
      WHERE b.channel = $1 AND b.external_id = $2 AND t.status = 'active'`,
    [channel, normalized]
  ), { freshMs: STATUS_READ_FRESH_MS, source: "control" });
  return rows[0] ? toTenant(rows[0]) : null;
}

export interface WhatsAppLink {
  accountId: string;
  tenantId: string;
  clerkUserId: string;
  displayName: string | null;
}

interface WhatsAppLinkRow extends QueryResultRow {
  account_id: string;
  tenant_id: string;
  clerk_user_id: string;
  display_name: string | null;
}

function toWhatsAppLink(row: WhatsAppLinkRow): WhatsAppLink {
  return { accountId: row.account_id, tenantId: row.tenant_id, clerkUserId: row.clerk_user_id, displayName: row.display_name };
}

/**
 * Binds an account to a member, replacing that member's previous link. Runs
 * under a per-member lock so overlapping callbacks and a disconnect cannot
 * interleave; removing the previous row queues its Unipile account for cleanup.
 *
 * With `attemptNonce`, the link lands only if it came from the member's newest
 * link page, and that page is marked linked in the same transaction. A late
 * callback from an older page, or one for an account already being deleted,
 * is "stale": nothing changes, and an unbound account is queued for deletion.
 */
export async function saveWhatsAppLink(link: WhatsAppLink, attemptNonce?: string): Promise<WhatsAppLink | null | "stale"> {
  return withControlPlaneTransaction(async client => {
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`whatsapp-link:${link.tenantId}:${link.clerkUserId}`]);
    if (attemptNonce !== undefined) {
      const attempt = await client.query<{ nonce: string }>(
        `SELECT nonce FROM whatsapp_link_attempts WHERE tenant_id = $1 AND clerk_user_id = $2`,
        [link.tenantId, link.clerkUserId]
      );
      const deleting = await client.query(`SELECT 1 FROM whatsapp_account_cleanups WHERE account_id = $1`, [link.accountId]);
      if (attempt.rows[0]?.nonce !== attemptNonce || deleting.rows.length > 0) {
        await client.query(
          `INSERT INTO whatsapp_account_cleanups (account_id)
           SELECT $1 WHERE NOT EXISTS (SELECT 1 FROM whatsapp_links WHERE account_id = $1)
           ON CONFLICT DO NOTHING`,
          [link.accountId]
        );
        return "stale";
      }
      await client.query(
        `UPDATE whatsapp_link_attempts SET outcome = 'linked', updated_at = now() WHERE tenant_id = $1 AND clerk_user_id = $2 AND nonce = $3`,
        [link.tenantId, link.clerkUserId, attemptNonce]
      );
    }
    const current = await client.query<WhatsAppLinkRow>(
      `SELECT account_id, tenant_id, clerk_user_id, display_name FROM whatsapp_links WHERE tenant_id = $1 AND clerk_user_id = $2`,
      [link.tenantId, link.clerkUserId]
    );
    const previous = current.rows[0] ? toWhatsAppLink(current.rows[0]) : null;
    const replaced = previous && previous.accountId !== link.accountId ? previous : null;
    if (replaced) await client.query(`DELETE FROM whatsapp_links WHERE account_id = $1`, [replaced.accountId]);
    await client.query(
      `INSERT INTO whatsapp_links (account_id, tenant_id, clerk_user_id, display_name)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (account_id) DO UPDATE SET display_name = EXCLUDED.display_name
        WHERE whatsapp_links.tenant_id = EXCLUDED.tenant_id AND whatsapp_links.clerk_user_id = EXCLUDED.clerk_user_id`,
      [link.accountId, link.tenantId, link.clerkUserId, link.displayName]
    );
    await client.query(`DELETE FROM whatsapp_account_cleanups WHERE account_id = $1`, [link.accountId]);
    return replaced;
  });
}

export async function whatsAppLinkFor(tenantId: string, clerkUserId: string): Promise<WhatsAppLink | null> {
  const rows = await controlPlaneQuery<WhatsAppLinkRow>(
    `SELECT account_id, tenant_id, clerk_user_id, display_name FROM whatsapp_links WHERE tenant_id = $1 AND clerk_user_id = $2`,
    [tenantId, clerkUserId]
  );
  return rows[0] ? toWhatsAppLink(rows[0]) : null;
}

export async function whatsAppLinkForAccount(accountId: string): Promise<WhatsAppLink | null> {
  const rows = await controlPlaneQuery<WhatsAppLinkRow>(
    `SELECT account_id, tenant_id, clerk_user_id, display_name FROM whatsapp_links WHERE account_id = $1`,
    [accountId]
  );
  return rows[0] ? toWhatsAppLink(rows[0]) : null;
}

/** Removes the member's link only if it is still this account, so a newer link survives. */
/**
 * Removes the member's link to one account. With `endLinkPages`, as for a
 * disconnect the person approved, their open link pages are ended under the
 * same lock, so a page scanned late cannot link WhatsApp again afterwards.
 */
export async function deleteWhatsAppLink(
  tenantId: string,
  clerkUserId: string,
  accountId: string,
  options: { endLinkPages?: boolean } = {}
): Promise<WhatsAppLink | null> {
  return withControlPlaneTransaction(async client => {
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`whatsapp-link:${tenantId}:${clerkUserId}`]);
    if (options.endLinkPages) {
      await client.query(`DELETE FROM whatsapp_link_attempts WHERE tenant_id = $1 AND clerk_user_id = $2`, [tenantId, clerkUserId]);
    }
    const rows = await client.query<WhatsAppLinkRow>(
      `DELETE FROM whatsapp_links WHERE tenant_id = $1 AND clerk_user_id = $2 AND account_id = $3
       RETURNING account_id, tenant_id, clerk_user_id, display_name`,
      [tenantId, clerkUserId, accountId]
    );
    return rows.rows[0] ? toWhatsAppLink(rows.rows[0]) : null;
  });
}

/**
 * Ends the member's open link pages when they have no saved link yet, under the
 * link lock, so a page scanned after an unlink cannot link WhatsApp.
 */
export async function endWhatsAppLinkPages(tenantId: string, clerkUserId: string): Promise<void> {
  await withControlPlaneTransaction(async client => {
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`whatsapp-link:${tenantId}:${clerkUserId}`]);
    await client.query(`DELETE FROM whatsapp_link_attempts WHERE tenant_id = $1 AND clerk_user_id = $2`, [tenantId, clerkUserId]);
  });
}

export async function pendingWhatsAppCleanups(limit = 20): Promise<string[]> {
  const rows = await controlPlaneQuery<{ account_id: string }>(
    `SELECT c.account_id FROM whatsapp_account_cleanups c
      WHERE NOT EXISTS (SELECT 1 FROM whatsapp_links l WHERE l.account_id = c.account_id)
      ORDER BY c.attempted_at NULLS FIRST, c.queued_at LIMIT $1`,
    [Math.max(1, Math.min(limit, 100))]
  );
  return rows.map(row => row.account_id);
}

export async function finishWhatsAppCleanup(accountId: string): Promise<void> {
  await controlPlaneQuery(`DELETE FROM whatsapp_account_cleanups WHERE account_id = $1`, [accountId]);
}

/** Moves a cleanup whose delete failed behind the others, so it cannot block them. */
export async function deferWhatsAppCleanup(accountId: string): Promise<void> {
  await controlPlaneQuery(`UPDATE whatsapp_account_cleanups SET attempted_at = now() WHERE account_id = $1`, [accountId]);
}

export interface WhatsAppLinkAttempt { outcome: "pending" | "failed" | "linked"; expiresAt: Date }

/** Records the member's newest link page; an older page's callback no longer updates it. */
export async function startWhatsAppLinkAttempt(tenantId: string, clerkUserId: string, nonce: string, expiresAt: Date): Promise<void> {
  await controlPlaneQuery(
    `INSERT INTO whatsapp_link_attempts (tenant_id, clerk_user_id, nonce, expires_at) VALUES ($1, $2, $3, $4)
     ON CONFLICT (tenant_id, clerk_user_id) DO UPDATE SET nonce = EXCLUDED.nonce, expires_at = EXCLUDED.expires_at, outcome = 'pending', updated_at = now()`,
    [tenantId, clerkUserId, nonce, expiresAt]
  );
}

export async function settleWhatsAppLinkAttempt(tenantId: string, clerkUserId: string, nonce: string, outcome: "failed" | "linked"): Promise<void> {
  await controlPlaneQuery(
    `UPDATE whatsapp_link_attempts SET outcome = $4, updated_at = now() WHERE tenant_id = $1 AND clerk_user_id = $2 AND nonce = $3`,
    [tenantId, clerkUserId, nonce, outcome]
  );
}

export async function whatsAppLinkAttemptFor(tenantId: string, clerkUserId: string): Promise<WhatsAppLinkAttempt | null> {
  const rows = await controlPlaneQuery<{ outcome: WhatsAppLinkAttempt["outcome"]; expires_at: Date }>(
    `SELECT outcome, expires_at FROM whatsapp_link_attempts WHERE tenant_id = $1 AND clerk_user_id = $2`,
    [tenantId, clerkUserId]
  );
  return rows[0] ? { outcome: rows[0].outcome, expiresAt: new Date(rows[0].expires_at) } : null;
}

export type WhatsAppSendClaim =
  | { claimed: true }
  | { claimed: false; status: "sending" | "sent" | "failed"; messageId: string | null };

/** Claims a send for one tool call. A second claim reports the first one's outcome. */
export async function claimWhatsAppSend(tenantId: string, sessionId: string, callId: string, accountId: string): Promise<WhatsAppSendClaim> {
  const inserted = await controlPlaneQuery<{ call_id: string }>(
    `INSERT INTO whatsapp_sends (tenant_id, session_id, call_id, account_id) VALUES ($1, $2, $3, $4)
     ON CONFLICT DO NOTHING RETURNING call_id`,
    [tenantId, sessionId, callId, accountId]
  );
  if (inserted.length > 0) return { claimed: true };
  const rows = await controlPlaneQuery<{ status: "sending" | "sent" | "failed"; message_id: string | null }>(
    `SELECT status, message_id FROM whatsapp_sends WHERE tenant_id = $1 AND session_id = $2 AND call_id = $3`,
    [tenantId, sessionId, callId]
  );
  return { claimed: false, status: rows[0]?.status ?? "sending", messageId: rows[0]?.message_id ?? null };
}

/** Claims one inbound WhatsApp message. False when it was already handled. */
export async function claimWhatsAppInbound(accountId: string, messageId: string): Promise<boolean> {
  const inserted = await controlPlaneQuery<{ message_id: string }>(
    `INSERT INTO whatsapp_inbound_messages (account_id, message_id) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING message_id`,
    [accountId, messageId]
  );
  if (inserted.length > 0 && Math.random() < 0.01) {
    await controlPlaneQuery(`DELETE FROM whatsapp_inbound_messages WHERE received_at < now() - interval '30 days'`).catch(() => undefined);
  }
  return inserted.length > 0;
}

/** Gives a claimed message back when its turn could not be started, so Unipile's retry can. */
export async function releaseWhatsAppInbound(accountId: string, messageId: string): Promise<void> {
  await controlPlaneQuery(`DELETE FROM whatsapp_inbound_messages WHERE account_id = $1 AND message_id = $2`, [accountId, messageId]);
}

/** True for the one caller that may register this url's webhook now; a stale claim is taken over. */
export async function claimWhatsAppWebhookSetup(requestUrl: string): Promise<boolean> {
  const rows = await controlPlaneQuery<{ request_url: string }>(
    `INSERT INTO whatsapp_webhook_setups (request_url) VALUES ($1)
     ON CONFLICT (request_url) DO UPDATE SET claimed_at = now()
       WHERE whatsapp_webhook_setups.claimed_at < now() - interval '2 minutes'
     RETURNING request_url`,
    [requestUrl]
  );
  return rows.length > 0;
}

export async function settleWhatsAppSend(tenantId: string, sessionId: string, callId: string, status: "sent" | "failed", messageId: string | null): Promise<void> {
  await controlPlaneQuery(
    `UPDATE whatsapp_sends SET status = $4, message_id = $5 WHERE tenant_id = $1 AND session_id = $2 AND call_id = $3 AND status = 'sending'`,
    [tenantId, sessionId, callId, status, messageId]
  );
}

/**
 * The token puffle speaks to one workspace with, keyed by the same address the
 * binding is keyed by rather than by tenant: it is the workspace's credential,
 * and rebinding or releasing the workspace revokes the old token. Sealed on
 * the way in, so the row is never a usable token on its own.
 */
export async function saveChannelSecret(
  channel: ChannelName,
  externalId: string,
  secret: string
): Promise<void> {
  await controlPlaneQuery(
    `INSERT INTO channel_credentials (channel, external_id, sealed_secret) VALUES ($1, $2, $3)
     ON CONFLICT (channel, external_id)
     DO UPDATE SET sealed_secret = EXCLUDED.sealed_secret, updated_at = now()`,
    [assertChannelName(channel), externalId.trim().toLowerCase(), seal(secret)]
  );
}

export async function channelSecret(
  channel: ChannelName,
  externalId: string
): Promise<string | null> {
  const rows = await controlPlaneQuery<{ sealed_secret: string }>(
    "SELECT sealed_secret FROM channel_credentials WHERE channel = $1 AND external_id = $2",
    [assertChannelName(channel), externalId.trim().toLowerCase()]
  );
  const row = rows[0];
  return row ? open(row.sealed_secret) : null;
}

/**
 * Opens a channel credential only while its binding still belongs to this
 * tenant. Keeping the binding and credential lookup in one query means a
 * concurrent rebind cannot make an old tenant send through the new tenant's
 * credential.
 */
export async function channelSecretForTenant(
  channel: ChannelName,
  externalId: string,
  tenantId: string
): Promise<string | null> {
  const rows = await controlPlaneQuery<{ sealed_secret: string }>(
    `SELECT c.sealed_secret
       FROM channel_credentials c
       JOIN channel_bindings b ON b.channel = c.channel AND b.external_id = c.external_id
      WHERE c.channel = $1 AND c.external_id = $2 AND b.tenant_id = $3`,
    [assertChannelName(channel), externalId.trim().toLowerCase(), assertTenantId(tenantId)]
  );
  return rows[0] ? open(rows[0].sealed_secret) : null;
}

export async function hasChannelSecret(
  channel: ChannelName,
  externalId: string
): Promise<boolean> {
  const rows = await controlPlaneQuery<{ external_id: string }>(
    "SELECT external_id FROM channel_credentials WHERE channel = $1 AND external_id = $2",
    [assertChannelName(channel), externalId.trim().toLowerCase()]
  );
  return rows.length > 0;
}

/**
 * Lists routable bindings in one control-plane read. A suspended tenant is
 * deliberately absent, while a missing credential stays visible so its owner
 * can reconnect without relinquishing the mailbox.
 */
export async function listActiveChannelInstallations(
  channel?: ChannelName
): Promise<ActiveChannelInstallation[]> {
  const name = channel === undefined ? undefined : assertChannelName(channel);
  const rows = await controlPlaneQuery<
    TenantRow & { channel: ChannelName; external_id: string; has_credential: boolean }
  >(
    `SELECT b.channel, b.external_id, t.tenant_id, t.postgres_url, t.status,
            (c.external_id IS NOT NULL) AS has_credential
       FROM channel_bindings b
       JOIN tenants t ON t.tenant_id = b.tenant_id AND t.status = 'active'
       LEFT JOIN channel_credentials c ON c.channel = b.channel AND c.external_id = b.external_id
      WHERE b.channel = ANY($2::text[]) AND ($1::text IS NULL OR b.channel = $1)
      ORDER BY b.channel, b.external_id`,
    [name ?? null, CHANNEL_NAMES]
  );
  return rows.map((row) => ({
    channel: row.channel,
    externalId: row.external_id,
    tenant: toTenant(row),
    hasCredential: row.has_credential
  }));
}

/**
 * Removes a broken credential without releasing the mailbox binding. This is
 * the terminal refresh-token path: only its current owner may reconnect it.
 */
export async function clearChannelSecret(
  channel: ChannelName,
  externalId: string,
  tenantId: string
): Promise<void> {
  await controlPlaneQuery(
    `DELETE FROM channel_credentials c
      USING channel_bindings b
      WHERE c.channel = b.channel
        AND c.external_id = b.external_id
        AND b.channel = $1
        AND b.external_id = $2
        AND b.tenant_id = $3`,
    [
      assertChannelName(channel),
      externalId.trim().toLowerCase(),
      assertTenantId(tenantId)
    ]
  );
}

/**
 * Runs a credential-dependent operation while the binding, its tenant, and
 * its credential are locked together. Release, rebind, suspension, and a
 * terminal-credential clear all wait for the operation to finish; if any one
 * won first, the operation receives no credential and does nothing.
 *
 * Keep the work small: this is the final authorization boundary immediately
 * around a provider call, not a general-purpose control-plane transaction.
 */
export async function withChannelCredential<T>(
  channel: ChannelName,
  externalId: string,
  tenantId: string,
  work: (secret: string, tenant: Tenant) => Promise<T>
): Promise<T | null> {
  const name = assertChannelName(channel);
  const address = externalId.trim().toLowerCase();
  const owner = assertTenantId(tenantId);
  const db = await controlPlaneDb();
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const rows = await client.query<
      TenantRow & { sealed_secret: string }
    >(
      `SELECT t.tenant_id, t.postgres_url, t.status, c.sealed_secret
         FROM channel_bindings b
         JOIN tenants t ON t.tenant_id = b.tenant_id
         JOIN channel_credentials c ON c.channel = b.channel AND c.external_id = b.external_id
        WHERE b.channel = $1 AND b.external_id = $2 AND b.tenant_id = $3 AND t.status = 'active'
        FOR UPDATE OF b, t, c`,
      [name, address, owner]
    );
    const row = rows.rows[0];
    if (!row) {
      await client.query("COMMIT");
      return null;
    }
    const value = await work(open(row.sealed_secret), toTenant(row));
    await client.query("COMMIT");
    return value;
  } catch (cause) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw cause;
  } finally {
    client.release();
  }
}

async function enforceTenantCapacity(client: PoolClient, tenantId: string): Promise<void> {
  if (!singleTenantMode()) return;
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", ["tenant-capacity:single-tenant"]);
  const other = await client.query("SELECT 1 FROM tenants WHERE tenant_id <> $1 LIMIT 1", [tenantId]);
  if (other.rows.length > 0) throw new TenantCapacityError();
}

export async function saveTenant(
  tenantId: string,
  postgresUrl: string,
  options: { executorBackend?: "v2" } = {}
): Promise<void> {
  if (options.executorBackend === "v2") {
    // Publish signup and its native key together. A racing retry must not
    // overwrite an existing workspace's database, backend, or credential key.
    await withControlPlaneTransaction(async (client) => {
      await enforceTenantCapacity(client, assertTenantId(tenantId));
      const inserted = await client.query<{ status: string }>(
        `INSERT INTO tenants (tenant_id, postgres_url, status)
         VALUES ($1, $2, CASE WHEN EXISTS (
           SELECT 1 FROM retired_workspaces WHERE tenant_id=$1
         ) THEN 'suspended' ELSE 'active' END)
         ON CONFLICT (tenant_id) DO NOTHING RETURNING status`,
        [assertTenantId(tenantId), postgresUrl]
      );
      // Seed for suspended rows too: a retired workspace must have its backend
      // ready when an operator restores it. Dispatch stays gated by
      // executorV2CredentialKey, which requires active and not retired.
      if (inserted.rows[0] !== undefined) {
        await client.query(
          `INSERT INTO tenant_executor_v2 (tenant_id, sealed_credential_key, enabled)
           VALUES ($1, $2, true)`,
          [tenantId, seal(randomBytes(32).toString("hex"))]
        );
      }
    });
    return;
  }
  const statement = `INSERT INTO tenants (tenant_id, postgres_url, status)
     VALUES (
       $1,
       $2,
       CASE WHEN EXISTS (
         SELECT 1 FROM retired_workspaces WHERE tenant_id = $1
       ) THEN 'suspended' ELSE 'active' END
     )
     ON CONFLICT (tenant_id) DO UPDATE SET postgres_url = EXCLUDED.postgres_url`;
  const values = [assertTenantId(tenantId), postgresUrl];
  if (singleTenantMode()) {
    await withControlPlaneTransaction(async (client) => {
      await enforceTenantCapacity(client, tenantId);
      await client.query(statement, values);
    });
  } else {
    await controlPlaneQuery(statement, values);
  }
  forgetActiveTenantRows(tenantId);
}

/** Records that a workspace must not return as active after it is provisioned. */
export async function recordTenantRetirement(tenantId: string, reason: string): Promise<boolean> {
  return withExecutorLifecycleLock(tenantId, async () => {
    const rows = await controlPlaneQuery<{ tenant_id: string }>(
      `INSERT INTO retired_workspaces (tenant_id, reason)
       VALUES ($1, $2)
       ON CONFLICT (tenant_id) DO NOTHING
       RETURNING tenant_id`,
      [assertTenantId(tenantId), reason]
    );
    return rows.length === 1;
  });
}

/**
 * The erasure outcome, written onto the tombstone so the audit record lives in
 * the control plane rather than only in a log line: how many tenant and
 * control-plane rows went, and how many blob files.
 */
export async function recordWorkspaceErasureReceipt(
  tenantId: string,
  detail: { tenantRows: Record<string, number>; controlPlaneRows: Record<string, number>; blobsDeleted: number }
): Promise<void> {
  await controlPlaneQuery(
    "UPDATE retired_workspaces SET detail = $2 WHERE tenant_id = $1",
    [assertTenantId(tenantId), JSON.stringify(detail)]
  );
}

/** Whether a workspace has a durable retirement tombstone. */
export async function isTenantRetired(tenantId: string): Promise<boolean> {
  const rows = await controlPlaneQuery<{ tenant_id: string }>(
    "SELECT tenant_id FROM retired_workspaces WHERE tenant_id = $1",
    [assertTenantId(tenantId)]
  );
  return rows.length === 1;
}

/**
 * A catalog name in a statement that cannot bind it as a parameter. Every name
 * passed here comes from `information_schema`, so this is defence against a
 * quoted identifier rather than against a caller.
 */
function quoteIdentifier(name: string): string {
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Error(`unexpected control-plane identifier ${name}`);
  return `"${name}"`;
}

/**
 * Whether two connection strings name one database, which a local run has the
 * control plane and a workspace sharing.
 */
function sameDatabase(one: string, other: string | undefined): boolean {
  if (other === undefined) return false;
  try {
    const [a, b] = [new URL(libpqCompatibleUrl(one)), new URL(libpqCompatibleUrl(other))];
    return a.host === b.host && a.pathname === b.pathname;
  } catch {
    return false;
  }
}

/**
 * The control-plane columns that name a tenant, read from the catalog rather
 * than listed here, because a table added later would otherwise be left behind
 * pointing at a tenant id that no longer exists.
 */
async function tenantNamingColumns(client: Pool | PoolClient): Promise<{ table: string; column: string }[]> {
  const rows = await client.query<{ table_name: string; column_name: string }>(
    `SELECT c.table_name, c.column_name
       FROM information_schema.columns c
      WHERE c.table_schema = current_schema()
        AND c.table_name <> 'tenants'
        AND (c.column_name IN ('tenant_id', 'assigned_tenant_id') OR EXISTS (
          SELECT 1 FROM information_schema.key_column_usage k
          JOIN information_schema.constraint_column_usage r
            ON r.constraint_catalog=k.constraint_catalog
           AND r.constraint_schema=k.constraint_schema AND r.constraint_name=k.constraint_name
          WHERE k.table_schema=c.table_schema AND k.table_name=c.table_name AND k.column_name=c.column_name
            AND r.table_schema=current_schema() AND r.table_name='tenants' AND r.column_name='tenant_id'
        ))
      ORDER BY c.table_name, c.column_name`
  );
  return rows.rows.map((row) => ({ table: row.table_name, column: row.column_name }));
}

/**
 * The sessions a workspace auto-provisioned on a first signed-in request opened,
 * and nothing else: every other table that names a tenant is state the
 * destination configured, so a move onto one refuses rather than deleting it.
 * These rows are parked rather than deleted or left alone, because neither is
 * safe: the transcript of a session lives in the workflow world rather than in
 * the destination's database, so leaving the row under an id the moved customer
 * is about to be would hand them that transcript, and deleting it would leave
 * the session claimed by nobody, which authorization reads as addressable by
 * anybody.
 */
const PARKED_BY_A_MOVE = new Set(["session_owners"]);

/**
 * The owner a moved-onto workspace's sessions are parked under, which keeps them
 * claimed by a workspace that no longer exists. The colon is the whole point: an
 * org reaches authorization only as a validated slug (clerk-derived, or the
 * the gateway organization header checks against `assertTenantId`'s shape), so no
 * caller can ever present this owner, and the session is left addressable by
 * nobody rather than by the wrong customer.
 */
function parkedOwner(tenantId: string): string {
  return `parked:${tenantId}`;
}

/**
 * Everything the destination's own database holds for it, by table. The move
 * keeps the source database, so the destination's is reachable through nothing
 * afterwards, and the control plane holds no customer content and so cannot see
 * any of it. Every table the database scopes to a workspace is counted, by
 * `org_id` or by `tenant_id` (usage is recorded under the latter), rather than a
 * list of the ones worth keeping, because a list is a thing to forget to add a
 * table to, and a workspace that only ever answered a signed-in request has the
 * schema and no rows in any of them. `owned` names the control plane's own
 * tables, which are counted there instead, and it applies only where the
 * destination is the database the control plane itself lives in, as it is in a
 * local run.
 */
async function customerContent(
  postgresUrl: string,
  tenantId: string,
  owned: Set<string>
): Promise<Record<string, number>> {
  const ownedHere = sameDatabase(postgresUrl, controlPlaneConnectionString()) ? owned : new Set<string>();
  const pool = new Pool({ connectionString: libpqCompatibleUrl(postgresUrl), max: 1, idleTimeoutMillis: 1_000 });
  try {
    const scoping = await workspaceScopedColumns(pool);
    for (const table of ownedHere) scoping.delete(table);
    const held: Record<string, number> = {};
    for (const [table, column] of scoping) {
      const rows = await pool.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM ${quoteIdentifier(table)} WHERE ${quoteIdentifier(column)} = $1`,
        [tenantId]
      );
      const count = Number(rows.rows[0]?.count ?? "0");
      if (count > 0) held[table] = count;
    }
    return held;
  } finally {
    await pool.end();
  }
}

/**
 * Every table in a database that scopes rows to a workspace, and the column it
 * scopes them by, read from the catalog rather than listed. `org_id` wins where
 * a table carries both, matching what the counting and the rekeying agree to
 * treat as a row's owner.
 */
async function workspaceScopedColumns(pool: Pool | PoolClient): Promise<Map<string, string>> {
  const present = await pool.query<{ table_name: string; column_name: string }>(
    `SELECT c.table_name, c.column_name
       FROM information_schema.columns c
       JOIN information_schema.tables t
         ON t.table_schema = c.table_schema AND t.table_name = c.table_name
      WHERE c.table_schema = current_schema()
        AND c.column_name IN ('org_id', 'tenant_id')
        AND t.table_type = 'BASE TABLE'
      ORDER BY c.table_name, c.column_name`
  );
  const scoping = new Map<string, string>();
  for (const { table_name: table, column_name: column } of present.rows) {
    if (column === "org_id" || !scoping.has(table)) scoping.set(table, column);
  }
  return scoping;
}

/**
 * Columns a customer export never carries. Workspace rows are the customer's
 * own data, but sealed credentials, bearer tokens, and lease values are
 * ciphertext and bearer material: the export answers "what does puffle hold
 * about us", not "hand us the keys". Storage pointers like object_key and
 * identity values like compute_key stay, since they are what make the export
 * portable. Rows come through with these columns removed rather than
 * withholding whole tables, so the export stays complete even as the schema
 * gains tables.
 */
const EXPORT_PRIVATE_COLUMN = /sealed|encrypted|secret|password|credential|private_key|api_key|access_key|encryption_key|bearer|lease|code_verifier|(^|_)token($|_)/i;

const EXPORT_TRANSCRIPT_PATH_TABLES = new Set([
  "memory_files", "memory_revisions", "memory_documents", "memory_tags", "memory_chunks"
]);
const EXPORT_TRANSCRIPT_KIND_TABLES = new Set(["memory_documents", "memory_chunks"]);
const EXPORT_CONVERSATION_TABLES = new Set([
  "console_chat_goal_evaluations", "console_chat_goal_lifecycle_events", "console_chat_goal_tool_events",
  // The per-chat log holds full turn bodies, including owner-only chats.
  "chat_logs", "chat_log_entries",
  // Pending approval cards hold a person's private message drafts for a day.
  "tool_approval_cards"
]);
const EXPORT_CONVERSATION_COLUMNS: Record<string, ReadonlySet<string>> = {
  console_chats: new Set(["title", "preview", "search_text"]),
  outbound_receipts: new Set(["body"])
};

/**
 * Control-plane tables that name a tenant but are left in place by an
 * erasure. Session ownership is anonymized separately so old workflow URLs
 * never become unclaimed and readable by a different workspace.
 */
const CONTROL_PLANE_RETAINED_TABLES = new Set([
  "retired_workspaces",
  "session_owners"
]);

const LEGACY_EXECUTOR_TABLES = new Set([
  "executor_allocations", "executor_provisioning", "executor_github_grants", "executor_alert_deliveries"
]);

const EXECUTOR_ERASURE_RETAINED_TABLES = new Set([
  "puffle_executor_admission", "puffle_executor_admission_leases"
]);

/** SDK tables have no org column: only a verified, exclusive database may own them. */
async function workspaceDataTables(
  client: Pool | PoolClient,
  postgresUrl: string,
  tenantId: string
): Promise<Map<string, string | null>> {
  const tables = new Map<string, string | null>(await workspaceScopedColumns(client));
  const sdk = await client.query<{ table_name: string }>(
    `SELECT table_name FROM information_schema.tables
      WHERE table_schema = current_schema() AND table_type = 'BASE TABLE'
        AND starts_with(table_name, 'executor_')`
  );
  const sdkTables = sdk.rows.filter(({ table_name }) => !tables.has(table_name) && !LEGACY_EXECUTOR_TABLES.has(table_name));
  if (sdkTables.length > 0) {
    if (!await workspaceDatabaseIsExclusive(postgresUrl, tenantId)) {
      throw new Error("executor_erasure_requires_exclusive_tenant_database");
    }
    for (const { table_name } of sdkTables) tables.set(table_name, null);
  }
  return tables;
}

async function workspaceDeletionOrder(client: PoolClient, tables: Map<string, string | null>): Promise<string[]> {
  const { rows } = await client.query<{ child: string; parent: string }>(
    `SELECT child.relname AS child, parent.relname AS parent FROM pg_constraint c
      JOIN pg_class child ON child.oid = c.conrelid
      JOIN pg_class parent ON parent.oid = c.confrelid
      JOIN pg_namespace n ON n.oid = child.relnamespace
      WHERE c.contype = 'f' AND n.nspname = current_schema()`
  );
  const pending = new Set(tables.keys());
  const ordered: string[] = [];
  while (pending.size > 0) {
    const ready = [...pending].filter((table) => !rows.some(({ child, parent }) =>
      parent === table && child !== parent && pending.has(child)));
    if (ready.length === 0) throw new Error("workspace_erasure_cyclic_foreign_keys");
    for (const table of ready) { ordered.push(table); pending.delete(table); }
  }
  return ordered;
}

export interface WorkspaceSnapshotTable {
  table: string;
  rows: Record<string, unknown>[];
}

/**
 * Workspace records grouped by table, without credentials or conversation
 * history. The latter also has searchable copies in the tenant database.
 * Reading the scoping from the catalog includes newly added workspace tables.
 */
const WORKSPACE_EXPORT_BATCH = 500;

/**
 * The same snapshot as `exportWorkspaceSnapshot`, yielded one bounded batch at
 * a time so a caller can stream it without holding a whole workspace in
 * memory. Batches within a table arrive back to back and in row order. Every
 * batch reads through one REPEATABLE READ transaction on one pinned
 * connection: offset paging is only stable when concurrent writes cannot
 * shift the window between batches.
 */
export async function* iterateWorkspaceSnapshot(
  postgresUrl: string,
  tenantId: string
): AsyncGenerator<WorkspaceSnapshotTable, void, void> {
  const ownedHere = sameDatabase(postgresUrl, controlPlaneConfigured() ? controlPlaneConnectionString() : undefined)
    ? new Set((await tenantNamingColumns(await controlPlaneDb())).map(({ table }) => table))
    : new Set<string>();
  const pool = new Pool({ connectionString: libpqCompatibleUrl(postgresUrl), max: 1, idleTimeoutMillis: 1_000 });
  const client = await pool.connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
    const scoping = await workspaceDataTables(client, postgresUrl, tenantId);
    scoping.delete("tenants");
    for (const table of ownedHere) scoping.delete(table);
    for (const table of EXECUTOR_ERASURE_RETAINED_TABLES) scoping.delete(table);
    for (const table of scoping.keys()) {
      if (table.startsWith("transcript_") || EXPORT_CONVERSATION_TABLES.has(table)) scoping.delete(table);
    }
    for (const [table, column] of scoping) {
      const conditions = [
        ...(column === null ? [] : [`${quoteIdentifier(column)} = $1`]),
        ...(EXPORT_TRANSCRIPT_PATH_TABLES.has(table) ? ["path !~ '(^|/)transcripts/'"] : []),
        ...(EXPORT_TRANSCRIPT_KIND_TABLES.has(table) ? ["kind <> 'transcript'"] : [])
      ];
      let offset = 0;
      for (;;) {
        const result = await client.query<Record<string, unknown>>(
          `SELECT * FROM ${quoteIdentifier(table)} ${conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : ""} ORDER BY ctid LIMIT ${WORKSPACE_EXPORT_BATCH} OFFSET $${column === null ? 1 : 2}`,
          column === null ? [offset] : [tenantId, offset]
        );
        if (result.rows.length === 0) break;
        yield {
          table,
          rows: result.rows.map((row) =>
            Object.fromEntries(Object.entries(row).filter(([name]) =>
              !EXPORT_PRIVATE_COLUMN.test(name) && !EXPORT_CONVERSATION_COLUMNS[table]?.has(name)))
          )
        };
        offset += result.rows.length;
        if (result.rows.length < WORKSPACE_EXPORT_BATCH) break;
      }
    }
    await client.query("COMMIT");
  } catch (cause) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw cause;
  } finally {
    client.release();
    await pool.end();
  }
}

export async function exportWorkspaceSnapshot(
  postgresUrl: string,
  tenantId: string
): Promise<WorkspaceSnapshotTable[]> {
  const tables = new Map<string, WorkspaceSnapshotTable>();
  for await (const batch of iterateWorkspaceSnapshot(postgresUrl, tenantId)) {
    const table = tables.get(batch.table);
    if (table === undefined) tables.set(batch.table, batch);
    else table.rows.push(...batch.rows);
  }
  return [...tables.values()];
}

/**
 * The blob-store keys a workspace's files live under, read before the rows
 * that name them are erased. Each key retains its bucket scope, including
 * upload chunks and orphan cleanup keys in chat-image. Delete the objects
 * before erasing the rows that identify them.
 */
export async function workspaceBlobKeys(
  postgresUrl: string,
  tenantId: string
): Promise<{ scope: "drive" | "chat-artifact" | "chat-image"; key: string }[]> {
  const pool = new Pool({ connectionString: libpqCompatibleUrl(postgresUrl), max: 1, idleTimeoutMillis: 1_000 });
  try {
    const keys: { scope: "drive" | "chat-artifact" | "chat-image"; key: string }[] = [];
    const present = await pool.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables
        WHERE table_schema = current_schema() AND table_name = ANY($1) AND table_type = 'BASE TABLE'`,
      [["console_drive_files", "file_upload_chunks", "file_upload_cleanup", "chat_image_blob_cleanup", "chat_artifacts", "chat_images"]]
    );
    const found = new Set(present.rows.map((row) => row.table_name));
    if (found.has("console_drive_files")) {
      const rows = await pool.query<{ blob_key: string }>(
        `SELECT blob_key FROM console_drive_files WHERE org_id = $1
         UNION SELECT previous_key FROM console_drive_files WHERE org_id = $1 AND previous_key IS NOT NULL`,
        [tenantId]);
      for (const { blob_key } of rows.rows) keys.push({ scope: "drive", key: blob_key });
    }
    for (const table of ["file_upload_chunks", "file_upload_cleanup", "chat_image_blob_cleanup"]) {
      if (!found.has(table)) continue;
      const rows = await pool.query<{ object_key: string }>(
        `SELECT DISTINCT object_key FROM ${quoteIdentifier(table)} WHERE org_id = $1`, [tenantId]);
      for (const { object_key } of rows.rows) keys.push({ scope: "chat-image", key: object_key });
    }
    if (found.has("chat_images")) {
      const rows = await pool.query<{ object_key: string }>(
        `SELECT DISTINCT object_key FROM chat_images WHERE org_id = $1`, [tenantId]);
      for (const { object_key } of rows.rows) keys.push({ scope: "chat-image", key: object_key });
    }
    if (found.has("chat_artifacts")) {
      const rows = await pool.query<{ object_key: string }>(
        `SELECT DISTINCT object_key FROM chat_artifacts WHERE org_id = $1`, [tenantId]);
      for (const { object_key } of rows.rows) keys.push({ scope: "chat-artifact", key: object_key });
    }
    return keys;
  } finally {
    await pool.end();
  }
}

export interface WorkspaceErasureReceipt {
  /** org-scoped rows removed from the tenant database, by table. */
  tenantRows: Record<string, number>;
  /** tenant-keyed rows removed from the control plane, by table. */
  controlPlaneRows: Record<string, number>;
}

/**
 * Erases one workspace's data. Two passes: every org-scoped row in the
 * tenant's own database, then every control-plane row keyed by the tenant,
 * then the `tenants` row so nothing can resolve the workspace again.
 *
 * The tenant database is not dropped here: the admin connection that may do
 * that lives in the caller, and a workspace can share a database with the
 * control plane in a local run, where a drop would take the deployment with
 * it. The caller decides whether `dropTenantDatabase` applies.
 *
 * Embedded Executor SDK rows are unscoped inside an exclusive tenant database.
 * Its admission fence survives so cached callers cannot reopen it. The caller
 * must freeze admission and drain active leases before erasing any data.
 */
export async function eraseWorkspaceData(
  tenant: Tenant,
  tenantId: string,
  options: { retainTenant?: boolean } = {}
): Promise<WorkspaceErasureReceipt> {
  const id = assertTenantId(tenantId);
  if (tenant.tenantId !== id || !await isTenantRetired(id)) throw new Error("workspace_erasure_requires_retirement");
  const legacy = await controlPlaneQuery("SELECT 1 FROM executor_allocations WHERE tenant_id=$1 AND state <> 'deleted'", [id]);
  if (legacy.length > 0) throw new Error("workspace_erasure_requires_legacy_executor_cleanup");
  const sharedDatabase = sameDatabase(tenant.postgresUrl, controlPlaneConnectionString());
  if (!sharedDatabase && !await workspaceDatabaseIsExclusive(tenant.postgresUrl, id)) {
    throw new Error("workspace_erasure_requires_exclusive_tenant_database");
  }
  const receipt: WorkspaceErasureReceipt = { tenantRows: {}, controlPlaneRows: {} };
  const tenantPool = new Pool({ connectionString: libpqCompatibleUrl(tenant.postgresUrl), max: 1, idleTimeoutMillis: 1_000 });
  const tenantClient = await tenantPool.connect();
  if (sharedDatabase) readScopeGuardedClient(tenantClient);
  try {
    await tenantClient.query("BEGIN");
    const scoping = await workspaceDataTables(tenantClient, tenant.postgresUrl, id);
    const admission = scoping.has("puffle_executor_admission");
    if (admission) {
      const gate = await tenantClient.query<{ state: string }>(
        "SELECT state FROM puffle_executor_admission WHERE org_id=$1 FOR UPDATE", [id]);
      const leases = await tenantClient.query(
        "SELECT 1 FROM puffle_executor_admission_leases WHERE org_id=$1 LIMIT 1", [id]);
      if (gate.rows[0]?.state !== "frozen" || leases.rows.length > 0) throw new Error("executor_erasure_requires_drained_fence");
    }
    for (const table of EXECUTOR_ERASURE_RETAINED_TABLES) scoping.delete(table);
    if (sharedDatabase) {
      // Shared database: the tenant-DB pass below is also the control-plane
      // pass, so the second pass is skipped entirely.
      for (const table of CONTROL_PLANE_RETAINED_TABLES) scoping.delete(table);
      scoping.delete("tenants");
      const parked = await tenantClient.query(
        "UPDATE session_owners SET tenant_id=$2, principal_id=NULL, owner_generation=owner_generation+1 WHERE tenant_id=$1", [id, parkedOwner(id)]);
      if (parked.rowCount) receipt.controlPlaneRows.session_owners = parked.rowCount;
      for (const table of await workspaceDeletionOrder(tenantClient, scoping)) {
        const column = scoping.get(table)!;
        const deleted = await tenantClient.query(
          `DELETE FROM ${quoteIdentifier(table)} WHERE ${quoteIdentifier(column)} = $1`, [id]);
        if (deleted.rowCount) {
          receipt.tenantRows[table] = (receipt.tenantRows[table] ?? 0) + deleted.rowCount;
        }
      }
      if (!options.retainTenant) {
        const removed = await tenantClient.query("DELETE FROM tenants WHERE tenant_id = $1", [id]);
        if (removed.rowCount) receipt.controlPlaneRows.tenants = removed.rowCount;
      }
      await tenantClient.query("COMMIT");
      // This shared-database client bypasses the control-plane query wrapper.
      // Retire cached tenants and owners only after erasure has committed.
      forgetActiveTenantRows(id);
      forgetSessionOwners();
      return receipt;
    }
    for (const table of await workspaceDeletionOrder(tenantClient, scoping)) {
      const column = scoping.get(table)!;
      const deleted = await tenantClient.query(
        `DELETE FROM ${quoteIdentifier(table)}${column === null ? "" : ` WHERE ${quoteIdentifier(column)} = $1`}`, column === null ? [] : [id]);
      if (deleted.rowCount) receipt.tenantRows[table] = deleted.rowCount;
    }
    await tenantClient.query("COMMIT");
  } catch (cause) {
    await tenantClient.query("ROLLBACK").catch(() => undefined);
    throw cause;
  } finally {
    tenantClient.release();
    await tenantPool.end();
  }
  const db = await controlPlaneDb();
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const columns = await tenantNamingColumns(client);
    const tables = new Map(columns.filter(({ table }) => !CONTROL_PLANE_RETAINED_TABLES.has(table)).map(({ table, column }) => [table, column]));
    const parked = await client.query(
      "UPDATE session_owners SET tenant_id=$2, principal_id=NULL, owner_generation=owner_generation+1 WHERE tenant_id=$1", [id, parkedOwner(id)]);
    if (parked.rowCount) receipt.controlPlaneRows.session_owners = parked.rowCount;
    for (const table of await workspaceDeletionOrder(client, tables)) {
      for (const { column } of columns.filter((entry) => entry.table === table)) {
        const deleted = await client.query(
          `DELETE FROM ${quoteIdentifier(table)} WHERE ${quoteIdentifier(column)} = $1`, [id]);
        if (deleted.rowCount) receipt.controlPlaneRows[table] = (receipt.controlPlaneRows[table] ?? 0) + deleted.rowCount;
      }
    }
    if (!options.retainTenant) {
      const removed = await client.query("DELETE FROM tenants WHERE tenant_id = $1", [id]);
      if (removed.rowCount) receipt.controlPlaneRows.tenants = removed.rowCount;
    }
    await client.query("COMMIT");
    forgetActiveTenantRows(id);
  } catch (cause) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw cause;
  } finally {
    client.release();
  }
  return receipt;
}

/** Retain the binding until erasure has succeeded, so failed requests can retry. */
export async function forgetErasedWorkspace(tenantId: string): Promise<void> {
  await controlPlaneQuery(
    `DELETE FROM tenants WHERE tenant_id=$1 AND EXISTS
      (SELECT 1 FROM retired_workspaces WHERE tenant_id=$1 AND detail IS NOT NULL)`,
    [assertTenantId(tenantId)]
  );
}

export async function workspaceErasureRecorded(tenantId: string): Promise<boolean> {
  const rows = await controlPlaneQuery(
    "SELECT 1 FROM retired_workspaces WHERE tenant_id=$1 AND reason='workspace_deleted' AND detail IS NOT NULL",
    [assertTenantId(tenantId)]
  );
  return rows.length === 1;
}

function connectionDatabaseName(postgresUrl: string | undefined): string | null {
  if (postgresUrl === undefined) return null;
  try {
    const url = new URL(libpqCompatibleUrl(postgresUrl));
    if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") return null;
    return decodeURI(url.pathname.slice(1)) || null;
  } catch {
    return null;
  }
}

export async function workspaceDatabaseIsExclusive(postgresUrl: string, tenantId: string): Promise<boolean> {
  // Host aliases cannot prove isolation; database names must be unique across bindings.
  if (!controlPlaneConfigured()) return false;
  const name = connectionDatabaseName(postgresUrl);
  const controlPlaneName = connectionDatabaseName(controlPlaneConnectionString());
  if (name === null || controlPlaneName === null || name === controlPlaneName) return false;
  const bindings = await controlPlaneQuery<{ tenant_id: string; postgres_url: string }>(
    "SELECT tenant_id, postgres_url FROM tenants"
  );
  const owners = [];
  for (const binding of bindings) {
    const boundName = connectionDatabaseName(binding.postgres_url);
    if (boundName === null) return false;
    if (boundName === name) owners.push(binding);
  }
  return owners.length === 1 && owners[0]?.tenant_id === assertTenantId(tenantId);
}

/**
 * What one workspace id holds in a database, by table, counting only the tables
 * that hold anything. Takes the database rather than a workspace, because a
 * cutover reads a copy that no workspace names yet, and reads the id the copy was
 * taken from rather than the id it is about to answer to.
 */
export async function databaseContent(postgresUrl: string, tenantId: string): Promise<Record<string, number>> {
  const id = assertTenantId(tenantId);
  const pool = new Pool({ connectionString: libpqCompatibleUrl(postgresUrl), max: 1, idleTimeoutMillis: 1_000 });
  try {
    const held: Record<string, number> = {};
    for (const [table, column] of await workspaceScopedColumns(pool)) {
      const rows = await pool.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM ${quoteIdentifier(table)} WHERE ${quoteIdentifier(column)} = $1`,
        [id]
      );
      const count = Number(rows.rows[0]?.count ?? "0");
      if (count > 0) held[table] = count;
    }
    return held;
  } finally {
    await pool.end();
  }
}

/**
 * Every workspace id a database holds rows for, with how many rows name it. A
 * tenant database belongs to one workspace, so a copy about to be renamed should
 * report exactly one id, and anything else is a database the cutover must not
 * rewrite unattended.
 */
export async function databaseWorkspaceIds(postgresUrl: string): Promise<Record<string, number>> {
  const pool = new Pool({ connectionString: libpqCompatibleUrl(postgresUrl), max: 1, idleTimeoutMillis: 1_000 });
  try {
    const found: Record<string, number> = {};
    for (const [table, column] of await workspaceScopedColumns(pool)) {
      const rows = await pool.query<{ id: string; count: string }>(
        `SELECT ${quoteIdentifier(column)} AS id, count(*)::text AS count
           FROM ${quoteIdentifier(table)}
          WHERE ${quoteIdentifier(column)} IS NOT NULL
          GROUP BY 1`
      );
      for (const row of rows.rows) found[row.id] = (found[row.id] ?? 0) + Number(row.count);
    }
    return found;
  } finally {
    await pool.end();
  }
}

/**
 * Every foreign key in the schema, as the table it is on and its name. Rewriting
 * the workspace id rewrites both sides of a reference (an automation run and the
 * revision it ran), and postgres checks a reference the moment a row changes, so
 * the parent's new id is a violation until the child catches up. Naming them lets
 * a rekey hold the checks until the end of its transaction, where both sides have
 * moved and the database is consistent again.
 */
async function foreignKeys(client: PoolClient): Promise<{ table: string; constraint: string }[]> {
  const rows = await client.query<{ table: string; constraint: string }>(
    `SELECT c.relname AS table, k.conname AS constraint
       FROM pg_constraint k
       JOIN pg_class c ON c.oid = k.conrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE k.contype = 'f' AND n.nspname = current_schema()`
  );
  return rows.rows;
}

/**
 * Holds every foreign key check until commit, or puts them back to immediate.
 * Putting them back has to happen after the commit, because postgres refuses to
 * alter a table that still has checks waiting to run.
 */
async function deferForeignKeys(
  client: PoolClient,
  keys: { table: string; constraint: string }[],
  deferred: boolean
): Promise<void> {
  for (const { table, constraint } of keys) {
    await client.query(
      `ALTER TABLE ${quoteIdentifier(table)} ALTER CONSTRAINT ${quoteIdentifier(constraint)} ${
        deferred ? "DEFERRABLE INITIALLY DEFERRED" : "NOT DEFERRABLE"
      }`
    );
  }
}

/**
 * Renames the workspace that a database's own rows name, in one transaction, and
 * reports the rows rewritten by `table.column`. This is the half of a cutover the
 * control plane cannot do: a tenant database keys its chats, its memory and its
 * config by the workspace id, so a copy taken from a database named after a clerk
 * organization still answers to that id, and the console asking under the clerk
 * user's id would find an empty workspace in a full database.
 *
 * It runs against a copy, never against a database a workspace is still reading:
 * the caller creates the copy, rekeys it, and only then points the control plane
 * at it, so a failure here leaves the original untouched and still serving.
 */
export async function rekeyDatabaseWorkspace(
  postgresUrl: string,
  fromTenantId: string,
  toTenantId: string
): Promise<Record<string, number>> {
  const from = assertTenantId(fromTenantId);
  const to = assertTenantId(toTenantId);
  if (from === to) throw new Error("a database's rows cannot be rekeyed to the id they already have");
  const pool = new Pool({ connectionString: libpqCompatibleUrl(postgresUrl), max: 1, idleTimeoutMillis: 1_000 });
  try {
    const scoping = await workspaceScopedColumns(pool);
    const client = await pool.connect();
    try {
      await beginTransaction(client, DEFAULT_TRANSACTION_SETTINGS);
      const keys = await foreignKeys(client);
      await deferForeignKeys(client, keys, true);
      const rekeyed: Record<string, number> = {};
      for (const [table, column] of scoping) {
        const held = await client.query<{ count: string }>(
          `SELECT count(*)::text AS count FROM ${quoteIdentifier(table)} WHERE ${quoteIdentifier(column)} = $1`,
          [to]
        );
        if (Number(held.rows[0]?.count ?? "0") > 0) {
          throw new Error(`${table} already holds rows for ${to}, so this is a merge rather than a rename`);
        }
        const updated = await client.query(
          `UPDATE ${quoteIdentifier(table)} SET ${quoteIdentifier(column)} = $2 WHERE ${quoteIdentifier(column)} = $1`,
          [from, to]
        );
        if (updated.rowCount) rekeyed[`${table}.${column}`] = updated.rowCount;
      }
      await client.query("COMMIT");
      await deferForeignKeys(client, keys, false);
      return rekeyed;
    } catch (cause) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw cause;
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
  }
}

/**
 * Merges the rows one workspace id names into another, inside a copy, and reports
 * what moved and what was already held under the new id by `table.column`.
 *
 * A plain rename refuses a database that holds both ids, and it is right to: two
 * ids in a tenant database is normally two customers. There is one case where it
 * is one customer, which is this migration's own doing. A workspace whose id
 * derivation changed kept reading the database named after its old id, so its
 * console wrote new chats and new memory into that same database under the new id
 * while the old rows sat beside them. Both sets are the same person's, and they
 * have to end up under the id the console now asks for.
 *
 * Where a row under the old id has the same key as one already under the new id,
 * the row already under the new id stays, because that is the one the console has
 * been reading and writing since the derivation changed, and the old row is
 * dropped. It is not lost: the caller dumps the database before any of this, and
 * runs this against a copy, so the original keeps serving until the copy has been
 * counted.
 */
export async function mergeDatabaseWorkspace(
  postgresUrl: string,
  fromTenantId: string,
  toTenantId: string
): Promise<{ moved: Record<string, number>; superseded: Record<string, number> }> {
  const from = assertTenantId(fromTenantId);
  const to = assertTenantId(toTenantId);
  if (from === to) throw new Error("a database's rows cannot be merged into the id they already have");
  const pool = new Pool({ connectionString: libpqCompatibleUrl(postgresUrl), max: 1, idleTimeoutMillis: 1_000 });
  try {
    const scoping = await workspaceScopedColumns(pool);
    const client = await pool.connect();
    try {
      await beginTransaction(client, DEFAULT_TRANSACTION_SETTINGS);
      const keys = await foreignKeys(client);
      await deferForeignKeys(client, keys, true);
      const moved: Record<string, number> = {};
      const superseded: Record<string, number> = {};
      for (const [table, column] of scoping) {
        // Row at a time, because which rows collide depends on every unique
        // constraint the table has, and postgres is the only thing that knows all
        // of them. The volume is one person's chats and memory documents.
        const rows = await client.query<{ ctid: string }>(
          `SELECT ctid::text AS ctid FROM ${quoteIdentifier(table)} WHERE ${quoteIdentifier(column)} = $1`,
          [from]
        );
        for (const { ctid } of rows.rows) {
          await client.query("SAVEPOINT one_row");
          try {
            await client.query(
              `UPDATE ${quoteIdentifier(table)} SET ${quoteIdentifier(column)} = $2 WHERE ctid = $1::tid`,
              [ctid, to]
            );
            await client.query("RELEASE SAVEPOINT one_row");
            moved[`${table}.${column}`] = (moved[`${table}.${column}`] ?? 0) + 1;
          } catch (cause) {
            if (!(cause instanceof Error) || !("code" in cause) || cause.code !== "23505") throw cause;
            await client.query("ROLLBACK TO SAVEPOINT one_row");
            await client.query(`DELETE FROM ${quoteIdentifier(table)} WHERE ctid = $1::tid`, [ctid]);
            await client.query("RELEASE SAVEPOINT one_row");
            superseded[`${table}.${column}`] = (superseded[`${table}.${column}`] ?? 0) + 1;
          }
        }
      }
      await client.query("COMMIT");
      await deferForeignKeys(client, keys, false);
      return { moved, superseded };
    } catch (cause) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw cause;
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
  }
}

/**
 * The columns a table holds that a copy may write: everything except a column
 * postgres computes for itself. A generated column cannot be written at all, and
 * a column defaulting to a sequence is left to the destination's own sequence,
 * because a source row's number means nothing in a database that has been
 * handing out its own and would collide with them. Nothing in the schema
 * references those numbers, so re-numbering a copied row breaks no reference.
 */
async function copyableColumns(db: Pool | PoolClient, table: string): Promise<{ name: string; type: string }[]> {
  const rows = await db.query<{ column_name: string; column_type: string }>(
    `SELECT a.attname AS column_name, format_type(a.atttypid, a.atttypmod) AS column_type
       FROM pg_attribute a
       JOIN pg_class c ON c.oid = a.attrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
      WHERE n.nspname = current_schema()
        AND c.relname = $1
        AND a.attnum > 0
        AND NOT a.attisdropped
        AND a.attgenerated = ''
        AND a.attidentity = ''
        AND COALESCE(pg_get_expr(d.adbin, d.adrelid), '') NOT LIKE 'nextval(%'
      ORDER BY a.attnum`,
    [table]
  );
  return rows.rows.map((row) => ({ name: row.column_name, type: row.column_type }));
}

/**
 * Copies every row one workspace id names from one database into another, under
 * the same id, and reports what was copied by `table.column`.
 *
 * The cutover moves a workspace by copying its whole database, which only works
 * where the destination is a database of its own. Two workspaces that are the
 * same person, one private and one their organization's, each have a database
 * that is already being served, so the private one's rows have to land beside
 * the organization's rather than on top of them. They arrive still keyed by the
 * private id, which is an id no request resolves in this database, so the
 * organization reads exactly what it read before until `mergeDatabaseWorkspace`
 * renames them.
 *
 * It runs in one transaction with the foreign key checks held to the end, so a
 * child row copied before its parent is not a violation, and a failure anywhere
 * leaves the destination as it was. The source is only read.
 */
export async function copyWorkspaceRows(
  fromPostgresUrl: string,
  toPostgresUrl: string,
  tenantId: string
): Promise<Record<string, number>> {
  const id = assertTenantId(tenantId);
  if (sameDatabase(fromPostgresUrl, toPostgresUrl)) {
    throw new Error("a workspace's rows cannot be copied into the database they already live in");
  }
  const source = new Pool({ connectionString: libpqCompatibleUrl(fromPostgresUrl), max: 1, idleTimeoutMillis: 1_000 });
  const destination = new Pool({
    connectionString: libpqCompatibleUrl(toPostgresUrl),
    max: 1,
    idleTimeoutMillis: 1_000
  });
  try {
    const scoping = await workspaceScopedColumns(source);
    const destinationScoping = await workspaceScopedColumns(destination);
    const client = await destination.connect();
    try {
      await beginTransaction(client, OPERATOR_TRANSACTION_SETTINGS);
      const keys = await foreignKeys(client);
      await deferForeignKeys(client, keys, true);
      const copied: Record<string, number> = {};
      for (const [table, column] of scoping) {
        const destinationColumn = destinationScoping.get(table);
        if (destinationColumn === undefined) {
          throw new Error(`the destination database has no ${table}, so the copy is refused rather than partial`);
        }
        if (destinationColumn !== column) {
          throw new Error(`${table} scopes rows by ${column} in the source and ${destinationColumn} in the destination`);
        }
        const standing = await client.query<{ count: string }>(
          `SELECT count(*)::text AS count FROM ${quoteIdentifier(table)} WHERE ${quoteIdentifier(column)} = $1`,
          [id]
        );
        if (Number(standing.rows[0]?.count ?? "0") > 0) {
          throw new Error(`the destination database already holds ${table} rows for ${id}, so the copy has already run`);
        }
        const columns = await copyableColumns(source, table);
        const writable = new Map((await copyableColumns(client, table)).map((held) => [held.name, held.type]));
        const missing = columns.filter((held) => !writable.has(held.name));
        if (missing.length > 0) {
          throw new Error(
            `${table} holds ${missing.map((held) => held.name).join(", ")} in the source and not in the destination, so the copy is refused`
          );
        }
        const different = columns.filter((held) => writable.get(held.name) !== held.type);
        if (different.length > 0) {
          const first = different[0] as { name: string; type: string };
          throw new Error(
            `${table}.${first.name} is ${first.type} in the source and ${writable.get(first.name)} in the destination, so the copy is refused`
          );
        }
        // Read and written as text, and cast back by the destination, because a
        // value carried through javascript is a value reshaped by it: a json array
        // arrives as a javascript array and would be written as a postgres array,
        // which is a different type and a failed copy. Text is what the type's own
        // input function reads, so every column round-trips as postgres wrote it.
        const rows = await source.query<Record<string, string | null>>(
          `SELECT ${columns.map((held) => `${quoteIdentifier(held.name)}::text AS ${quoteIdentifier(held.name)}`).join(", ")}
             FROM ${quoteIdentifier(table)} WHERE ${quoteIdentifier(column)} = $1`,
          [id]
        );
        if (rows.rows.length === 0) continue;
        const values = columns.map((held, index) => `CAST($${index + 1} AS ${held.type})`).join(", ");
        const insert = `INSERT INTO ${quoteIdentifier(table)} (${columns.map((held) => quoteIdentifier(held.name)).join(", ")}) VALUES (${values})`;
        for (const row of rows.rows) {
          await client.query(
            insert,
            columns.map((held) => row[held.name] ?? null)
          );
        }
        copied[`${table}.${column}`] = rows.rows.length;
      }
      await client.query("COMMIT");
      await deferForeignKeys(client, keys, false);
      return copied;
    } catch (cause) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw cause;
    } finally {
      client.release();
    }
  } finally {
    await Promise.all([source.end(), destination.end()]);
  }
}

/** A key two workspaces both hold rows under, and whether merging them can lose a reference. */
export interface WorkspaceKeyCollision {
  table: string;
  /** The columns beside the workspace id that make the key, empty where the workspace itself is the key. */
  key: string[];
  /** How many of the moving workspace's rows the destination already holds under that key. */
  rows: number;
  /** A collision the merge can drop, because nothing points at the row it drops. */
  safe: boolean;
  reason?: string;
}

/**
 * Reports every key the two workspaces both hold rows under, because a merge
 * keeps the row already there and drops the arriving one.
 *
 * Dropping is usually right: two workspaces each keep one `MEMORY.md`, one
 * billing row, one browser profile per person, and the organization's is the one
 * it has been writing. It is wrong where something points at the dropped row by
 * a key the collision did not decide: an automation is keyed by its name, its
 * revisions point at the automation's id, and dropping the automation while
 * keeping the revisions leaves a revision of nothing. Those are reported as
 * unsafe, so a merge refuses instead of writing a database that no longer hangs
 * together.
 *
 * A key postgres numbers for itself is not a collision: the copy leaves those
 * columns to the destination's own sequence, so an arriving row is renumbered
 * rather than landing on a number already used.
 */
export async function workspaceKeyCollisions(
  fromPostgresUrl: string,
  toPostgresUrl: string,
  fromTenantId: string,
  toTenantId: string
): Promise<WorkspaceKeyCollision[]> {
  const from = assertTenantId(fromTenantId);
  const to = assertTenantId(toTenantId);
  const source = new Pool({ connectionString: libpqCompatibleUrl(fromPostgresUrl), max: 1, idleTimeoutMillis: 1_000 });
  const destination = new Pool({ connectionString: libpqCompatibleUrl(toPostgresUrl), max: 1, idleTimeoutMillis: 1_000 });
  try {
    const scoping = await workspaceScopedColumns(destination);
    const referenced = await referencedColumns(destination);
    const collisions: WorkspaceKeyCollision[] = [];
    for (const [table, column] of scoping) {
      const copyable = new Set((await copyableColumns(destination, table)).map((held) => held.name));
      for (const constraint of await uniqueKeys(destination, table)) {
        const key = constraint.filter((name) => name !== column);
        // A column the copy does not write is a column the destination numbers,
        // so an arriving row cannot land on a number the destination already used.
        if (key.some((name) => !copyable.has(name))) continue;
        const rows = await collidingRows(source, destination, table, column, key, from, to);
        if (rows === 0) continue;
        const held = referenced.get(table) ?? [];
        const decided = new Set([column, ...key]);
        const orphaning = held.filter((columns) => columns.some((name) => !decided.has(name)));
        const first = orphaning[0];
        collisions.push({
          table,
          key,
          rows,
          safe: first === undefined,
          ...(first === undefined
            ? {}
            : { reason: `rows point at ${table} by ${first.join(", ")}, which the key does not decide` })
        });
      }
    }
    return collisions;
  } finally {
    await Promise.all([source.end(), destination.end()]);
  }
}

/** How many of one workspace's rows the other already holds under the same key. */
async function collidingRows(
  source: Pool,
  destination: Pool,
  table: string,
  column: string,
  key: string[],
  from: string,
  to: string
): Promise<number> {
  if (key.length === 0) {
    const mine = await source.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM ${quoteIdentifier(table)} WHERE ${quoteIdentifier(column)} = $1`,
      [from]
    );
    const theirs = await destination.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM ${quoteIdentifier(table)} WHERE ${quoteIdentifier(column)} = $1`,
      [to]
    );
    return Number(mine.rows[0]?.count ?? "0") > 0 && Number(theirs.rows[0]?.count ?? "0") > 0 ? 1 : 0;
  }
  const mine = await source.query<Record<string, unknown>>(
    `SELECT ${key.map((name) => `${quoteIdentifier(name)}::text AS ${quoteIdentifier(name)}`).join(", ")}
       FROM ${quoteIdentifier(table)} WHERE ${quoteIdentifier(column)} = $1`,
    [from]
  );
  if (mine.rows.length === 0) return 0;
  const where = key.map((name, index) => `${quoteIdentifier(name)}::text = $${index + 2}`).join(" AND ");
  let collided = 0;
  for (const row of mine.rows) {
    const hit = await destination.query(
      `SELECT 1 FROM ${quoteIdentifier(table)} WHERE ${quoteIdentifier(column)} = $1 AND ${where} LIMIT 1`,
      [to, ...key.map((name) => row[name] ?? null)]
    );
    if (hit.rows.length > 0) collided += 1;
  }
  return collided;
}

/** Every primary or unique key of a table, as its columns. */
async function uniqueKeys(db: Pool | PoolClient, table: string): Promise<string[][]> {
  const rows = await db.query<{ columns: string[] }>(
    `SELECT (SELECT array_agg(a.attname::text ORDER BY k.ord)
               FROM unnest(con.conkey) WITH ORDINALITY k(attnum, ord)
               JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.attnum) AS columns
       FROM pg_constraint con
       JOIN pg_class cl ON cl.oid = con.conrelid
       JOIN pg_namespace n ON n.oid = cl.relnamespace
      WHERE n.nspname = current_schema() AND cl.relname = $1 AND con.contype IN ('p', 'u')`,
    [table]
  );
  return rows.rows.map((row) => row.columns);
}

/** For each table, the column sets other tables point at it by. */
async function referencedColumns(db: Pool): Promise<Map<string, string[][]>> {
  const rows = await db.query<{ parent: string; columns: string[] }>(
    `SELECT fl.relname AS parent,
            (SELECT array_agg(a.attname::text ORDER BY k.ord)
               FROM unnest(con.confkey) WITH ORDINALITY k(attnum, ord)
               JOIN pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = k.attnum) AS columns
       FROM pg_constraint con
       JOIN pg_class fl ON fl.oid = con.confrelid
       JOIN pg_namespace n ON n.oid = fl.relnamespace
      WHERE con.contype = 'f' AND n.nspname = current_schema()`
  );
  const held = new Map<string, string[][]>();
  for (const row of rows.rows) held.set(row.parent, [...(held.get(row.parent) ?? []), row.columns]);
  return held;
}

/**
 * Moves the memory documents of one workspace id in a database out of the way of
 * another's, under a prefix, and reports what moved by `table.column`.
 *
 * A memory document is keyed by its path, and every workspace keeps documents at
 * the same handful of paths: `org/index.md` and the notes it links. Merging one person's private workspace into their organization's
 * would put two real documents at one path, and the merge keeps the one already
 * there, so the private `MEMORY.md` would be dropped rather than kept. Moving
 * the incoming copy to `<prefix>MEMORY.md` keeps both: the organization goes on
 * reading the document it has been writing, and everything the private
 * workspace knew is still a document, still indexed, still searchable.
 *
 * Only a path both workspaces use is moved, so a transcript or a note the
 * organization does not have keeps the path it was written at. Every column that
 * names a path moves with it, because the index, the tags and the links are
 * keyed by path as well and a half-moved document is a document that reads as
 * missing.
 */
export async function relocateWorkspacePaths(
  postgresUrl: string,
  fromTenantId: string,
  toTenantId: string,
  prefix: string
): Promise<Record<string, number>> {
  const from = assertTenantId(fromTenantId);
  const to = assertTenantId(toTenantId);
  if (from === to) throw new Error("a workspace's documents cannot be moved out of their own way");
  if (prefix.length === 0) throw new Error("relocating a document needs a prefix to move it under");
  const pool = new Pool({ connectionString: libpqCompatibleUrl(postgresUrl), max: 1, idleTimeoutMillis: 1_000 });
  try {
    const scoping = await workspaceScopedColumns(pool);
    const clashing = await pool.query<{ path: string }>(
      `SELECT mine.path
         FROM memory_files AS mine
         JOIN memory_files AS theirs ON theirs.path = mine.path AND theirs.org_id = $2
        WHERE mine.org_id = $1`,
      [from, to]
    );
    const paths = clashing.rows.map((row) => row.path);
    if (paths.length === 0) return {};
    const taken = await pool.query<{ path: string }>(
      `SELECT path FROM memory_files WHERE org_id = $2 AND path = ANY($1::text[])`,
      [paths.map((path) => `${prefix}${path}`), to]
    );
    const occupied = taken.rows[0];
    if (occupied !== undefined) {
      throw new Error(`${to} already holds ${occupied.path}, so ${prefix} is not a free place to move a document to`);
    }
    const client = await pool.connect();
    try {
      await beginTransaction(client, DEFAULT_TRANSACTION_SETTINGS);
      const keys = await foreignKeys(client);
      await deferForeignKeys(client, keys, true);
      const moved: Record<string, number> = {};
      for (const [table, column] of scoping) {
        for (const pathColumn of await pathColumns(client, table)) {
          const updated = await client.query(
            `UPDATE ${quoteIdentifier(table)}
                SET ${quoteIdentifier(pathColumn)} = $3 || ${quoteIdentifier(pathColumn)}
              WHERE ${quoteIdentifier(column)} = $1 AND ${quoteIdentifier(pathColumn)} = ANY($2::text[])`,
            [from, paths, prefix]
          );
          if (updated.rowCount) moved[`${table}.${pathColumn}`] = updated.rowCount;
        }
      }
      await client.query("COMMIT");
      await deferForeignKeys(client, keys, false);
      return moved;
    } catch (cause) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw cause;
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
  }
}

/** Every column of a table that holds a memory document's path. */
async function pathColumns(db: Pool | PoolClient, table: string): Promise<string[]> {
  const rows = await db.query<{ column_name: string }>(
    `SELECT column_name
       FROM information_schema.columns
      WHERE table_schema = current_schema()
        AND table_name = $1
        AND column_name IN ('path', 'from_path', 'to_path', 'transcript_path')
      ORDER BY column_name`,
    [table]
  );
  return rows.rows.map((row) => row.column_name);
}

/**
 * Names the member who started a workspace's unattributed chats, and reports how
 * many were named. A private workspace held one person, so its chats were
 * recorded without saying whose they were: the workspace itself was the answer.
 * In an organization it is not, and the console lists a member their own chats,
 * so a chat arriving from a private workspace has to carry the clerk user it
 * belonged to or it is nobody's.
 */
export async function attributeWorkspaceChats(
  postgresUrl: string,
  tenantId: string,
  principalId: string
): Promise<number> {
  const id = assertTenantId(tenantId);
  if (principalId.length === 0) throw new Error("a chat cannot be attributed to an empty principal");
  const pool = new Pool({ connectionString: libpqCompatibleUrl(postgresUrl), max: 1, idleTimeoutMillis: 1_000 });
  try {
    const updated = await pool.query(
      `UPDATE console_chats SET principal_id = $2 WHERE org_id = $1 AND principal_id IS NULL`,
      [id, principalId]
    );
    return updated.rowCount ?? 0;
  } finally {
    await pool.end();
  }
}

/**
 * Moves the sessions one workspace owns to another, naming the member they
 * belonged to where nothing named one, and reports how many moved. A session id
 * carries no workspace, so this record is what lets a request about a chat be
 * answered at all: a chat copied into an organization whose session still says
 * it belongs to the private workspace would be refused by the ownership check
 * even though the row is right there.
 */
export async function moveSessionOwners(
  fromTenantId: string,
  toTenantId: string,
  principalId: string
): Promise<number> {
  const from = assertTenantId(fromTenantId);
  const to = assertTenantId(toTenantId);
  if (from === to) throw new Error("a workspace's sessions cannot be moved to the workspace they already belong to");
  if (principalId.length === 0) throw new Error("a session cannot be attributed to an empty principal");
  const moved = await controlPlaneQuery(
    `UPDATE session_owners
        SET tenant_id = $2, principal_id = COALESCE(principal_id, $3)
      WHERE tenant_id = $1
      RETURNING session_id`,
    [from, to, principalId]
  );
  return moved.length;
}

/**
 * Points a workspace at another database, and reports the one it was reading. The
 * last step of a cutover, run once the copy has been taken, rekeyed and counted:
 * every request resolves the database through this row, so this is the moment the
 * workspace starts reading the copy, and the moment the original stops being
 * read.
 */
export async function repointWorkspaceDatabase(tenantId: string, postgresUrl: string): Promise<string> {
  const id = assertTenantId(tenantId);
  if (postgresUrl.length === 0) throw new Error("a workspace cannot be pointed at an empty connection string");
  const db = await controlPlaneDb();
  const client = await db.connect();
  try {
    await beginTransaction(client, DEFAULT_TRANSACTION_SETTINGS);
    const rows = await client.query<TenantRow>(
      "SELECT tenant_id, postgres_url, status FROM tenants WHERE tenant_id = $1 FOR UPDATE",
      [id]
    );
    const tenant = rows.rows[0];
    if (!tenant) throw new Error(`${id} is not a workspace in the control plane`);
    if (tenant.postgres_url === postgresUrl) {
      throw new Error(`${id} already reads that database, so there is nothing to repoint`);
    }
    await client.query("UPDATE tenants SET postgres_url = $2 WHERE tenant_id = $1", [id, postgresUrl]);
    await client.query("COMMIT");
    return tenant.postgres_url;
  } catch (cause) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw cause;
  } finally {
    client.release();
    forgetActiveTenantRows(id);
  }
}

/**
 * What a workspace holds in its own database, for an operator deciding whether a
 * move onto it is a rename or a merge. Empty for a workspace the control plane
 * does not know.
 */
export async function workspaceOwnContent(tenantId: string): Promise<Record<string, number>> {
  const id = assertTenantId(tenantId);
  const tenant = await findTenant(id);
  if (tenant === null) return {};
  const db = await controlPlaneDb();
  const owned = new Set((await tenantNamingColumns(db)).map(({ table }) => table));
  return customerContent(tenant.postgresUrl, id, owned);
}

export interface WorkspaceMove {
  /** Rows repointed at the new id, by `table.column`, and only where there were any. */
  movedRows: Record<string, number>;
  /** Rows of the destination's own parked out of every caller's reach, by `table.column`. */
  parkedRows: Record<string, number>;
  /** The database the moved workspace keeps reading, unchanged by the move. */
  postgresUrl: string;
}

/**
 * Renames a workspace, keeping its database, its channel bindings and its
 * sessions. This exists because the id a workspace is named by changed: it used
 * to be derived from a clerk organization and is now derived from a clerk user,
 * so the console started opening an empty new database for someone whose chats
 * and memory were sitting in the old one.
 *
 * The physical database is not touched and not renamed. Only the name the
 * control plane files it under changes, so a moved workspace is the same
 * customer under the id their console now asks for.
 *
 * An id the destination already holds is a workspace that was auto-provisioned
 * on their first signed-in request, so it holds nothing but the sessions it
 * opened, and those are parked under an owner no caller can present and
 * reported. Its own database is read before that is believed, because chats and
 * memory live there rather than in the control plane, and the move would leave
 * that database reachable through nothing. Anything the destination configured
 * for itself refuses instead: a channel binding, an email inbox, an integration credential, a model connection, an automation
 * route. Merging two workspaces that both hold state is not a rename, and
 * discarding that state silently would lose it along with the access to the
 * database it names.
 *
 * The destination's database is read again as the last thing before the commit,
 * because it is a different database and so cannot be held still by this
 * transaction: a request that resolved the destination before the move started
 * can write to it while the move runs, and that write must roll the move back
 * rather than be stranded. A caller already holding a pooled connection cannot
 * be locked out by the control plane at all, so an operator moving onto a
 * workspace that has been serving should suspend it first
 * (`setTenantStatus(to, "suspended")`), which is what stops the next request
 * from resolving it.
 */
export async function moveWorkspace(fromTenantId: string, toTenantId: string): Promise<WorkspaceMove> {
  const from = assertTenantId(fromTenantId);
  const to = assertTenantId(toTenantId);
  if (from === to) throw new Error("a workspace cannot be moved to its own id");
  const db = await controlPlaneDb();
  const client = await db.connect();
  try {
    await beginTransaction(client, OPERATOR_TRANSACTION_SETTINGS);
    for (const id of [from, to].sort()) {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`executor:${id}`]);
    }
    const source = await client.query<TenantRow>(
      "SELECT tenant_id, postgres_url, status FROM tenants WHERE tenant_id = $1 FOR UPDATE",
      [from]
    );
    const moving = source.rows[0];
    if (!moving) throw new Error(`${from} is not a workspace in the control plane`);
    const columns = await tenantNamingColumns(client);
    const owned = new Set(columns.map(({ table }) => table));

    const parkedRows: Record<string, number> = {};
    const destination = await client.query<TenantRow>(
      "SELECT tenant_id, postgres_url, status FROM tenants WHERE tenant_id = $1 FOR UPDATE",
      [to]
    );
    const receiving = destination.rows[0];
    if (receiving) {
      // A referral link nobody used is not customer state; it goes with the
      // destination's id. A link that referred someone still blocks the move.
      await client.query(
        `DELETE FROM referral_codes c WHERE c.org_id = $1
            AND NOT EXISTS (SELECT 1 FROM workspace_referrals r WHERE r.referrer_org_id = c.org_id)`,
        [to]
      );
      for (const { table, column } of columns) {
        const held = await client.query<{ count: string }>(
          `SELECT count(*)::text AS count FROM ${quoteIdentifier(table)} WHERE ${quoteIdentifier(column)} = $1`,
          [to]
        );
        const count = Number(held.rows[0]?.count ?? "0");
        if (count === 0) continue;
        if (!PARKED_BY_A_MOVE.has(table)) {
          throw new Error(
            `${to} already holds ${count} ${table} row(s) of its own, so it is not an empty workspace to move onto`
          );
        }
        const parked = table === "session_owners"
          ? await client.query(
              `UPDATE ${quoteIdentifier(table)}
                  SET ${quoteIdentifier(column)} = $2,
                      owner_generation = owner_generation + 1
                WHERE ${quoteIdentifier(column)} = $1`,
              [to, parkedOwner(to)]
            )
          : await client.query(
              `UPDATE ${quoteIdentifier(table)} SET ${quoteIdentifier(column)} = $2 WHERE ${quoteIdentifier(column)} = $1`,
              [to, parkedOwner(to)]
            );
        parkedRows[`${table}.${column}`] = parked.rowCount ?? count;
      }
      // The control plane holds no customer content, so an empty set of rows here
      // says nothing about the chats and memory in the destination's own
      // database, which this move leaves referenced by nothing.
      if (receiving.postgres_url !== moving.postgres_url) {
        const holding = Object.entries(await customerContent(receiving.postgres_url, to, owned))
          .map(([table, count]) => `${count} ${table} row(s)`)
          .join(", ");
        if (holding.length > 0) {
          throw new Error(
            `${to} has its own database holding ${holding}, which this move would leave reachable through nothing`
          );
        }
      }
      // Only the row naming a database goes, so the source's can take its place.
      await client.query("DELETE FROM tenants WHERE tenant_id = $1", [to]);
    }

    await client.query(
      `INSERT INTO tenants (tenant_id, postgres_url, status, created_at)
       SELECT $2, postgres_url, status, created_at FROM tenants WHERE tenant_id = $1`,
      [from, to]
    );
    const movedRows: Record<string, number> = {};
    for (const { table, column } of columns) {
      const updated = table === "session_owners"
        ? await client.query(
            `UPDATE ${quoteIdentifier(table)}
                SET ${quoteIdentifier(column)} = $2,
                    owner_generation = owner_generation + 1
              WHERE ${quoteIdentifier(column)} = $1`,
            [from, to]
          )
        : await client.query(
            `UPDATE ${quoteIdentifier(table)} SET ${quoteIdentifier(column)} = $2 WHERE ${quoteIdentifier(column)} = $1`,
            [from, to]
          );
      if (updated.rowCount) movedRows[`${table}.${column}`] = updated.rowCount;
    }
    await client.query("DELETE FROM tenants WHERE tenant_id = $1", [from]);
    // Last look at the database this move is about to leave reachable through
    // nothing, so a turn that wrote to it while the move ran takes the move down
    // with it instead of losing the work.
    if (receiving && receiving.postgres_url !== moving.postgres_url) {
      const wrote = Object.entries(await customerContent(receiving.postgres_url, to, owned))
        .map(([table, count]) => `${count} ${table} row(s)`)
        .join(", ");
      if (wrote.length > 0) {
        throw new Error(`${to} wrote ${wrote} to its own database while this move ran, so the move is refused`);
      }
    }
    await client.query("COMMIT");
    return { movedRows, parkedRows, postgresUrl: moving.postgres_url };
  } catch (cause) {
    await client.query("ROLLBACK");
    throw cause;
  } finally {
    client.release();
    forgetActiveTenantRows(from, to);
  }
}

/**
 * Suspends or restores a tenant. Every request path resolves through
 * `getTenant` or `tenantForBinding`, both of which require `active`, so this is
 * the one switch that stops serving a customer without deleting anything.
 * Activating a tenant also clears any retirement record.
 */
export async function setTenantStatus(
  tenantId: string,
  status: "active" | "suspended",
  audit: { actor?: string; reason?: string } = {}
): Promise<void> {
  const id = assertTenantId(tenantId);
  const db = await controlPlaneDb();
  const client = await db.connect();
  try {
    await beginTransaction(client, DEFAULT_TRANSACTION_SETTINGS);
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`executor:${id}`]);
    const tenantRows = await client.query<TenantRow>(
      "SELECT tenant_id, postgres_url, status FROM tenants WHERE tenant_id = $1 FOR UPDATE",
      [id]
    );
    const tenant = tenantRows.rows[0];
    if (!tenant) {
      await client.query("COMMIT");
      return;
    }
    if (status === "active") {
      await client.query("DELETE FROM retired_workspaces WHERE tenant_id = $1", [id]);
      // A restored workspace needs the embedded Executor, the only backend.
      // Seed a key only when it has none: an existing key keeps every sealed
      // credential readable, and an operator's disable stands.
      await client.query(
        `INSERT INTO tenant_executor_v2 (tenant_id, sealed_credential_key, enabled)
         VALUES ($1, $2, true) ON CONFLICT (tenant_id) DO NOTHING`,
        [id, seal(randomBytes(32).toString("hex"))]
      );
    }
    await client.query(
      `UPDATE tenants
          SET status = $2
        WHERE tenant_id = $1`,
      [id, status]
    );
    await client.query("COMMIT");
  } catch (cause) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw cause;
  } finally {
    client.release();
    forgetActiveTenantRows(id);
  }
}

export async function bindChannel(
  channel: ChannelName,
  externalId: string,
  tenantId: string
): Promise<void> {
  const name = assertChannelName(channel);
  const address = externalId.trim().toLowerCase();
  const tenant = assertTenantId(tenantId);
  const db = await controlPlaneDb();
  const client = await db.connect();
  try {
    await beginTransaction(client, DEFAULT_TRANSACTION_SETTINGS);
    await client.query(
      `INSERT INTO channel_bindings (channel, external_id, tenant_id) VALUES ($1, $2, $3)
       ON CONFLICT (channel, external_id) DO UPDATE SET tenant_id = EXCLUDED.tenant_id`,
      [name, address, tenant]
    );
    // A rebinding must never hand the new tenant the old tenant's credential.
    // The new owner has to install a fresh token explicitly.
    await client.query("DELETE FROM channel_credentials WHERE channel = $1 AND external_id = $2", [name, address]);
    await client.query("COMMIT");
  } catch (cause) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw cause;
  } finally {
    client.release();
  }
}

/**
 * Binds an address only if nobody else holds it, and answers who holds it now.
 * `bindChannel` is the operator's move and overwrites; a self-serve install has
 * to be first-claim-wins or one org could attach a workspace another org is
 * already answering in.
 */
export async function claimChannel(
  channel: ChannelName,
  externalId: string,
  tenantId: string
): Promise<{ claimed: boolean; heldBy: string }> {
  const rows = await controlPlaneQuery<{ tenant_id: string }>(
    `INSERT INTO channel_bindings (channel, external_id, tenant_id) VALUES ($1, $2, $3)
     ON CONFLICT (channel, external_id) DO UPDATE
       SET tenant_id = channel_bindings.tenant_id
     RETURNING tenant_id`,
    [assertChannelName(channel), externalId.trim().toLowerCase(), assertTenantId(tenantId)]
  );
  const heldBy = rows[0]?.tenant_id ?? tenantId;
  return { claimed: heldBy === tenantId, heldBy };
}

/**
 * A whole install: the address becomes the tenant's and the token to answer at
 * it is stored, or neither happens. Doing it in two calls leaves a window in
 * which the address is claimed with no token behind it, and puffle then owns a
 * workspace it cannot speak in, so the two writes share one transaction and
 * the claim is rolled back if the token cannot be kept.
 */
export async function installChannel(
  channel: ChannelName,
  externalId: string,
  tenantId: string,
  secret: string,
  displayName?: string
): Promise<{ claimed: boolean; heldBy: string }> {
  const name = assertChannelName(channel);
  const address = externalId.trim().toLowerCase();
  const tenant = assertTenantId(tenantId);
  const db = await controlPlaneDb();
  const client = await db.connect();
  try {
    await beginTransaction(client, DEFAULT_TRANSACTION_SETTINGS);
    const claim = await client.query<{ tenant_id: string }>(
      `INSERT INTO channel_bindings (channel, external_id, tenant_id, display_name) VALUES ($1, $2, $3, $4)
       ON CONFLICT (channel, external_id) DO UPDATE
         SET tenant_id = channel_bindings.tenant_id,
             display_name = CASE
               WHEN channel_bindings.tenant_id = EXCLUDED.tenant_id
                 THEN COALESCE(EXCLUDED.display_name, channel_bindings.display_name)
               ELSE channel_bindings.display_name
             END
       RETURNING tenant_id`,
      [name, address, tenant, displayName?.trim() || null]
    );
    const heldBy = claim.rows[0]?.tenant_id ?? tenant;
    if (heldBy !== tenant) {
      await client.query("ROLLBACK");
      return { claimed: false, heldBy };
    }
    await client.query(
      `INSERT INTO channel_credentials (channel, external_id, sealed_secret) VALUES ($1, $2, $3)
       ON CONFLICT (channel, external_id)
       DO UPDATE SET sealed_secret = EXCLUDED.sealed_secret, updated_at = now()`,
      [name, address, seal(secret)]
    );
    await client.query("COMMIT");
    return { claimed: true, heldBy };
  } catch (cause) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw cause;
  } finally {
    client.release();
  }
}

export const SLACK_MEMBER_MAPPING_STATES = ["pending", "approved", "rejected", "unmatched", "revoked"] as const;
export type SlackMemberMappingState = (typeof SLACK_MEMBER_MAPPING_STATES)[number];
export const SLACK_MEMBER_SYNC_STATES = ["pending", "complete", "stale", "failed"] as const;
export type SlackMemberSyncState = (typeof SLACK_MEMBER_SYNC_STATES)[number];

export interface SlackMemberRegistryEntry {
  slackUserId: string;
  displayName: string | null;
  email: string | null;
  active: boolean;
  state: SlackMemberMappingState;
  clerkUserId: string | null;
  clerkOrganizationId: string | null;
  clerkRole: string | null;
  clerkPermissions: string[];
  clerkSourceVersion: number;
}

export interface SlackMemberRegistrySync {
  tenantId: string | null;
  teamId: string | null;
  clerkOrganizationId: string | null;
  state: SlackMemberSyncState;
  sourceVersion: number;
  lastCompletedAt: Date | null;
  activeHumanCount: number | null;
  directorySourceVersion: number | null;
  directoryCompletedAt: Date | null;
  /** Present only for an explicitly requested directory page. */
  members?: SlackMemberSummary[] | null;
  matchingMemberCount?: number | null;
  breakdown?: { regularMembers: number; guests: number } | null;
  failureCode: string | null;
  previewSlotId: PreviewSlackSlotId | null;
  previewEnvironmentId: string | null;
  previewGeneration: number | null;
  previewDeploymentId: string | null;
}

export interface SlackDirectoryMember {
  slackUserId: string;
  displayName?: string | null;
  email?: string | null;
  active: boolean;
}

/** Public Slack identity only. Authorization and email stay in the matching registry. */
export interface SlackMemberSummary {
  slackUserId: string;
  displayName: string;
  realName?: string | null;
  isGuest: boolean;
  /** Unknown until supplied by Slack; never used for Puffle authorization. */
  isAdmin?: boolean | null;
  isOwner?: boolean | null;
  isPrimaryOwner?: boolean | null;
}

export interface ClerkOrganizationMember {
  clerkUserId: string;
  clerkOrganizationId: string;
  email: string;
  role: string;
  permissions: string[];
  active: boolean;
}

interface SlackMemberRegistryRow extends QueryResultRow {
  slack_user_id: string;
  display_name: string | null;
  email: string | null;
  slack_active: boolean;
  state: SlackMemberMappingState;
  clerk_user_id: string | null;
  clerk_organization_id: string | null;
  clerk_role: string | null;
  clerk_permissions: unknown;
  clerk_source_version: string;
}

interface SlackMemberRegistrySyncRow extends QueryResultRow {
  tenant_id?: string;
  team_id?: string;
  clerk_organization_id?: string | null;
  state: SlackMemberSyncState;
  source_version: string;
  last_completed_at: Date | null;
  active_human_count: number | null;
  directory_source_version: string | null;
  directory_completed_at: Date | null;
  members?: SlackMemberSummary[] | null;
  matching_member_count?: number;
  regular_member_count?: number;
  guest_count?: number;
  failure_code: string | null;
  preview_slot_id: PreviewSlackSlotId | null;
  preview_environment_id: string | null;
  preview_generation: number | null;
  preview_deployment_id: string | null;
}

function slackMemberRegistryEntry(row: SlackMemberRegistryRow): SlackMemberRegistryEntry {
  return {
    slackUserId: row.slack_user_id,
    displayName: row.display_name,
    email: row.email,
    active: row.slack_active,
    state: row.state,
    clerkUserId: row.clerk_user_id,
    clerkOrganizationId: row.clerk_organization_id,
    clerkRole: row.clerk_role,
    clerkPermissions: Array.isArray(row.clerk_permissions)
      ? row.clerk_permissions.filter((permission): permission is string => typeof permission === "string")
      : [],
    clerkSourceVersion: Number(row.clerk_source_version)
  };
}

function normalizeSlackRegistryId(value: string, label: string): string {
  const normalized = value.trim();
  if (normalized.length === 0 || normalized.length > 255) throw new Error(`${label} is required`);
  return normalized;
}

function assertSourceVersion(sourceVersion: number): number {
  if (!Number.isSafeInteger(sourceVersion) || sourceVersion < 0) throw new Error("sourceVersion must be a non-negative integer");
  return sourceVersion;
}

interface PreviewSlackMemberSyncFields {
  previewSlotId?: PreviewSlackSlotId;
  previewEnvironmentId?: string;
  previewGeneration?: number;
  previewDeploymentId?: string;
}

function previewSlackMemberSyncFields(input: PreviewSlackMemberSyncFields): {
  slotId: PreviewSlackSlotId | null;
  environmentId: string | null;
  generation: number | null;
  deploymentId: string | null;
} {
  const values = [input.previewSlotId, input.previewEnvironmentId, input.previewGeneration, input.previewDeploymentId];
  if (values.every(value => value === undefined)) {
    return { slotId: null, environmentId: null, generation: null, deploymentId: null };
  }
  if (values.some(value => value === undefined)) throw new Error("incomplete Preview Slack member sync identity");
  if (!(["slot-1", "slot-2", "slot-3", "slot-4"] as const).includes(input.previewSlotId!)) {
    throw new Error("invalid Preview Slack slot id");
  }
  const environmentId = input.previewEnvironmentId!;
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(environmentId)) {
    throw new Error("invalid Preview Slack environment id");
  }
  const generation = input.previewGeneration!;
  if (!Number.isSafeInteger(generation) || generation < 1) throw new Error("invalid Preview Slack generation");
  const deploymentId = normalizeSlackRegistryId(input.previewDeploymentId!, "previewDeploymentId");
  return { slotId: input.previewSlotId!, environmentId, generation, deploymentId };
}

/** Read legacy casing variants as one identity, before applying caller or approval filters. */
const CURRENT_SLACK_MEMBERS = `WITH ranked_members AS (
  SELECT r.*, dense_rank() OVER (
    PARTITION BY upper(r.team_id), r.slack_user_id
    ORDER BY r.slack_source_version DESC, r.clerk_source_version DESC
  ) AS version_rank
  FROM slack_member_registry r
  WHERE r.tenant_id = $1 AND NOT EXISTS (
    SELECT 1 FROM slack_member_registry_syncs s
    WHERE s.tenant_id = r.tenant_id AND upper(s.team_id) = upper(r.team_id)
      AND s.state = 'complete' AND s.source_version > r.slack_source_version
  )
), current_members AS (
  SELECT DISTINCT ON (upper(r.team_id), r.slack_user_id) r.*
  FROM ranked_members r
  WHERE r.version_rank = 1 AND NOT EXISTS (
    SELECT 1 FROM ranked_members other
    WHERE other.version_rank = 1 AND upper(other.team_id) = upper(r.team_id)
      AND other.slack_user_id = r.slack_user_id
      AND ROW(other.state, other.slack_active, other.clerk_user_id, other.clerk_organization_id, other.clerk_role, other.clerk_permissions)
        IS DISTINCT FROM ROW(r.state, r.slack_active, r.clerk_user_id, r.clerk_organization_id, r.clerk_role, r.clerk_permissions)
  )
  -- Slack freshness must not hide a later Clerk revocation or permission change.
  -- Read every row for this Clerk member, including obsolete Slack identities.
  AND NOT EXISTS (
    SELECT 1 FROM slack_member_registry authority
    WHERE authority.tenant_id = r.tenant_id AND upper(authority.team_id) = upper(r.team_id)
      AND authority.clerk_user_id = r.clerk_user_id
      AND authority.clerk_organization_id = r.clerk_organization_id
      AND (authority.clerk_source_version > r.clerk_source_version
        OR (authority.clerk_source_version = r.clerk_source_version
          AND ROW(COALESCE(authority.clerk_active, authority.state = 'approved'), authority.clerk_role, authority.clerk_permissions)
            IS DISTINCT FROM ROW(COALESCE(r.clerk_active, r.state = 'approved'), r.clerk_role, r.clerk_permissions)))
  )
  ORDER BY upper(r.team_id), r.slack_user_id, r.updated_at DESC, r.team_id
)`;

const CLERK_DIRECTORY_CONFLICT = `ROW(
  slack_member_registry.clerk_user_id, slack_member_registry.clerk_organization_id,
  slack_member_registry.clerk_role, slack_member_registry.clerk_permissions,
  COALESCE(slack_member_registry.clerk_active, slack_member_registry.state = 'approved')
) IS DISTINCT FROM ROW(
  EXCLUDED.clerk_user_id, EXCLUDED.clerk_organization_id,
  EXCLUDED.clerk_role, EXCLUDED.clerk_permissions, COALESCE(EXCLUDED.clerk_active, false)
)`;

async function assertSlackRegistryIdentity(
  client: PoolClient,
  tenantId: string,
  teamId: string,
  preview: ReturnType<typeof previewSlackMemberSyncFields>
): Promise<void> {
  if (preview.slotId === null) {
    const binding = await client.query<{ tenant_id: string }>(
      `SELECT tenant_id FROM channel_bindings
        WHERE channel = 'slack' AND external_id = $1 AND tenant_id = $2
        FOR KEY SHARE`,
      [teamId.toLowerCase(), tenantId]
    );
    if (binding.rows.length !== 1) throw new Error("Slack workspace is not bound to this tenant");
    return;
  }
  const assignment = await client.query(
    `SELECT 1
       FROM preview_slack_slot_assignments assignment
       JOIN preview_slack_slots slot USING (slot_id)
      WHERE assignment.slot_id = $1
        AND slot.slack_team_id = $2
        AND slot.enabled = true
        AND assignment.preview_environment_id = $3
        AND assignment.tenant_id = $4
        AND assignment.generation = $5
        AND assignment.current_deployment_id = $6
        AND assignment.pending_deployment_id IS NULL
        AND assignment.state = 'current'
        AND NOT EXISTS (SELECT 1 FROM preview_native_slack_lane WHERE singleton = true)
      FOR KEY SHARE OF assignment, slot`,
    [preview.slotId, teamId, preview.environmentId, tenantId, preview.generation, preview.deploymentId]
  );
  if (assignment.rows.length !== 1) throw new Error("Preview Slack slot assignment is stale");
}

/** Saves a complete public Slack snapshot without granting or refreshing a member mapping. */
export async function recordSlackMemberDirectory(input: {
  tenantId: string; teamId: string; clerkOrganizationId?: string; sourceVersion: number;
  members: readonly SlackMemberSummary[];
} & PreviewSlackMemberSyncFields): Promise<void> {
  const tenantId = assertTenantId(input.tenantId);
  const teamId = normalizeSlackRegistryId(input.teamId, "teamId").toUpperCase();
  const sourceVersion = assertSourceVersion(input.sourceVersion);
  const preview = previewSlackMemberSyncFields(input);
  const members = input.members.map(member => ({
    slackUserId: normalizeSlackRegistryId(member.slackUserId, "slackUserId"),
    displayName: member.displayName.trim().slice(0, 200) || member.slackUserId,
    realName: member.realName?.trim().slice(0, 200) || null,
    isGuest: member.isGuest === true,
    isAdmin: typeof member.isAdmin === "boolean" ? member.isAdmin : null,
    isOwner: typeof member.isOwner === "boolean" ? member.isOwner : null,
    isPrimaryOwner: typeof member.isPrimaryOwner === "boolean" ? member.isPrimaryOwner : null
  }));
  if (new Set(members.map(member => member.slackUserId)).size !== members.length) throw new Error("Slack directory contains duplicate members");
  const client = await (await controlPlaneDb()).connect();
  try {
    await beginTransaction(client, DEFAULT_TRANSACTION_SETTINGS);
    await assertSlackRegistryIdentity(client, tenantId, teamId, preview);
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))", [`slack-registry:${tenantId}`, teamId]);
    await client.query(
      `INSERT INTO slack_member_registry_syncs (
         tenant_id, team_id, clerk_organization_id, state, source_version,
         active_human_count, active_humans, directory_source_version, directory_completed_at,
         preview_slot_id, preview_environment_id, preview_generation, preview_deployment_id
       ) VALUES ($1,$2,$4,'pending',$3,$5,$6::jsonb,$3,now(),$7,$8,$9,$10)
       ON CONFLICT (tenant_id, team_id) DO UPDATE SET
         active_human_count = EXCLUDED.active_human_count, active_humans = EXCLUDED.active_humans,
         directory_source_version = EXCLUDED.directory_source_version, directory_completed_at = now(),
         state = 'pending', source_version = EXCLUDED.source_version, failure_code = NULL,
         clerk_organization_id = COALESCE(EXCLUDED.clerk_organization_id, slack_member_registry_syncs.clerk_organization_id),
         preview_slot_id = EXCLUDED.preview_slot_id, preview_environment_id = EXCLUDED.preview_environment_id,
         preview_generation = EXCLUDED.preview_generation, preview_deployment_id = EXCLUDED.preview_deployment_id,
         updated_at = now()
       WHERE slack_member_registry_syncs.source_version <= EXCLUDED.source_version
         AND (slack_member_registry_syncs.directory_source_version IS NULL
           OR slack_member_registry_syncs.directory_source_version < EXCLUDED.directory_source_version)`,
      [tenantId, teamId, sourceVersion, input.clerkOrganizationId ?? null, members.length, JSON.stringify(members),
        preview.slotId, preview.environmentId, preview.generation, preview.deploymentId]
    );
    await client.query("COMMIT");
  } catch (cause) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw cause;
  } finally {
    client.release();
  }
}

/**
 * Reconciles trusted Slack and Clerk directory snapshots into review-only
 * mappings. A unique active email match is an authorization grant; ambiguous
 * or inactive directory records remain unavailable.
 */
export async function recordSlackMemberCandidates(input: {
  tenantId: string;
  teamId: string;
  clerkOrganizationId: string;
  sourceVersion: number;
  slackMembers: readonly SlackDirectoryMember[];
  clerkMembers: readonly ClerkOrganizationMember[];
} & PreviewSlackMemberSyncFields): Promise<void> {
  const tenantId = assertTenantId(input.tenantId);
  const teamId = normalizeSlackRegistryId(input.teamId, "teamId").toUpperCase();
  const sourceVersion = assertSourceVersion(input.sourceVersion);
  const preview = previewSlackMemberSyncFields(input);
  const matches = matchTrustedDirectoryMembers({
    clerkOrganizationId: input.clerkOrganizationId,
    members: input.slackMembers.map((member) => ({
      externalUserId: member.slackUserId,
      ...(member.displayName === undefined ? {} : { displayName: member.displayName }),
      ...(member.email === undefined ? {} : { email: member.email }),
      active: member.active
    })),
    clerkMembers: input.clerkMembers
  });

  const db = await controlPlaneDb();
  const client = await db.connect();
  try {
    await beginTransaction(client, DEFAULT_TRANSACTION_SETTINGS);
    await assertSlackRegistryIdentity(client, tenantId, teamId, preview);
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))", [`slack-registry:${tenantId}`, teamId]);
    const newer = await client.query(
      `SELECT 1 FROM slack_member_registry WHERE tenant_id = $1 AND upper(team_id) = $2 AND slack_source_version > $3
       UNION ALL SELECT 1 FROM slack_member_registry_syncs WHERE tenant_id = $1 AND upper(team_id) = $2 AND state = 'complete' AND source_version > $3 LIMIT 1`,
      [tenantId, teamId, sourceVersion]
    );
    if (newer.rows.length > 0) {
      await client.query("COMMIT");
      return;
    }
    // Complete snapshots revoke omitted people, including newly restricted users.
    await client.query(
      `UPDATE slack_member_registry SET state = 'revoked', slack_active = false,
         slack_source_version = $3, slack_updated_at = now(), updated_at = now()
       WHERE tenant_id = $1 AND upper(team_id) = $2 AND slack_source_version <= $3
         AND NOT (slack_user_id = ANY($4::text[]))`,
      [tenantId, teamId, sourceVersion, matches.map(member => member.externalUserId)]
    );
    // Release old mappings before a directory changes ownership or swaps emails.
    await client.query(
      `UPDATE slack_member_registry r SET state = 'revoked', updated_at = now()
       WHERE r.tenant_id = $1 AND upper(r.team_id) = $2 AND r.slack_source_version <= $3 AND r.clerk_source_version <= $3
         AND EXISTS (SELECT 1 FROM jsonb_to_recordset($4::jsonb) AS m(user_id text, clerk_id text)
                     WHERE m.clerk_id = r.clerk_user_id AND m.user_id <> r.slack_user_id)`,
      [tenantId, teamId, sourceVersion, JSON.stringify(matches.filter(member => member.clerkMember).map(member => ({ user_id: member.externalUserId, clerk_id: member.clerkMember!.clerkUserId })))]
    );
    for (const member of matches) {
      const slackUserId = normalizeSlackRegistryId(member.externalUserId, "slackUserId");
      const match = member.clerkMember;
      await client.query(
        `INSERT INTO slack_member_registry (
           tenant_id, team_id, slack_user_id, display_name, email, slack_active,
           clerk_user_id, clerk_organization_id, clerk_role, clerk_permissions,
           state, slack_source_version, clerk_source_version, clerk_updated_at, clerk_active
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,$12,$12,now(),$13)
         ON CONFLICT (tenant_id, team_id, slack_user_id) DO UPDATE SET
           display_name = EXCLUDED.display_name,
           email = EXCLUDED.email,
           slack_active = EXCLUDED.slack_active,
           clerk_user_id = CASE WHEN slack_member_registry.clerk_source_version <= EXCLUDED.clerk_source_version THEN EXCLUDED.clerk_user_id ELSE slack_member_registry.clerk_user_id END,
           clerk_organization_id = CASE WHEN slack_member_registry.clerk_source_version <= EXCLUDED.clerk_source_version THEN EXCLUDED.clerk_organization_id ELSE slack_member_registry.clerk_organization_id END,
           clerk_role = CASE WHEN slack_member_registry.clerk_source_version <= EXCLUDED.clerk_source_version THEN EXCLUDED.clerk_role ELSE slack_member_registry.clerk_role END,
           clerk_permissions = CASE WHEN slack_member_registry.clerk_source_version <= EXCLUDED.clerk_source_version THEN EXCLUDED.clerk_permissions ELSE slack_member_registry.clerk_permissions END,
           clerk_active = CASE
             WHEN slack_member_registry.clerk_source_version = EXCLUDED.clerk_source_version AND (${CLERK_DIRECTORY_CONFLICT}) THEN false
             WHEN slack_member_registry.clerk_source_version < EXCLUDED.clerk_source_version THEN EXCLUDED.clerk_active
             ELSE slack_member_registry.clerk_active END,
           state = CASE
             WHEN slack_member_registry.clerk_source_version = EXCLUDED.clerk_source_version AND (${CLERK_DIRECTORY_CONFLICT}) THEN 'revoked'
             WHEN slack_member_registry.clerk_source_version >= EXCLUDED.clerk_source_version
               AND slack_member_registry.clerk_user_id IS NOT NULL
               AND NOT COALESCE(slack_member_registry.clerk_active, slack_member_registry.state = 'approved') THEN 'revoked'
             WHEN NOT EXCLUDED.slack_active THEN 'revoked'
            WHEN EXCLUDED.clerk_user_id IS NULL THEN 'unmatched'
            ELSE 'approved'
           END,
           slack_source_version = GREATEST(slack_member_registry.slack_source_version, EXCLUDED.slack_source_version),
           clerk_source_version = GREATEST(slack_member_registry.clerk_source_version, EXCLUDED.clerk_source_version),
           slack_updated_at = now(),
           clerk_updated_at = CASE WHEN slack_member_registry.clerk_source_version <= EXCLUDED.clerk_source_version THEN now() ELSE slack_member_registry.clerk_updated_at END,
           updated_at = now()`,
        [
          tenantId, teamId, slackUserId, member.displayName, member.email, member.active,
          match?.clerkUserId ?? null, match?.clerkOrganizationId ?? null, match?.role ?? null,
          JSON.stringify(match?.permissions ?? []), match ? "approved" : member.active ? "unmatched" : "revoked", sourceVersion, match ? true : null
        ]
      );
    }
    // Clerk authorization follows the person across casing variants and Slack IDs.
    await client.query(
      `UPDATE slack_member_registry r SET clerk_role = prior.clerk_role,
         clerk_permissions = prior.clerk_permissions, clerk_source_version = prior.clerk_source_version,
         clerk_updated_at = prior.clerk_updated_at,
         clerk_active = COALESCE(prior.clerk_active, prior.state = 'approved'),
         state = CASE WHEN NOT COALESCE(prior.clerk_active, prior.state = 'approved') THEN 'revoked' ELSE r.state END
       FROM (SELECT DISTINCT ON (clerk_user_id, clerk_organization_id) * FROM slack_member_registry
             WHERE tenant_id = $1 AND upper(team_id) = $2
             ORDER BY clerk_user_id, clerk_organization_id, clerk_source_version DESC, COALESCE(clerk_active, state = 'approved')) prior
       WHERE r.tenant_id = $1 AND r.team_id = $2
         AND r.clerk_user_id = prior.clerk_user_id AND r.clerk_organization_id = prior.clerk_organization_id
         AND r.clerk_source_version < prior.clerk_source_version`,
      [tenantId, teamId]
    );
    await client.query(
      `INSERT INTO slack_member_registry_syncs (
         tenant_id, team_id, state, source_version, last_completed_at, failure_code, clerk_organization_id,
         preview_slot_id, preview_environment_id, preview_generation, preview_deployment_id
       ) VALUES ($1, $2, 'complete', $3, now(), NULL, $4, $5, $6, $7, $8)
       ON CONFLICT (tenant_id, team_id) DO UPDATE SET
         directory_completed_at = CASE WHEN slack_member_registry_syncs.source_version <= EXCLUDED.source_version
           AND ROW(slack_member_registry_syncs.preview_slot_id, slack_member_registry_syncs.preview_environment_id,
                   slack_member_registry_syncs.preview_generation, slack_member_registry_syncs.preview_deployment_id)
             IS DISTINCT FROM ROW(EXCLUDED.preview_slot_id, EXCLUDED.preview_environment_id, EXCLUDED.preview_generation, EXCLUDED.preview_deployment_id)
           THEN NULL ELSE slack_member_registry_syncs.directory_completed_at END,
         clerk_organization_id = CASE WHEN slack_member_registry_syncs.source_version <= EXCLUDED.source_version THEN EXCLUDED.clerk_organization_id ELSE slack_member_registry_syncs.clerk_organization_id END,
         preview_slot_id = CASE WHEN slack_member_registry_syncs.source_version <= EXCLUDED.source_version THEN EXCLUDED.preview_slot_id ELSE slack_member_registry_syncs.preview_slot_id END,
         preview_environment_id = CASE WHEN slack_member_registry_syncs.source_version <= EXCLUDED.source_version THEN EXCLUDED.preview_environment_id ELSE slack_member_registry_syncs.preview_environment_id END,
         preview_generation = CASE WHEN slack_member_registry_syncs.source_version <= EXCLUDED.source_version THEN EXCLUDED.preview_generation ELSE slack_member_registry_syncs.preview_generation END,
         preview_deployment_id = CASE WHEN slack_member_registry_syncs.source_version <= EXCLUDED.source_version THEN EXCLUDED.preview_deployment_id ELSE slack_member_registry_syncs.preview_deployment_id END,
         state = CASE WHEN slack_member_registry_syncs.source_version <= EXCLUDED.source_version THEN 'complete' ELSE slack_member_registry_syncs.state END,
         source_version = GREATEST(slack_member_registry_syncs.source_version, EXCLUDED.source_version),
         last_completed_at = CASE WHEN slack_member_registry_syncs.source_version <= EXCLUDED.source_version THEN now() ELSE slack_member_registry_syncs.last_completed_at END,
         failure_code = CASE WHEN slack_member_registry_syncs.source_version <= EXCLUDED.source_version THEN NULL ELSE slack_member_registry_syncs.failure_code END,
         updated_at = now()`,
      [tenantId, teamId, sourceVersion, input.clerkOrganizationId,
        preview.slotId, preview.environmentId, preview.generation, preview.deploymentId]
    );
    await client.query("COMMIT");
  } catch (cause) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw cause;
  } finally {
    client.release();
  }
}

export async function listSlackMemberRegistry(tenantId: string, teamId: string): Promise<SlackMemberRegistryEntry[]> {
  const rows = await controlPlaneQuery<SlackMemberRegistryRow>(
    `${CURRENT_SLACK_MEMBERS} SELECT slack_user_id, display_name, email, slack_active, state, clerk_user_id,
            clerk_organization_id, clerk_role, clerk_permissions, clerk_source_version
       FROM current_members
      WHERE tenant_id = $1 AND upper(team_id) = $2
      ORDER BY slack_user_id`,
    [assertTenantId(tenantId), normalizeSlackRegistryId(teamId, "teamId").toUpperCase()]
  );
  return rows.map(slackMemberRegistryEntry);
}

export async function resolveApprovedSlackMember(
  tenantId: string, teamId: string, slackUserId: string
): Promise<SlackMemberRegistryEntry | null> {
  const rows = await controlPlaneQuery<SlackMemberRegistryRow>(
    `${CURRENT_SLACK_MEMBERS} SELECT slack_user_id, display_name, email, slack_active, state, clerk_user_id,
            clerk_organization_id, clerk_role, clerk_permissions, clerk_source_version
       FROM current_members
      WHERE tenant_id = $1 AND upper(team_id) = $2 AND slack_user_id = $3
        AND state = 'approved' AND slack_active = true AND clerk_active IS DISTINCT FROM false`,
    [assertTenantId(tenantId), normalizeSlackRegistryId(teamId, "teamId").toUpperCase(), normalizeSlackRegistryId(slackUserId, "slackUserId")]
  );
  return rows[0] ? slackMemberRegistryEntry(rows[0]) : null;
}

/** Live installations and their directory freshness, including workspaces with no member match. */
export async function listSlackMemberWorkspaceSnapshots(
  tenantId: string, clerkOrganizationId: string
): Promise<Array<{ workspaceId: string; state: SlackMemberSyncState | null; sourceVersion: number | null }>> {
  const rows = await controlPlaneQuery<{ team_id: string; state: SlackMemberSyncState | null; source_version: string | null }>(
    `SELECT upper(b.external_id) AS team_id,
            CASE WHEN s.clerk_organization_id = $2 OR s.clerk_organization_id IS NULL THEN s.state END AS state,
            CASE WHEN s.clerk_organization_id = $2 OR s.clerk_organization_id IS NULL THEN s.source_version END AS source_version
       FROM channel_bindings b
       JOIN channel_credentials c ON c.channel = b.channel AND c.external_id = b.external_id
       JOIN tenants t ON t.tenant_id = b.tenant_id AND t.status = 'active'
       LEFT JOIN LATERAL (
         SELECT team_id, state, source_version, clerk_organization_id FROM slack_member_registry_syncs
          WHERE tenant_id = b.tenant_id AND lower(team_id) = b.external_id
          ORDER BY source_version DESC, updated_at DESC LIMIT 1
       ) s ON true
      WHERE b.tenant_id = $1 AND b.channel = 'slack'
      ORDER BY b.external_id`,
    [assertTenantId(tenantId), normalizeSlackRegistryId(clerkOrganizationId, "clerkOrganizationId")]
  );
  return rows.map(row => ({ workspaceId: row.team_id, state: row.state, sourceVersion: row.source_version === null ? null : Number(row.source_version) }));
}

/** Reverse lookup for the current verified console member, within live installations. */
export async function listSlackDestinationsForMember(
  tenantId: string, clerkOrganizationId: string, clerkUserId: string
): Promise<Array<{ workspaceId: string; userId: string; sourceVersion: number }>> {
  const rows = await controlPlaneQuery<{ team_id: string; slack_user_id: string; source_version: string }>(
    `${CURRENT_SLACK_MEMBERS} SELECT upper(r.team_id) AS team_id, r.slack_user_id,
            LEAST(r.slack_source_version, r.clerk_source_version) AS source_version
       FROM current_members r
       JOIN channel_bindings b ON b.channel = 'slack' AND b.external_id = lower(r.team_id) AND b.tenant_id = r.tenant_id
       JOIN channel_credentials c ON c.channel = b.channel AND c.external_id = b.external_id
       JOIN tenants t ON t.tenant_id = r.tenant_id AND t.status = 'active'
      WHERE r.tenant_id = $1 AND r.clerk_organization_id = $2 AND r.clerk_user_id = $3
        AND r.state = 'approved' AND r.slack_active = true AND r.clerk_active IS DISTINCT FROM false
      ORDER BY r.team_id, r.slack_user_id`,
    [assertTenantId(tenantId), normalizeSlackRegistryId(clerkOrganizationId, "clerkOrganizationId"), normalizeSlackRegistryId(clerkUserId, "clerkUserId")]
  );
  return rows.map(row => ({ workspaceId: row.team_id, userId: row.slack_user_id, sourceVersion: Number(row.source_version) }));
}

export async function recordSlackMemberRegistrySync(input: {
  tenantId: string; teamId: string; clerkOrganizationId?: string; state: SlackMemberSyncState; sourceVersion: number; failureCode?: string | null;
} & PreviewSlackMemberSyncFields): Promise<void> {
  const state = SLACK_MEMBER_SYNC_STATES.find((candidate) => candidate === input.state);
  if (!state) throw new Error("invalid Slack member sync state");
  const sourceVersion = assertSourceVersion(input.sourceVersion);
  const preview = previewSlackMemberSyncFields(input);
  await controlPlaneQuery(
    `INSERT INTO slack_member_registry_syncs (
       tenant_id, team_id, clerk_organization_id, state, source_version, last_completed_at, failure_code,
       preview_slot_id, preview_environment_id, preview_generation, preview_deployment_id
     ) VALUES ($1,$2,$3,$4,$5,CASE WHEN $4 = 'complete' THEN now() ELSE NULL END,$6,$7,$8,$9,$10)
     ON CONFLICT (tenant_id, team_id) DO UPDATE SET
       directory_completed_at = CASE WHEN slack_member_registry_syncs.source_version <= EXCLUDED.source_version
           AND ROW(slack_member_registry_syncs.preview_slot_id, slack_member_registry_syncs.preview_environment_id,
                   slack_member_registry_syncs.preview_generation, slack_member_registry_syncs.preview_deployment_id)
             IS DISTINCT FROM ROW(EXCLUDED.preview_slot_id, EXCLUDED.preview_environment_id, EXCLUDED.preview_generation, EXCLUDED.preview_deployment_id)
           THEN NULL ELSE slack_member_registry_syncs.directory_completed_at END,
       clerk_organization_id = CASE WHEN slack_member_registry_syncs.source_version <= EXCLUDED.source_version THEN COALESCE(EXCLUDED.clerk_organization_id, slack_member_registry_syncs.clerk_organization_id) ELSE slack_member_registry_syncs.clerk_organization_id END,
       preview_slot_id = CASE WHEN slack_member_registry_syncs.source_version <= EXCLUDED.source_version THEN EXCLUDED.preview_slot_id ELSE slack_member_registry_syncs.preview_slot_id END,
       preview_environment_id = CASE WHEN slack_member_registry_syncs.source_version <= EXCLUDED.source_version THEN EXCLUDED.preview_environment_id ELSE slack_member_registry_syncs.preview_environment_id END,
       preview_generation = CASE WHEN slack_member_registry_syncs.source_version <= EXCLUDED.source_version THEN EXCLUDED.preview_generation ELSE slack_member_registry_syncs.preview_generation END,
       preview_deployment_id = CASE WHEN slack_member_registry_syncs.source_version <= EXCLUDED.source_version THEN EXCLUDED.preview_deployment_id ELSE slack_member_registry_syncs.preview_deployment_id END,
       state = CASE WHEN slack_member_registry_syncs.source_version <= EXCLUDED.source_version THEN EXCLUDED.state ELSE slack_member_registry_syncs.state END,
       source_version = GREATEST(slack_member_registry_syncs.source_version, EXCLUDED.source_version),
       last_completed_at = CASE WHEN slack_member_registry_syncs.source_version <= EXCLUDED.source_version AND EXCLUDED.state = 'complete' THEN now() ELSE slack_member_registry_syncs.last_completed_at END,
       failure_code = CASE WHEN slack_member_registry_syncs.source_version <= EXCLUDED.source_version THEN EXCLUDED.failure_code ELSE slack_member_registry_syncs.failure_code END,
       updated_at = now()`,
    [assertTenantId(input.tenantId), normalizeSlackRegistryId(input.teamId, "teamId").toUpperCase(), input.clerkOrganizationId ?? null,
      state, sourceVersion, input.failureCode ?? null, preview.slotId, preview.environmentId, preview.generation, preview.deploymentId]
  );
}

export async function slackMemberRegistrySync(tenantId: string, teamId: string, page?: { offset: number; limit: number; query?: string }): Promise<SlackMemberRegistrySync | null> {
  if (page && (!Number.isSafeInteger(page.offset) || page.offset < 0 || page.offset > 2_147_483_647
    || !Number.isSafeInteger(page.limit) || page.limit < 1 || page.limit > 100 || (page.query !== undefined && (typeof page.query !== "string" || page.query.length > 200)))) throw new Error("Invalid Slack directory page");
  const rows = await controlPlaneQuery<SlackMemberRegistrySyncRow>(
    `SELECT tenant_id, team_id, clerk_organization_id, state, source_version, last_completed_at, active_human_count, directory_source_version, directory_completed_at, failure_code,
            preview_slot_id, preview_environment_id, preview_generation, preview_deployment_id
            ${page ? `, CASE WHEN active_humans IS NULL THEN NULL ELSE directory.members END AS members,
              directory.matching_member_count, directory.regular_member_count, directory.guest_count` : ""}
       FROM slack_member_registry_syncs
       ${page ? `LEFT JOIN LATERAL (
         WITH entries AS (
           SELECT value, ordinality FROM jsonb_array_elements(active_humans) WITH ORDINALITY
         ), matching AS (
           SELECT value, ordinality FROM entries
           WHERE strpos(lower(value->>'displayName'), lower($5::text)) > 0
              OR strpos(lower(value->>'realName'), lower($5::text)) > 0
              OR strpos(lower(value->>'slackUserId'), lower($5::text)) > 0
         )
         SELECT (SELECT COALESCE(jsonb_agg(value ORDER BY ordinality), '[]'::jsonb)
                   FROM (SELECT * FROM matching ORDER BY ordinality LIMIT $4 OFFSET $3) AS slice) AS members,
                (SELECT count(*)::int FROM matching) AS matching_member_count,
                (SELECT count(*)::int FROM entries WHERE value->>'isGuest' = 'false') AS regular_member_count,
                (SELECT count(*)::int FROM entries WHERE value->>'isGuest' = 'true') AS guest_count
       ) AS directory ON true` : ""}
      WHERE tenant_id = $1 AND upper(team_id) = $2
      ORDER BY source_version DESC, updated_at DESC LIMIT 1`,
    [assertTenantId(tenantId), normalizeSlackRegistryId(teamId, "teamId").toUpperCase(), ...(page ? [page.offset, page.limit, page.query?.trim() ?? ""] : [])]
  );
  const row = rows[0];
  return row ? {
    tenantId: row.tenant_id ?? null,
    teamId: row.team_id ?? null,
    clerkOrganizationId: row.clerk_organization_id ?? null,
    state: row.state,
    sourceVersion: Number(row.source_version),
    lastCompletedAt: row.last_completed_at,
    activeHumanCount: row.active_human_count,
    directorySourceVersion: row.directory_source_version == null ? null : Number(row.directory_source_version),
    directoryCompletedAt: row.directory_completed_at,
    ...(page ? {
      members: row.members ?? null,
      matchingMemberCount: row.members == null ? null : row.matching_member_count!,
      breakdown: row.members == null ? null : { regularMembers: row.regular_member_count!, guests: row.guest_count! }
    } : {}),
    failureCode: row.failure_code,
    previewSlotId: row.preview_slot_id,
    previewEnvironmentId: row.preview_environment_id,
    previewGeneration: row.preview_generation,
    previewDeploymentId: row.preview_deployment_id
  } : null;
}

export async function listSlackMemberRegistrySyncs(): Promise<Array<SlackMemberRegistrySync & { tenantId: string; teamId: string }>> {
  const rows = await controlPlaneQuery<SlackMemberRegistrySyncRow>(
    `WITH current_syncs AS (
       SELECT DISTINCT ON (tenant_id, upper(team_id)) * FROM slack_member_registry_syncs
       ORDER BY tenant_id, upper(team_id), source_version DESC, updated_at DESC
     ) SELECT s.tenant_id, upper(s.team_id) AS team_id, s.clerk_organization_id, s.state, s.source_version, s.last_completed_at, s.active_human_count, s.directory_source_version, s.directory_completed_at, s.failure_code,
              s.preview_slot_id, s.preview_environment_id, s.preview_generation, s.preview_deployment_id
       FROM current_syncs s
       JOIN tenants t ON t.tenant_id = s.tenant_id AND t.status = 'active'
       LEFT JOIN channel_bindings b ON s.preview_slot_id IS NULL
         AND s.preview_environment_id IS NULL
         AND s.preview_generation IS NULL
         AND s.preview_deployment_id IS NULL
         AND b.channel = 'slack' AND b.external_id = lower(s.team_id) AND b.tenant_id = s.tenant_id
       LEFT JOIN preview_slack_slot_assignments assignment ON s.preview_slot_id IS NOT NULL
         AND assignment.slot_id = s.preview_slot_id
         AND assignment.preview_environment_id = s.preview_environment_id
         AND assignment.tenant_id = s.tenant_id
         AND assignment.generation = s.preview_generation
         AND assignment.current_deployment_id = s.preview_deployment_id
         AND assignment.pending_deployment_id IS NULL
         AND assignment.state = 'current'
       LEFT JOIN preview_slack_slots slot ON slot.slot_id = assignment.slot_id
         AND slot.slack_team_id = s.team_id AND slot.enabled = true
      WHERE ((s.preview_slot_id IS NULL AND s.preview_environment_id IS NULL
            AND s.preview_generation IS NULL AND s.preview_deployment_id IS NULL
            AND b.tenant_id IS NOT NULL)
          OR (s.preview_slot_id IS NOT NULL AND assignment.slot_id IS NOT NULL AND slot.slot_id IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM preview_native_slack_lane WHERE singleton = true)))
        AND (s.state IN ('pending', 'stale', 'failed') OR s.last_completed_at < now() - interval '4 minutes'
          OR s.directory_completed_at IS NULL OR s.directory_completed_at < now() - interval '4 minutes')
      ORDER BY s.updated_at
      LIMIT 50`
  );
  return rows.map((row) => ({
    tenantId: row.tenant_id!, teamId: row.team_id!, clerkOrganizationId: row.clerk_organization_id ?? null,
    state: row.state, sourceVersion: Number(row.source_version), lastCompletedAt: row.last_completed_at, failureCode: row.failure_code,
    activeHumanCount: row.active_human_count,
    directorySourceVersion: row.directory_source_version == null ? null : Number(row.directory_source_version),
    directoryCompletedAt: row.directory_completed_at,
    previewSlotId: row.preview_slot_id, previewEnvironmentId: row.preview_environment_id,
    previewGeneration: row.preview_generation, previewDeploymentId: row.preview_deployment_id
  }));
}

/** Applies the Clerk source ordering fence without accepting a Slack identity as a Clerk identity. */
export async function updateSlackMemberClerkSnapshot(input: {
  tenantId: string; clerkUserId: string; clerkOrganizationId: string; role: string; permissions: string[];
  active: boolean; sourceVersion: number;
}): Promise<number> {
  const conflict = `clerk_source_version = $7 AND ROW(
    clerk_organization_id, clerk_role, clerk_permissions, COALESCE(clerk_active, state = 'approved')
  ) IS DISTINCT FROM ROW($3::text, $4::text, $5::jsonb, $6::boolean)`;
  const rows = await controlPlaneQuery<{ slack_user_id: string }>(
    `UPDATE slack_member_registry SET
       clerk_organization_id = $3,
       clerk_role = $4,
       clerk_permissions = $5::jsonb,
       clerk_active = CASE WHEN ${conflict} THEN false ELSE $6 END,
       clerk_source_version = $7,
       clerk_updated_at = now(),
       state = CASE
         WHEN NOT $6 OR (${conflict}) THEN 'revoked'
         WHEN clerk_source_version < $7 AND clerk_active = false
           AND slack_active = true AND state = 'revoked' THEN 'approved'
         ELSE state END,
       updated_at = now()
     WHERE tenant_id = $1 AND clerk_user_id = $2 AND clerk_source_version <= $7
     RETURNING slack_user_id`,
    [
      assertTenantId(input.tenantId), normalizeSlackRegistryId(input.clerkUserId, "clerkUserId"),
      normalizeSlackRegistryId(input.clerkOrganizationId, "clerkOrganizationId"), normalizeSlackRegistryId(input.role, "role"),
      JSON.stringify(input.permissions), input.active, assertSourceVersion(input.sourceVersion)
    ]
  );
  return rows.length;
}

/**
 * The newest Clerk membership event decides; a stale delivery arriving after a
 * newer one (a rejoin, for example) answers false here, so only an accepted
 * removal may delete what a member left running.
 */
export async function recordClerkMembershipEvent(input: {
  tenantId: string; clerkUserId: string; sourceVersion: number; active?: boolean;
}): Promise<boolean> {
  const orgId = assertTenantId(input.tenantId);
  const userId = normalizeSlackRegistryId(input.clerkUserId, "clerkUserId");
  const version = assertSourceVersion(input.sourceVersion);
  return withControlPlaneTransaction(async client => {
    await lockBrowserLoginOwner(client, orgId, `clerk:${userId}`);
    if ((await client.query("SELECT 1 FROM tenants WHERE tenant_id=$1", [orgId])).rowCount !== 1) return false;
    const current = (await client.query<{ source_version: string | number; active: boolean | null }>(
      "SELECT source_version,active FROM clerk_membership_events WHERE tenant_id=$1 AND clerk_user_id=$2 FOR UPDATE",
      [orgId, userId])).rows[0];
    if (current && Number(current.source_version) > version) return false;
    // Contradictory events at the same version cannot reopen withdrawn access.
    if (current && Number(current.source_version) === version && current.active === false && input.active === true) return false;
    const active = input.active ?? current?.active ?? null;
    const seedDeparture = input.active === false && (current === undefined || current.active !== false || Number(current.source_version) !== version);
    await client.query(`INSERT INTO clerk_membership_events (tenant_id,clerk_user_id,source_version,active)
      VALUES ($1,$2,$3,$4) ON CONFLICT (tenant_id,clerk_user_id) DO UPDATE
      SET source_version=EXCLUDED.source_version,active=EXCLUDED.active,updated_at=now()`, [orgId, userId, version, active]);
    if (seedDeparture) {
      const { fenceBrowserLoginWorkspaceDeparture } = await import("./browser-login-departure.js");
      await fenceBrowserLoginWorkspaceDeparture(client, orgId, `clerk:${userId}`, version);
    }
    return true;
  });
}

/** Explicit workspace withdrawal overrides cached verified caller claims. */
export async function browserLoginOwnerMembershipActive(orgId: string, principalId: string): Promise<boolean> {
  const rows = await controlPlaneQuery(`SELECT 1 WHERE ${browserLoginMembershipPredicate(1, 2)}`,
    [assertTenantId(orgId), requirePrincipalId(principalId)]);
  return rows.length === 1;
}

/** Revalidate the exact accepted event before destructive non-login cleanup. */
export async function browserLoginMembershipEventCurrent(orgId: string, clerkUserId: string,
  sourceVersion: number, active: boolean): Promise<boolean> {
  const rows = await controlPlaneQuery(`SELECT 1 FROM clerk_membership_events
    WHERE tenant_id=$1 AND clerk_user_id=$2 AND source_version=$3 AND active=$4`,
  [assertTenantId(orgId), normalizeSlackRegistryId(clerkUserId, "clerkUserId"), assertSourceVersion(sourceVersion), active]);
  return rows.length === 1;
}

/** Serialize short tenant metadata cleanup with joins for this exact signed
 * leave. The callback must not perform provider, CDP, or other external work.
 * The CP transaction is read-only after the lock, so no cross-store commit is
 * required to preserve the event check through the tenant metadata commit.
 */
export async function withClerkMembershipDeparture<T>(input: {
  tenantId: string; clerkUserId: string; sourceVersion: number;
}, cleanup: () => Promise<T>): Promise<T | null> {
  const orgId = assertTenantId(input.tenantId);
  const userId = normalizeSlackRegistryId(input.clerkUserId, "clerkUserId");
  const version = assertSourceVersion(input.sourceVersion);
  return withControlPlaneTransaction(async client => {
    await lockBrowserLoginOwner(client, orgId, `clerk:${userId}`);
    const current = await client.query(`SELECT 1 FROM clerk_membership_events
      WHERE tenant_id=$1 AND clerk_user_id=$2 AND source_version=$3 AND active=false`, [orgId, userId, version]);
    return current.rowCount === 1 ? cleanup() : null;
  });
}

/**
 * Gives an address back, and only the tenant holding it can. Bindings written
 * outside an install, by an operator or by an older install, can still need
 * taking back without touching whoever else's address.
 */
export async function releaseChannel(
  channel: ChannelName,
  externalId: string,
  tenantId: string
): Promise<void> {
  const name = assertChannelName(channel);
  const address = externalId.trim().toLowerCase();
  const tenant = assertTenantId(tenantId);
  const db = await controlPlaneDb();
  const client = await db.connect();
  try {
    await beginTransaction(client, DEFAULT_TRANSACTION_SETTINGS);
    const released = await client.query(
      "DELETE FROM channel_bindings WHERE channel = $1 AND external_id = $2 AND tenant_id = $3",
      [name, address, tenant]
    );
    if (released.rowCount !== 0) {
      await client.query("DELETE FROM channel_credentials WHERE channel = $1 AND external_id = $2", [name, address]);
      if (name === "slack") {
        await client.query("DELETE FROM slack_member_registry WHERE tenant_id = $1 AND lower(team_id) = $2", [tenant, address]);
        await client.query("DELETE FROM slack_member_registry_syncs WHERE tenant_id = $1 AND lower(team_id) = $2", [tenant, address]);
      }
    }
    await client.query("COMMIT");
  } catch (cause) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw cause;
  } finally {
    client.release();
  }
}


/**
 * Puts a tenant on the embedded Executor (v2). The first call creates the tenant's
 * credential key; later calls reuse it, because every credential already saved in
 * the tenant database is encrypted under it. Operator and provisioning input only.
 * Answers false when no active, unretired tenant matches.
 */
export async function enableExecutorV2(tenantId: string): Promise<boolean> {
  const tenant = assertTenantId(tenantId);
  return withControlPlaneTransaction(async (client) => {
    const locked = await client.query("SELECT tenant_id FROM tenants WHERE tenant_id=$1 FOR UPDATE", [tenant]);
    if (!locked.rows.length) return false;
    const rows = await client.query<{ tenant_id: string }>(
      `INSERT INTO tenant_executor_v2 (tenant_id, sealed_credential_key)
       SELECT tenant_id, $2 FROM tenants WHERE tenant_id = $1 AND status = 'active'
         AND NOT EXISTS (SELECT 1 FROM retired_workspaces r WHERE r.tenant_id = $1)
       ON CONFLICT (tenant_id) DO UPDATE SET enabled = true, updated_at = now()
       RETURNING tenant_id`,
      [tenant, seal(randomBytes(32).toString("hex"))]
    );
    return rows.rows.length > 0;
  });
}

/**
 * Gives a saved tenant its embedded Executor credential key when it has none,
 * whatever its status, so restoring a suspended workspace finds its backend
 * ready. Never replaces an existing key, which would orphan every credential
 * sealed under it, and never re-enables a row an operator disabled. Answers
 * whether a row was created.
 */
export async function seedExecutorV2Key(tenantId: string): Promise<boolean> {
  const tenant = assertTenantId(tenantId);
  const rows = await controlPlaneQuery<{ tenant_id: string }>(
    `INSERT INTO tenant_executor_v2 (tenant_id, sealed_credential_key, enabled)
     SELECT tenant_id, $2, true FROM tenants WHERE tenant_id = $1
     ON CONFLICT (tenant_id) DO NOTHING
     RETURNING tenant_id`,
    [tenant, seal(randomBytes(32).toString("hex"))]
  );
  return rows.length > 0;
}

/** Disables a workspace's embedded executor. The retained key still opens credentials sealed under it. */
export async function disableExecutorV2(tenantId: string): Promise<boolean> {
  const tenant = assertTenantId(tenantId);
  return withControlPlaneTransaction(async (client) => {
    const locked = await client.query("SELECT tenant_id FROM tenants WHERE tenant_id=$1 FOR UPDATE", [tenant]);
    if (!locked.rows.length) return false;
    const rows = await client.query<{ tenant_id: string }>(
      `UPDATE tenant_executor_v2 SET enabled = false, updated_at = now() WHERE tenant_id = $1
       RETURNING tenant_id`,
      [tenant]
    );
    return rows.rows.length > 0;
  });
}

/** Whether a tenant is on the embedded Executor, as a console or an operator may see it. */
export async function executorBackend(tenantId: string): Promise<"v1" | "v2"> {
  return (await executorV2CredentialKey(tenantId)) === null ? "v1" : "v2";
}

/**
 * The embedded Executor's credential key for a tenant the turn is pinned to, opened,
 * for trusted runtime code only. Null unless the tenant is active, not retired, and on v2.
 */
export async function executorV2CredentialKey(tenantId: string): Promise<string | null> {
  // One plugin call opens the executor for preflight and again for execution,
  // and each open asked the control plane for the same sealed key. Within one
  // request scope the row is read once; any control-plane write clears it.
  const id = assertTenantId(tenantId);
  return scopedRead(`executorV2CredentialKey:${id}`, async () => {
    const rows = await controlPlaneQuery<{ sealed_credential_key: string }>(
      `SELECT v.sealed_credential_key
         FROM tenant_executor_v2 v
         JOIN tenants t ON t.tenant_id = v.tenant_id AND t.status = 'active'
        WHERE v.tenant_id = $1 AND v.enabled
          AND NOT EXISTS (SELECT 1 FROM retired_workspaces r WHERE r.tenant_id = v.tenant_id)`,
      [id]
    );
    const row = rows[0];
    return row === undefined ? null : open(row.sealed_credential_key);
  }, { freshMs: STATUS_READ_FRESH_MS, source: "control" });
}

const PROVIDER_ID = /^[a-z][a-z0-9_-]{0,31}$/;

/**
 * Provider ids name a personal model account, and the id is what the credential
 * is keyed by, so a caller-supplied string that does not look like one is
 * refused rather than stored: a row under `../github` belongs to nobody and
 * would never be found again.
 */
export function assertProviderId(provider: string): string {
  if (!PROVIDER_ID.test(provider)) throw new Error("provider must be a lowercase slug.");
  return provider;
}

export async function listBindings(
  tenantId: string
): Promise<{ channel: string; externalId: string; displayName?: string }[]> {
  const rows = await controlPlaneQuery<{ channel: string; external_id: string; display_name: string | null }>(
    "SELECT channel, external_id, display_name FROM channel_bindings WHERE tenant_id = $1 AND channel = ANY($2::text[]) ORDER BY channel, external_id",
    [tenantId, CHANNEL_NAMES]
  );
  return rows.map((row) => ({
    channel: row.channel,
    externalId: row.external_id,
    ...(row.display_name ? { displayName: row.display_name } : {})
  }));
}

/** Saves public provider identity metadata without changing who owns the binding. */
export async function setChannelBindingDisplayName(
  channel: ChannelName,
  externalId: string,
  tenantId: string,
  displayName: string
): Promise<boolean> {
  const rows = await controlPlaneQuery<{ external_id: string }>(
    `UPDATE channel_bindings
        SET display_name = $4
      WHERE channel = $1 AND external_id = $2 AND tenant_id = $3
      RETURNING external_id`,
    [assertChannelName(channel), externalId.trim().toLowerCase(), assertTenantId(tenantId), displayName.trim()]
  );
  return rows.length > 0;
}

/** Runs `work` against the tenant's own database. Everything inside sees only that tenant. */
export function withTenant<T>(tenant: Tenant, work: () => Promise<T>): Promise<T> {
  return withTenantDatabase(tenant.postgresUrl, work);
}

/**
 * Closes this process's connections to one tenant's database. A background
 * sweep that visits every tenant calls this after each one, so it holds at
 * most one tenant's connections at a time instead of one pool per tenant.
 * Idle connections would otherwise outlive the sweep: a serverless instance is
 * frozen between invocations, so its idle timers never fire and every pool it
 * opened stays counted against the server's connection limit.
 */
export async function releaseTenant(tenant: Pick<Tenant, "postgresUrl">): Promise<void> {
  try {
    await closeMemoryDatabase(tenant.postgresUrl);
  } catch {
    // A pool that fails to end still stops accepting work; nothing more to release.
  }
}

export type ModelConnectionStatus =
  | "pending"
  | "active"
  | "reauthentication_required"
  | "rate_limited"
  | "revoking"
  | "disconnected"
  | "failed";

export type ModelConnectionServiceTier = "managed_pattystack" | "linked_codex";
export type ModelConnectionAdapter = "pattystack_legacy" | "codex_account";

export interface ModelConnection {
  tenantId: string;
  provider: string;
  externalConnectionId: string | null;
  status: ModelConnectionStatus;
  planType: string | null;
  connectedByPrincipal: string;
  connectedAt: Date;
  updatedAt: Date;
  stateCreatedAt: Date | null;
  lastErrorCode: string | null;
  attemptNumber: number;
  serviceTier: ModelConnectionServiceTier;
  adapter: ModelConnectionAdapter;
}

export interface ModelConnectionState {
  state: string;
  tenantId: string;
  principalId: string;
  provider: string;
  expiresAt: Date;
  usedAt: Date | null;
  externalLoginId: string | null;
  attemptNumber: number;
}

interface ModelConnectionRow extends QueryResultRow {
  tenant_id: string;
  provider: string;
  external_connection_id: string | null;
  status: string;
  plan_type: string | null;
  connected_by_principal: string;
  connected_at: Date;
  updated_at: Date;
  state_created_at: Date | null;
  last_error_code: string | null;
  attempt_number: number;
  service_tier: string;
  adapter: string;
}

function toModelConnection(row: ModelConnectionRow): ModelConnection {
  return {
    tenantId: row.tenant_id,
    provider: row.provider,
    externalConnectionId: row.external_connection_id,
    status: row.status as ModelConnectionStatus,
    planType: row.plan_type,
    connectedByPrincipal: row.connected_by_principal,
    connectedAt: row.connected_at,
    updatedAt: row.updated_at,
    stateCreatedAt: row.state_created_at,
    lastErrorCode: row.last_error_code,
    attemptNumber: row.attempt_number,
    serviceTier: row.service_tier as ModelConnectionServiceTier,
    adapter: row.adapter as ModelConnectionAdapter
  };
}

export class StaleModelConnectionError extends Error {
  constructor() {
    super("a newer model connection attempt is already in progress or completed");
  }
}

export async function saveModelConnection(
  connection: Omit<ModelConnection, "connectedAt" | "updatedAt" | "attemptNumber" | "serviceTier" | "adapter"> & {
    attemptNumber?: number;
    serviceTier?: ModelConnectionServiceTier;
  },
  client?: PoolClient
): Promise<ModelConnection> {
  const stateCreatedAt = connection.stateCreatedAt ?? null;
  const providedAttempt = connection.attemptNumber;
  const useProvidedAttempt = providedAttempt !== undefined;
  const serviceTier = connection.serviceTier ?? "linked_codex";
  const attemptColumn = useProvidedAttempt ? ", attempt_number" : "";
  const attemptValue = useProvidedAttempt ? ", $10" : "";
  const attemptSet = useProvidedAttempt
    ? "attempt_number = EXCLUDED.attempt_number"
    : "attempt_number = tenant_model_connections.attempt_number + 1";
  const where = useProvidedAttempt
    ? `WHERE EXCLUDED.state_created_at IS NOT NULL
         AND (EXCLUDED.state_created_at, EXCLUDED.attempt_number) >= (COALESCE(tenant_model_connections.state_created_at, '1970-01-01'::timestamptz), tenant_model_connections.attempt_number)`
    : `WHERE EXCLUDED.state_created_at IS NOT NULL
         AND (EXCLUDED.state_created_at, tenant_model_connections.attempt_number + 1) > (COALESCE(tenant_model_connections.state_created_at, '1970-01-01'::timestamptz), tenant_model_connections.attempt_number)`;
  const params: (string | Date | null | number)[] = [
    assertTenantId(connection.tenantId),
    connection.provider,
    connection.externalConnectionId,
    connection.status,
    connection.planType,
    connection.connectedByPrincipal,
    connection.lastErrorCode,
    stateCreatedAt,
    serviceTier
  ];
  if (useProvidedAttempt) {
    params.push(providedAttempt);
  }
  const rows = await controlPlaneQueryWithClient<ModelConnectionRow>(
    client,
    `INSERT INTO tenant_model_connections
       (tenant_id, provider, external_connection_id, status, plan_type, connected_by_principal, last_error_code, state_created_at, service_tier, adapter${attemptColumn})
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'codex_account'${attemptValue})
     ON CONFLICT (tenant_id, connected_by_principal, provider) DO UPDATE
       SET external_connection_id = EXCLUDED.external_connection_id,
           status = EXCLUDED.status,
           plan_type = EXCLUDED.plan_type,
           connected_by_principal = EXCLUDED.connected_by_principal,
           updated_at = now(),
           last_error_code = EXCLUDED.last_error_code,
           state_created_at = EXCLUDED.state_created_at,
           service_tier = EXCLUDED.service_tier,
           adapter = EXCLUDED.adapter,
           ${attemptSet}
     ${where}
     RETURNING *`,
    params
  );
  if (!rows[0]) throw new StaleModelConnectionError();
  return toModelConnection(rows[0]);
}

export async function replaceModelConnectionAndQueueRevocation(
  connection: Omit<ModelConnection, "connectedAt" | "updatedAt" | "attemptNumber" | "serviceTier" | "adapter"> & {
    attemptNumber?: number;
    serviceTier?: ModelConnectionServiceTier;
  },
  revocation: { token: string; tenantId: string; principalId: string; state: string; result: string } | null
): Promise<ModelConnection> {
  const db = await controlPlaneDb();
  const client = await db.connect();
  try {
    await beginTransaction(client, DEFAULT_TRANSACTION_SETTINGS);
    const saved = await saveModelConnection(connection, client);
    if (revocation !== null) {
      await queueModelConnectionRevocation(
        revocation.token,
        revocation.tenantId,
        revocation.principalId,
        revocation.state,
        revocation.result,
        client
      );
    }
    await client.query("COMMIT");
    return saved;
  } catch (cause) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw cause;
  } finally {
    client.release();
  }
}

export async function getModelConnection(
  tenantId: string,
  principalId: string,
  provider: string
): Promise<ModelConnection | null> {
  const checkedTenantId = assertTenantId(tenantId);
  const rows = await scopedRead(`getModelConnection:${checkedTenantId}:${principalId}:${provider}`, () => controlPlaneQuery<ModelConnectionRow>(
    "SELECT * FROM tenant_model_connections WHERE tenant_id = $1 AND connected_by_principal = $2 AND provider = $3",
    [checkedTenantId, principalId, provider]
  ), { source: "control" });
  return rows[0] ? toModelConnection(rows[0]) : null;
}

export async function updateModelConnectionStatus(
  tenantId: string,
  principalId: string,
  provider: string,
  status: ModelConnectionStatus,
  lastErrorCode?: string | null,
  expectedStateCreatedAt?: Date | null,
  advanceVersion = false,
  expectedAttemptNumber?: number,
  expectedExternalConnectionId?: string | null
): Promise<boolean> {
  const args: (string | Date | null | number)[] = [assertTenantId(tenantId), principalId, provider, status, lastErrorCode ?? null];
  let where = "WHERE tenant_id = $1 AND connected_by_principal = $2 AND provider = $3";
  if (expectedStateCreatedAt !== undefined) {
    args.push(expectedStateCreatedAt);
    // PostgreSQL retains microseconds while the pg driver maps timestamps to
    // JavaScript Dates with millisecond precision. Compare the representable
    // precision so a row returned from a preceding guarded update remains
    // eligible for the next transition.
    where += ` AND date_trunc('milliseconds', state_created_at) IS NOT DISTINCT FROM date_trunc('milliseconds', $${args.length}::timestamptz)`;
  }
  if (expectedAttemptNumber !== undefined) {
    args.push(expectedAttemptNumber);
    where += ` AND attempt_number IS NOT DISTINCT FROM $${args.length}`;
  }
  if (expectedExternalConnectionId !== undefined) {
    args.push(expectedExternalConnectionId);
    where += ` AND external_connection_id IS NOT DISTINCT FROM $${args.length}`;
  }
  const versionSet = advanceVersion
    ? ", state_created_at = date_trunc('milliseconds', now()), attempt_number = tenant_model_connections.attempt_number + 1"
    : "";
  const rows = await controlPlaneQuery<ModelConnectionRow>(
    `UPDATE tenant_model_connections
        SET status = $4, last_error_code = $5, updated_at = now()${versionSet}
      ${where}
      RETURNING *`,
    args
  );
  return rows.length > 0;
}

export async function deleteModelConnection(
  tenantId: string,
  principalId: string,
  provider: string
): Promise<void> {
  await controlPlaneQuery(
    "DELETE FROM tenant_model_connections WHERE tenant_id = $1 AND connected_by_principal = $2 AND provider = $3",
    [assertTenantId(tenantId), principalId, provider]
  );
}

export async function prepareModelConnectionConnect(
  tenantId: string,
  principalId: string,
  provider: string,
  expectedStateCreatedAt: Date | null,
  expectedAttemptNumber: number,
  expectedExternalConnectionId: string | null
): Promise<ModelConnection | null> {
  const rows = await controlPlaneQuery<ModelConnectionRow>(
    `UPDATE tenant_model_connections
        SET status = 'pending',
            external_connection_id = CASE
              WHEN adapter = 'pattystack_legacy' THEN NULL
              ELSE external_connection_id
            END,
            plan_type = CASE
              WHEN adapter = 'pattystack_legacy' THEN NULL
              ELSE plan_type
            END,
            last_error_code = null,
            adapter = 'codex_account',
            updated_at = now(),
            state_created_at = date_trunc('milliseconds', now()),
            attempt_number = tenant_model_connections.attempt_number + 1
      WHERE tenant_id = $1 AND connected_by_principal = $2 AND provider = $3
        AND date_trunc('milliseconds', state_created_at) IS NOT DISTINCT FROM date_trunc('milliseconds', $4::timestamptz)
        AND attempt_number IS NOT DISTINCT FROM $5
        AND external_connection_id IS NOT DISTINCT FROM $6
      RETURNING *`,
    [assertTenantId(tenantId), principalId, provider, expectedStateCreatedAt, expectedAttemptNumber, expectedExternalConnectionId]
  );
  return rows[0] ? toModelConnection(rows[0]) : null;
}

export async function prepareModelConnectionDisconnect(
  tenantId: string,
  principalId: string,
  provider: string,
  expectedStateCreatedAt: Date | null,
  expectedAttemptNumber: number,
  expectedExternalConnectionId: string | null
): Promise<ModelConnection | null> {
  const rows = await controlPlaneQuery<ModelConnectionRow>(
    `UPDATE tenant_model_connections
        SET status = 'revoking',
            last_error_code = 'tenant_disconnecting',
            updated_at = now(),
            state_created_at = date_trunc('milliseconds', now()),
            attempt_number = tenant_model_connections.attempt_number + 1
      WHERE tenant_id = $1 AND connected_by_principal = $2 AND provider = $3
        AND date_trunc('milliseconds', state_created_at) IS NOT DISTINCT FROM date_trunc('milliseconds', $4::timestamptz)
        AND attempt_number IS NOT DISTINCT FROM $5
        AND external_connection_id IS NOT DISTINCT FROM $6
      RETURNING *`,
    [assertTenantId(tenantId), principalId, provider, expectedStateCreatedAt, expectedAttemptNumber, expectedExternalConnectionId]
  );
  return rows[0] ? toModelConnection(rows[0]) : null;
}

export async function finalizeModelConnectionDisconnect(
  tenantId: string,
  principalId: string,
  provider: string,
  expectedStateCreatedAt: Date | null,
  expectedAttemptNumber: number,
  expectedExternalConnectionId: string | null
): Promise<ModelConnection | null> {
  const rows = await controlPlaneQuery<ModelConnectionRow>(
    `UPDATE tenant_model_connections
        SET status = 'disconnected',
            external_connection_id = null,
            plan_type = null,
            last_error_code = 'tenant_disconnected',
            updated_at = now(),
            state_created_at = date_trunc('milliseconds', now()),
            attempt_number = tenant_model_connections.attempt_number + 1
      WHERE tenant_id = $1 AND connected_by_principal = $2 AND provider = $3
        AND date_trunc('milliseconds', state_created_at) IS NOT DISTINCT FROM date_trunc('milliseconds', $4::timestamptz)
        AND attempt_number IS NOT DISTINCT FROM $5
        AND external_connection_id IS NOT DISTINCT FROM $6
      RETURNING *`,
    [assertTenantId(tenantId), principalId, provider, expectedStateCreatedAt, expectedAttemptNumber, expectedExternalConnectionId]
  );
  return rows[0] ? toModelConnection(rows[0]) : null;
}

export async function createModelConnectionState(
  state: string,
  tenantId: string,
  principalId: string,
  provider: string,
  expiresAt: Date,
  createdAt: Date,
  attemptNumber: number
): Promise<void> {
  await controlPlaneQuery(
    `INSERT INTO tenant_model_connection_states (state, tenant_id, principal_id, provider, expires_at, created_at, attempt_number)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [state, assertTenantId(tenantId), principalId, provider, expiresAt, createdAt, attemptNumber]
  );
}

export async function setModelConnectionStateExternalLoginId(
  state: string,
  externalLoginId: string
): Promise<boolean> {
  const rows = await controlPlaneQuery<{ state: string }>(
    `UPDATE tenant_model_connection_states
        SET external_login_id = $2
      WHERE state = $1 AND used_at IS NULL AND expires_at > now()
      RETURNING state`,
    [state, externalLoginId]
  );
  return rows.length > 0;
}

export async function claimModelConnectionState(
  state: string
): Promise<{ tenantId: string; principalId: string; provider: string; createdAt: Date; attemptNumber: number } | null> {
  const rows = await controlPlaneQuery<{
    tenant_id: string;
    principal_id: string;
    provider: string;
    created_at: Date;
    attempt_number: number;
  }>(
    `UPDATE tenant_model_connection_states s
        SET used_at = now(),
            claimed = true,
            claimed_at = now()
      WHERE s.state = $1
        AND s.used_at IS NULL
        AND s.expires_at > now()
        AND NOT EXISTS (
          SELECT 1 FROM tenant_model_connection_states n
           WHERE n.tenant_id = s.tenant_id
             AND n.principal_id = s.principal_id
             AND n.provider = s.provider
             AND n.expires_at > now()
             AND (n.created_at, n.attempt_number) > (s.created_at, s.attempt_number)
        )
        RETURNING s.tenant_id, s.principal_id, s.provider, s.created_at, s.attempt_number`,
    [state]
  );
  return rows[0]
    ? {
        tenantId: rows[0].tenant_id,
        principalId: rows[0].principal_id,
        provider: rows[0].provider,
        createdAt: rows[0].created_at,
        attemptNumber: rows[0].attempt_number
      }
    : null;
}

export async function getModelConnectionState(
  state: string
): Promise<{
  tenantId: string;
  principalId: string;
  provider: string;
  createdAt: Date;
  attemptNumber: number;
  usedAt: Date | null;
  claimed: boolean;
  claimedAt: Date | null;
  expiresAt: Date;
  externalLoginId: string | null;
} | null> {
  const rows = await controlPlaneQuery<{
    tenant_id: string;
    principal_id: string;
    provider: string;
    created_at: Date;
    attempt_number: number;
    used_at: Date | null;
    claimed: boolean;
    claimed_at: Date | null;
    expires_at: Date;
    external_login_id: string | null;
  }>("SELECT * FROM tenant_model_connection_states WHERE state = $1", [state]);
  if (!rows[0]) return null;
  return {
    tenantId: rows[0].tenant_id,
    principalId: rows[0].principal_id,
    provider: rows[0].provider,
    createdAt: rows[0].created_at,
    attemptNumber: rows[0].attempt_number,
    usedAt: rows[0].used_at,
    claimed: rows[0].claimed,
    claimedAt: rows[0].claimed_at,
    expiresAt: rows[0].expires_at,
    externalLoginId: rows[0].external_login_id
  };
}

export async function markModelConnectionStateUsed(state: string): Promise<void> {
  await controlPlaneQuery("UPDATE tenant_model_connection_states SET used_at = now() WHERE state = $1 AND used_at IS NULL", [state]);
}

export async function listUnusedModelConnectionStates(
  tenantId: string,
  provider: string,
  principalId: string
): Promise<{ state: string; createdAt: Date; attemptNumber: number; externalLoginId: string | null }[]> {
  const rows = await controlPlaneQuery<{
    state: string;
    created_at: Date;
    attempt_number: number;
    external_login_id: string | null;
  }>(
    `SELECT state, created_at, attempt_number, external_login_id
       FROM tenant_model_connection_states
      WHERE tenant_id = $1 AND provider = $2 AND principal_id = $3 AND used_at IS NULL AND expires_at > now()`,
    [assertTenantId(tenantId), provider, principalId]
  );
  return rows.map((r) => ({
    state: r.state,
    createdAt: r.created_at,
    attemptNumber: r.attempt_number,
    externalLoginId: r.external_login_id
  }));
}

export async function queueModelConnectionRevocation(
  token: string,
  tenantId: string,
  principalId: string,
  state: string,
  result: string,
  client?: PoolClient
): Promise<void> {
  await controlPlaneQueryWithClient(
    client,
    `INSERT INTO tenant_model_connection_revocations (token, tenant_id, principal_id, state, result, adapter)
     VALUES ($1, $2, $3, $4, $5, 'codex_account')`,
    [token, assertTenantId(tenantId), principalId, state, result]
  );
}

export async function getModelConnectionRevocation(
  token: string,
  tenantId: string
): Promise<{ tenantId: string; principalId: string; state: string; result: string; adapter: ModelConnectionAdapter; completedAt: Date | null; failedAt: Date | null; lastError: string | null } | null> {
  const rows = await controlPlaneQuery<{
    tenant_id: string;
    principal_id: string;
    state: string;
    result: string;
    adapter: string;
    completed_at: Date | null;
    failed_at: Date | null;
    last_error: string | null;
  }>("SELECT * FROM tenant_model_connection_revocations WHERE token = $1 AND tenant_id = $2", [token, assertTenantId(tenantId)]);
  if (!rows[0]) return null;
  return {
    tenantId: rows[0].tenant_id,
    principalId: rows[0].principal_id,
    state: rows[0].state,
    result: rows[0].result,
    adapter: rows[0].adapter as ModelConnectionAdapter,
    completedAt: rows[0].completed_at,
    failedAt: rows[0].failed_at,
    lastError: rows[0].last_error
  };
}

export async function markModelConnectionRevocationCompleted(
  token: string,
  tenantId: string
): Promise<void> {
  await controlPlaneQuery(
    "UPDATE tenant_model_connection_revocations SET completed_at = now(), failed_at = null, last_error = null WHERE token = $1 AND tenant_id = $2",
    [token, assertTenantId(tenantId)]
  );
}

export async function markModelConnectionRevocationFailed(
  token: string,
  tenantId: string,
  lastError: string
): Promise<void> {
  await controlPlaneQuery(
    "UPDATE tenant_model_connection_revocations SET failed_at = now(), last_error = $3 WHERE token = $1 AND tenant_id = $2",
    [token, assertTenantId(tenantId), lastError]
  );
}

export async function getPendingModelConnectionRevocation(
  tenantId: string,
  principalId: string
): Promise<string | null> {
  const rows = await controlPlaneQuery<{ token: string }>(
    `SELECT token
       FROM tenant_model_connection_revocations
      WHERE tenant_id = $1
        AND principal_id = $2
        AND completed_at IS NULL
      ORDER BY created_at ASC
      LIMIT 1`,
    [assertTenantId(tenantId), principalId]
  );
  return rows[0]?.token ?? null;
}

export type UserModelConnectionStatus = ModelConnectionStatus | "replacing";

export interface UserModelConnection {
  principalId: string;
  provider: string;
  status: UserModelConnectionStatus;
  generation: number;
  outcomeVersion: number;
  secretLocator: string | null;
  planType: string | null;
  accountLabel: string | null;
  lastErrorCode: string | null;
  /** The plan limits the provider last reported for this credential generation, if any. */
  usage: UserModelUsage | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface UserModelUsageLimit {
  label: string;
  remainingPercent: number;
  resetsAt: string | null;
}

export interface UserModelUsage {
  limits: UserModelUsageLimit[];
  observedAt: string;
}

export interface UserModelCredential {
  credential: string;
  revision: number;
}

export interface UserModelConnectionAttempt {
  attemptId: string;
  principalId: string;
  provider: string;
  generation: number;
  status: string;
  outcomeVersion: number;
  expiresAt: Date;
  challengeUrl: string | null;
  userCode: string | null;
  leaseToken: string | null;
  leaseExpiresAt: Date | null;
  lastErrorCode: string | null;
}

export interface UserModelConnectionRevocation {
  revocationId: string;
  principalId: string;
  provider: string;
  generation: number;
  secretLocator: string | null;
  reasonCode: string;
  status: string;
  leaseToken: string | null;
  leaseExpiresAt: Date | null;
  attemptCount: number;
  lastErrorCode: string | null;
  completedAt: Date | null;
}

export async function putUserModelCredential(input: {
  principalId: string; provider: string; generation: number; locator: string; credential: string;
}): Promise<string> {
  const rows = await controlPlaneQuery<{ locator: string }>(
    `INSERT INTO user_model_credentials
       (principal_id,provider,generation,locator,sealed_credential)
     VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (principal_id,provider,generation) DO UPDATE SET
       updated_at=user_model_credentials.updated_at
       WHERE user_model_credentials.locator=EXCLUDED.locator
     RETURNING locator`,
    [requirePrincipalId(input.principalId),assertProviderId(input.provider),requireCredentialGeneration(input.generation),requireOpaqueLocator(input.locator),seal(input.credential)]
  );
  if (!rows[0]) throw new Error("user model credential generation locator changed");
  return rows[0].locator;
}

export async function getUserModelCredential(input: {
  principalId: string; provider: string; generation: number; locator: string;
}): Promise<UserModelCredential | null> {
  const rows = await controlPlaneQuery<{ sealed_credential: string; revision: string }>(
    `SELECT sealed_credential,revision FROM user_model_credentials
      WHERE principal_id=$1 AND provider=$2 AND generation=$3 AND locator=$4`,
    [requirePrincipalId(input.principalId),assertProviderId(input.provider),requireCredentialGeneration(input.generation),requireOpaqueLocator(input.locator)]
  );
  return rows[0] ? { credential: open(rows[0].sealed_credential), revision: Number(rows[0].revision) } : null;
}

/**
 * A provider that rotates its refresh token leaves the stored copy retired the
 * moment it is used, so a turn has to be able to write the rotation back. The
 * revision is a compare-and-set, so a worker holding an older read cannot
 * overwrite a newer rotation, and the generation must still be the connection's
 * live one, so a replaced or revoked generation cannot be resurrected.
 */
export async function rotateUserModelCredential(input: {
  principalId: string; provider: string; generation: number; locator: string;
  credential: string; expectedRevision: number;
}): Promise<number | null> {
  const rows = await controlPlaneQuery<{ revision: string }>(
    `UPDATE user_model_credentials credential
        SET sealed_credential=$5,revision=credential.revision+1,updated_at=now()
      WHERE credential.principal_id=$1 AND credential.provider=$2 AND credential.generation=$3
        AND credential.locator=$4 AND credential.revision=$6
        AND EXISTS (SELECT 1 FROM user_model_connections connection
                     WHERE connection.principal_id=$1 AND connection.provider=$2
                       AND connection.generation=$3 AND connection.secret_locator=$4)
      RETURNING revision`,
    [requirePrincipalId(input.principalId),assertProviderId(input.provider),requireCredentialGeneration(input.generation),requireOpaqueLocator(input.locator),seal(input.credential),requireCredentialRevision(input.expectedRevision)]
  );
  return rows[0] ? Number(rows[0].revision) : null;
}

export async function deleteUserModelCredential(input: {
  principalId: string; provider: string; generation: number; locator: string;
}): Promise<boolean> {
  const rows = await controlPlaneQuery<{ deleted: boolean }>(
    `WITH removed AS (
       DELETE FROM user_model_credentials
        WHERE principal_id=$1 AND provider=$2 AND generation=$3 AND locator=$4
        RETURNING 1
     ) SELECT EXISTS(SELECT 1 FROM removed) AS deleted`,
    [requirePrincipalId(input.principalId),assertProviderId(input.provider),requireCredentialGeneration(input.generation),requireOpaqueLocator(input.locator)]
  );
  return rows[0]?.deleted === true;
}

/**
 * One stored browser login: a site's cookie rows, or the profile database the
 * next computer starts its cookie store from.
 */
export { saveBrowserLogins, browserLogins, browserSiteLogins, browserSiteLoginsWithRevision, freshBrowserLoginLineages, replaceBrowserSiteLoginIfUnchanged, deleteBrowserLoginIfUnchanged } from "./browser-logins";
export type { BrowserLogin, BrowserLoginWithRevision } from "./browser-logins";

function requireCredentialGeneration(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) throw new Error("generation must be a positive integer");
  return value;
}

function requireCredentialRevision(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) throw new Error("revision must be a positive integer");
  return value;
}

function requirePrincipalId(value: string): string {
  const id = value.trim();
  if (!id || id.length > 255) throw new Error("principalId is required");
  return id;
}

function requireOpaqueLocator(value: string): string {
  const locator = value.trim();
  if (!locator || locator.length > 512) throw new Error("secretLocator is required");
  return locator;
}

function toUserModelConnection(row: any): UserModelConnection {
  return {
    principalId: row.principal_id, provider: row.provider, status: row.status,
    generation: Number(row.generation), outcomeVersion: Number(row.outcome_version),
    secretLocator: row.secret_locator, planType: row.plan_type, accountLabel: row.account_label,
    lastErrorCode: row.last_error_code, usage: toUserModelUsage(row.usage_snapshot),
    createdAt: row.created_at, updatedAt: row.updated_at
  };
}

function toUserModelUsage(value: unknown): UserModelUsage | null {
  if (typeof value !== "object" || value === null) return null;
  const { limits, observedAt } = value as { limits?: unknown; observedAt?: unknown };
  if (!Array.isArray(limits) || typeof observedAt !== "string" || !Number.isFinite(Date.parse(observedAt))) return null;
  return {
    observedAt,
    limits: limits.flatMap((limit) => {
      const { label, remainingPercent, resetsAt } = (limit ?? {}) as Record<string, unknown>;
      if (typeof label !== "string" || typeof remainingPercent !== "number" || !Number.isFinite(remainingPercent)) return [];
      return [{ label, remainingPercent: Math.max(0, Math.min(100, Math.round(remainingPercent))), resetsAt: typeof resetsAt === "string" ? resetsAt : null }];
    })
  };
}

function toUserAttempt(row: any): UserModelConnectionAttempt {
  return {
    attemptId: row.attempt_id, principalId: row.principal_id, provider: row.provider,
    generation: Number(row.generation), status: row.status, outcomeVersion: Number(row.outcome_version),
    expiresAt: row.expires_at, challengeUrl: row.challenge_url, userCode: row.user_code,
    leaseToken: row.lease_token, leaseExpiresAt: row.lease_expires_at, lastErrorCode: row.last_error_code
  };
}

function toUserRevocation(row: any): UserModelConnectionRevocation {
  return {
    revocationId: row.revocation_id, principalId: row.principal_id, provider: row.provider,
    generation: Number(row.generation), secretLocator: row.secret_locator, reasonCode: row.reason_code,
    status: row.status, leaseToken: row.lease_token, leaseExpiresAt: row.lease_expires_at,
    attemptCount: row.attempt_count, lastErrorCode: row.last_error_code, completedAt: row.completed_at
  };
}

export async function getUserModelConnection(principalId: string, provider: string): Promise<UserModelConnection | null> {
  const checkedPrincipalId = requirePrincipalId(principalId);
  const checkedProvider = assertProviderId(provider);
  // A turn asks for the Codex, Claude and API key connections one at a time,
  // and the capability block asks again. One read of every provider for the
  // principal answers all of them within the invocation; a person has one
  // row per provider, so it stays a handful of rows.
  const rows = await scopedRead(`getUserModelConnections:${checkedPrincipalId}`, () => controlPlaneQuery<any>(
    "SELECT * FROM user_model_connections WHERE principal_id=$1",
    [checkedPrincipalId]
  ), { source: "control" });
  const row = rows.find((candidate) => candidate.provider === checkedProvider);
  return row ? toUserModelConnection(row) : null;
}

/** One provider's connections for many principals in a single query; absent principals are omitted. */
export async function listUserModelConnections(principalIds: readonly string[], provider: string): Promise<UserModelConnection[]> {
  const ids = [...new Set(principalIds.map(requirePrincipalId))];
  const providerId = assertProviderId(provider);
  if (ids.length === 0) return [];
  const rows = await controlPlaneQuery<any>(
    "SELECT * FROM user_model_connections WHERE provider=$1 AND principal_id = ANY($2::text[])",
    [providerId, ids]
  );
  return rows.map(toUserModelConnection);
}

/**
 * Providers whose subscriptions a person can connect more than once. The first
 * account keeps the bare provider id, so connections made before accounts were
 * plural stay where they were; each further account is its own row under
 * `<provider>-<suffix>`, which gives it its own generation, credential and
 * revocation history without any change to how those are fenced.
 */
export const MULTI_ACCOUNT_MODEL_PROVIDERS = ["codex", "claude"] as const;
export type MultiAccountModelProvider = typeof MULTI_ACCOUNT_MODEL_PROVIDERS[number];

/** The provider a stored account key belongs to: `codex-1a2b3c4d` is a Codex account. */
export function modelAccountProvider(accountKey: string): string {
  for (const provider of MULTI_ACCOUNT_MODEL_PROVIDERS) {
    if (isModelAccountKey(provider, accountKey)) return provider;
  }
  return accountKey;
}

export function isModelAccountKey(provider: MultiAccountModelProvider, accountKey: unknown): accountKey is string {
  return typeof accountKey === "string"
    && (accountKey === provider || new RegExp(`^${provider}-[a-z0-9]{8}$`).test(accountKey));
}

export function newModelAccountKey(provider: MultiAccountModelProvider): string {
  return `${provider}-${randomBytes(4).toString("hex")}`;
}

/** Every account this person has ever connected for one provider, oldest first. */
export async function listUserModelAccounts(principalId: string, provider: MultiAccountModelProvider): Promise<UserModelConnection[]> {
  const checkedPrincipalId = requirePrincipalId(principalId);
  const rows = await scopedRead(`getUserModelConnections:${checkedPrincipalId}`, () => controlPlaneQuery<any>(
    "SELECT * FROM user_model_connections WHERE principal_id=$1",
    [checkedPrincipalId]
  ), { source: "control" });
  return rows
    .filter((row) => isModelAccountKey(provider, row.provider))
    .map(toUserModelConnection)
    .sort((a, b) => a.provider === provider ? -1 : b.provider === provider ? 1 : a.createdAt.getTime() - b.createdAt.getTime());
}

function holdsModelAccount(connection: UserModelConnection): boolean {
  return connection.secretLocator !== null && connection.status !== "disconnected" && connection.status !== "revoking";
}

function servesModelAccount(connection: UserModelConnection): boolean {
  return connection.secretLocator !== null && (connection.status === "active" || connection.status === "replacing");
}

/**
 * The account a turn spends: the one the person picked, or with no pick their
 * first account (the bare provider key). That account is returned in whatever
 * state it is in, including limited, needing a new sign-in, or disconnected,
 * and never swapped for another account, so a person always knows which
 * subscription Puffle spends and hears when it stops working.
 */
export async function resolveUserModelAccount(
  principalId: string,
  provider: MultiAccountModelProvider,
  preferredAccountKey: string | null | undefined
): Promise<UserModelConnection | null> {
  const accounts = await listUserModelAccounts(principalId, provider);
  if (preferredAccountKey) return accounts.find((account) => account.provider === preferredAccountKey) ?? null;
  return accounts.find((account) => account.provider === provider)
    ?? accounts.find(servesModelAccount)
    ?? accounts.find(holdsModelAccount)
    ?? null;
}

/**
 * Whichever of a person's accounts can serve right now, for questions about
 * the person rather than a turn: "is any Claude connected?", or a default when
 * someone first picks a teammate. Never use it to choose what a turn spends.
 */
export async function firstServingModelAccount(
  principalId: string,
  provider: MultiAccountModelProvider
): Promise<UserModelConnection | null> {
  const accounts = await listUserModelAccounts(principalId, provider);
  return accounts.find(servesModelAccount)
    ?? accounts.find(holdsModelAccount)
    ?? accounts.find((account) => account.provider === provider)
    ?? null;
}

export async function getCurrentUserModelConnectionAttempt(
  principalId: string,
  provider: string
): Promise<UserModelConnectionAttempt | null> {
  const rows = await controlPlaneQuery<any>(
    `SELECT * FROM user_model_connection_attempts
     WHERE principal_id=$1 AND provider=$2
     ORDER BY generation DESC LIMIT 1`,
    [requirePrincipalId(principalId), assertProviderId(provider)]
  );
  return rows[0] ? toUserAttempt(rows[0]) : null;
}

/** The newest sign-in attempt across all of this person's accounts for one provider. */
export async function getCurrentUserModelAccountAttempt(
  principalId: string,
  provider: MultiAccountModelProvider
): Promise<UserModelConnectionAttempt | null> {
  const rows = await controlPlaneQuery<any>(
    `SELECT * FROM user_model_connection_attempts
     WHERE principal_id=$1 AND (provider=$2 OR provider ~ ('^' || $2 || '-[a-z0-9]{8}$'))
     ORDER BY created_at DESC LIMIT 1`,
    [requirePrincipalId(principalId), assertProviderId(provider)]
  );
  return rows[0] ? toUserAttempt(rows[0]) : null;
}

/** Cancels only the owner's current nonterminal generation and fences its worker immediately. */
export async function cancelUserModelConnectionAttempt(input: {
  principalId: string; provider: string; attemptId?: string;
}): Promise<UserModelConnectionAttempt | null> {
  const rows = await controlPlaneQuery<any>(
    `WITH candidate AS (
       SELECT attempt_id FROM user_model_connection_attempts
       WHERE principal_id=$1 AND provider=$2
         AND ($3::text IS NULL OR attempt_id=$3)
         AND status IN ('pending','running')
       ORDER BY generation DESC LIMIT 1 FOR UPDATE)
     UPDATE user_model_connection_attempts attempt
        SET status='cancelled', challenge_url=NULL, user_code=NULL,
            lease_token=NULL, lease_expires_at=NULL,
            last_error_code='codex_login_cancelled',
            outcome_version=outcome_version+1, updated_at=now()
       FROM candidate
      WHERE attempt.attempt_id=candidate.attempt_id
      RETURNING attempt.*`,
    [requirePrincipalId(input.principalId), assertProviderId(input.provider), input.attemptId ?? null]
  );
  if (!rows[0]) return null;
  await controlPlaneQuery(
    `UPDATE user_model_connections
        SET status=CASE WHEN secret_locator IS NULL THEN 'disconnected' ELSE 'active' END,
            last_error_code=CASE WHEN secret_locator IS NULL THEN 'codex_login_cancelled' ELSE last_error_code END,
            outcome_version=outcome_version+1, updated_at=now()
      WHERE principal_id=$1 AND provider=$2 AND status IN ('pending','replacing')`,
    [requirePrincipalId(input.principalId), assertProviderId(input.provider)]
  );
  return toUserAttempt(rows[0]);
}

/** Starts a new fenced generation. A healthy generation remains usable during replacement. */
export async function createUserModelConnectionAttempt(input: {
  attemptId: string; principalId: string; provider: string; expiresAt: Date;
}): Promise<UserModelConnectionAttempt> {
  const db = await controlPlaneDb();
  const client = await db.connect();
  try {
    await beginTransaction(client, DEFAULT_TRANSACTION_SETTINGS);
    const principalId = requirePrincipalId(input.principalId);
    const provider = assertProviderId(input.provider);
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [principalId]);
    const deleted = await client.query(
      "SELECT 1 FROM user_model_connection_deletions WHERE principal_id=$1",
      [principalId]
    );
    if (deleted.rowCount) throw new Error("principal has been deleted");
    const connection = await client.query<any>(
      `INSERT INTO user_model_connections (principal_id, provider, status)
       VALUES ($1,$2,'disconnected') ON CONFLICT (principal_id,provider) DO UPDATE SET updated_at=now()
       RETURNING *`, [principalId, provider]
    );
    const current = connection.rows[0]!;
    const priorAttempt = await client.query<{ generation: string }>(
      "SELECT generation FROM user_model_connection_attempts WHERE principal_id=$1 AND provider=$2 ORDER BY generation DESC LIMIT 1",
      [principalId, provider]
    );
    const generation = Math.max(Number(current.generation), Number(priorAttempt.rows[0]?.generation ?? 0)) + 1;
    const inserted = await client.query<any>(
      `INSERT INTO user_model_connection_attempts
         (attempt_id,principal_id,provider,generation,expires_at)
       VALUES ($1,$2,$3,$4,$5) ON CONFLICT (attempt_id) DO NOTHING RETURNING *`,
      [input.attemptId, principalId, provider, generation, input.expiresAt]
    );
    if (!inserted.rows[0]) {
      const existing = await client.query<any>("SELECT * FROM user_model_connection_attempts WHERE attempt_id=$1", [input.attemptId]);
      const row = existing.rows[0];
      if (!row || row.principal_id !== principalId || row.provider !== provider) throw new Error("attempt identity does not match");
      await client.query("COMMIT");
      return toUserAttempt(row);
    }
    await client.query(
      `UPDATE user_model_connections SET status=CASE WHEN secret_locator IS NULL THEN 'pending' ELSE 'replacing' END,
       outcome_version=outcome_version+1, updated_at=now() WHERE principal_id=$1 AND provider=$2`,
      [principalId, provider]
    );
    await client.query("COMMIT");
    return toUserAttempt(inserted.rows[0]);
  } catch (cause) { await client.query("ROLLBACK").catch(() => undefined); throw cause; }
  finally { client.release(); }
}

/**
 * An abandoned attempt has to reach a terminal state. A serverless worker can
 * lose its invocation mid ceremony, and without this sweep the attempt stays
 * nonterminal forever: the console keeps waiting for a challenge that will
 * never arrive, and the owner is left with a dialog that cannot be retried.
 */
export async function expireUserModelConnectionAttempts(principalId?: string): Promise<number> {
  const principal = principalId === undefined ? null : requirePrincipalId(principalId);
  const rows = await controlPlaneQuery<{ expired: number }>(
    `WITH expired AS (
       UPDATE user_model_connection_attempts SET status='timed_out',
         last_error_code=CASE WHEN user_code IS NULL THEN 'codex_login_timed_out' ELSE 'codex_login_worker_lost' END,
         challenge_url=NULL,user_code=NULL,lease_token=NULL,lease_expires_at=NULL,
         outcome_version=outcome_version+1,updated_at=now()
       WHERE status IN ('pending','running')
         AND ($1::text IS NULL OR principal_id=$1)
         AND (expires_at<=now()
              OR (user_code IS NOT NULL AND lease_expires_at IS NOT NULL AND lease_expires_at<=now()))
       RETURNING principal_id,provider,generation,last_error_code),
     cascaded AS (
       UPDATE user_model_connections connection
          SET status=CASE WHEN connection.secret_locator IS NULL THEN 'timed_out' ELSE 'active' END,
              last_error_code=CASE WHEN connection.secret_locator IS NULL
                THEN expired.last_error_code ELSE connection.last_error_code END,
              outcome_version=connection.outcome_version+1,updated_at=now()
         FROM expired
        WHERE connection.principal_id=expired.principal_id AND connection.provider=expired.provider
          AND connection.generation<expired.generation
        RETURNING connection.principal_id)
     SELECT count(*)::int AS expired FROM expired`, [principal]
  );
  return rows[0]?.expired ?? 0;
}

/**
 * A published challenge is never restarted. Starting a second device login for
 * the same attempt would issue a new code and silently invalidate the one the
 * owner is typing, which reads as a login that keeps failing for no reason.
 */
export async function claimUserModelConnectionAttempt(input: {
  workerId: string; leaseMs: number; principalId?: string;
}): Promise<UserModelConnectionAttempt | null> {
  const principal = input.principalId === undefined ? null : requirePrincipalId(input.principalId);
  const leaseToken = `${input.workerId}:${randomUUID()}`;
  const rows = await controlPlaneQuery<any>(
    `WITH candidate AS (
       SELECT attempt_id FROM user_model_connection_attempts
       WHERE status IN ('pending','running') AND expires_at>now() AND user_code IS NULL
         AND ($3::text IS NULL OR principal_id=$3)
         AND (lease_expires_at IS NULL OR lease_expires_at<=now())
       ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 1)
     UPDATE user_model_connection_attempts a SET status='running', lease_token=$1,
       lease_expires_at=now()+($2::bigint * interval '1 millisecond'), updated_at=now()
     FROM candidate WHERE a.attempt_id=candidate.attempt_id RETURNING a.*`,
    [leaseToken, input.leaseMs, principal]
  );
  return rows[0] ? toUserAttempt(rows[0]) : null;
}

export async function heartbeatUserModelConnectionAttempt(attemptId: string, leaseToken: string, leaseMs: number): Promise<boolean> {
  const rows = await controlPlaneQuery<any>(
    `UPDATE user_model_connection_attempts SET lease_expires_at=now()+($3::bigint * interval '1 millisecond'),updated_at=now()
     WHERE attempt_id=$1 AND lease_token=$2 AND status='running' AND lease_expires_at>now() RETURNING attempt_id`,
    [attemptId, leaseToken, leaseMs]
  );
  return rows.length === 1;
}

export async function publishUserModelConnectionChallenge(input: {
  attemptId: string; leaseToken: string; generation: number; challengeUrl: string; userCode: string;
}): Promise<boolean> {
  const rows = await controlPlaneQuery<any>(
    `UPDATE user_model_connection_attempts SET challenge_url=$4,user_code=$5,outcome_version=outcome_version+1,updated_at=now()
     WHERE attempt_id=$1 AND lease_token=$2 AND generation=$3 AND status='running' AND lease_expires_at>now() RETURNING attempt_id`,
    [input.attemptId, input.leaseToken, input.generation, input.challengeUrl, input.userCode]
  );
  return rows.length === 1;
}

/** Durably records a newly written secret before activation can become ambiguous. */
export async function stageUserModelConnectionSecret(input: {
  attemptId: string; leaseToken: string; generation: number; secretLocator: string;
}): Promise<string | null> {
  const rows = await controlPlaneQuery<{ secret_locator: string }>(
    `INSERT INTO user_model_connection_revocations
       (revocation_id,principal_id,provider,generation,secret_locator,reason_code,status)
     SELECT $5,principal_id,provider,generation,$4,'activation_provisional','provisional'
       FROM user_model_connection_attempts
      WHERE attempt_id=$1 AND lease_token=$2 AND generation=$3
        AND status='running' AND lease_expires_at>now()
     ON CONFLICT (principal_id,provider,generation,reason_code) DO UPDATE SET
       status='provisional',completed_at=NULL,last_error_code=NULL,
       lease_token=NULL,lease_expires_at=NULL,
       secret_locator=user_model_connection_revocations.secret_locator
       WHERE user_model_connection_revocations.status<>'running'
     RETURNING secret_locator`,
    [input.attemptId,input.leaseToken,input.generation,requireOpaqueLocator(input.secretLocator),randomUUID()]
  );
  return rows[0]?.secret_locator ?? null;
}

export async function completeUserModelConnectionAttempt(input: {
  attemptId: string; leaseToken: string; generation: number; secretLocator: string;
  planType?: string | null; accountLabel?: string | null;
}): Promise<UserModelConnection | null> {
  const db = await controlPlaneDb(); const client = await db.connect();
  try {
    await beginTransaction(client, DEFAULT_TRANSACTION_SETTINGS);
    const attempt = (await client.query<any>(
      `UPDATE user_model_connection_attempts SET status='completed',challenge_url=NULL,user_code=NULL,
       outcome_version=outcome_version+1,updated_at=now()
       WHERE attempt_id=$1 AND lease_token=$2 AND generation=$3 AND status='running' AND lease_expires_at>now()
       RETURNING *`, [input.attemptId,input.leaseToken,input.generation]
    )).rows[0];
    if (!attempt) { await client.query("COMMIT"); return null; }
    const previous = (await client.query<any>(
      "SELECT * FROM user_model_connections WHERE principal_id=$1 AND provider=$2 FOR UPDATE",
      [attempt.principal_id, attempt.provider]
    )).rows[0];
    if (!previous || Number(previous.generation) >= input.generation) {
      await client.query(
        `UPDATE user_model_connection_revocations SET status='completed',completed_at=now()
         WHERE principal_id=$1 AND provider=$2 AND generation=$3 AND reason_code='activation_provisional'`,
        [attempt.principal_id,attempt.provider,input.generation]
      );
      await client.query(
        `INSERT INTO user_model_connection_revocations
         (revocation_id,principal_id,provider,generation,secret_locator,reason_code)
         VALUES ($1,$2,$3,$4,$5,'orphan_completion')
         ON CONFLICT (principal_id,provider,generation,reason_code) DO NOTHING`,
        [randomUUID(),attempt.principal_id,attempt.provider,input.generation,requireOpaqueLocator(input.secretLocator)]
      );
      await client.query("COMMIT");
      return null;
    }
    const updated = (await client.query<any>(
      `UPDATE user_model_connections SET status='active',generation=$3,usage_snapshot=NULL,outcome_version=outcome_version+1,
       secret_locator=$4,plan_type=$5,account_label=$6,last_error_code=NULL,updated_at=now()
       WHERE principal_id=$1 AND provider=$2 AND generation<$3 RETURNING *`,
      [attempt.principal_id,attempt.provider,input.generation,requireOpaqueLocator(input.secretLocator),input.planType??null,input.accountLabel??null]
    )).rows[0];
    await client.query(
      `UPDATE user_model_connection_revocations SET status='completed',completed_at=now()
       WHERE principal_id=$1 AND provider=$2 AND generation=$3 AND reason_code='activation_provisional'`,
      [attempt.principal_id,attempt.provider,input.generation]
    );
    if (previous.secret_locator && Number(previous.generation)>0) {
      await client.query(
        `INSERT INTO user_model_connection_revocations
         (revocation_id,principal_id,provider,generation,secret_locator,reason_code)
         VALUES ($1,$2,$3,$4,$5,'replaced') ON CONFLICT (principal_id,provider,generation,reason_code) DO NOTHING`,
        [randomUUID(),attempt.principal_id,attempt.provider,previous.generation,previous.secret_locator]
      );
    }
    await client.query("COMMIT"); return updated ? toUserModelConnection(updated) : null;
  } catch (cause) { await client.query("ROLLBACK").catch(() => undefined); throw cause; }
  finally { client.release(); }
}

export async function updateUserModelConnectionHealth(input: {
  principalId: string; provider: string; expectedGeneration: number; status: UserModelConnectionStatus; lastErrorCode?: string | null;
}): Promise<boolean> {
  const rows = await controlPlaneQuery<any>(
    `UPDATE user_model_connections SET status=$4,last_error_code=$5,outcome_version=outcome_version+1,updated_at=now()
     WHERE principal_id=$1 AND provider=$2 AND generation=$3 RETURNING principal_id`,
    [requirePrincipalId(input.principalId),assertProviderId(input.provider),input.expectedGeneration,input.status,input.lastErrorCode??null]
  );
  return rows.length === 1;
}

/**
 * Keeps the latest plan limits a provider reported for one credential
 * generation. A replaced or disconnected credential never takes the reading,
 * and the row's updated_at stays the connection time.
 */
export async function recordUserModelUsage(input: {
  principalId: string; provider: string; expectedGeneration: number; usage: UserModelUsage;
}): Promise<boolean> {
  const usage = toUserModelUsage(input.usage);
  if (usage === null) return false;
  const rows = await controlPlaneQuery<any>(
    // A reading can cover only some windows, so the others keep their last value.
    `UPDATE user_model_connections SET usage_snapshot=jsonb_build_object(
       'observedAt', $4::jsonb->>'observedAt',
       'limits', (SELECT COALESCE(jsonb_agg(window_limit ORDER BY window_limit->>'label' <> '5 hour', window_limit->>'label'), '[]'::jsonb) FROM (
         SELECT value AS window_limit FROM jsonb_array_elements($4::jsonb->'limits')
         UNION ALL
         SELECT previous.value FROM jsonb_array_elements(COALESCE(usage_snapshot->'limits', '[]'::jsonb)) previous
         WHERE NOT EXISTS (SELECT 1 FROM jsonb_array_elements($4::jsonb->'limits') reported WHERE reported->>'label' = previous.value->>'label')
       ) windows))
     WHERE principal_id=$1 AND provider=$2 AND generation=$3 AND secret_locator IS NOT NULL
       AND (usage_snapshot IS NULL OR (usage_snapshot->>'observedAt')::timestamptz <= ($4::jsonb->>'observedAt')::timestamptz)
     RETURNING principal_id`,
    [requirePrincipalId(input.principalId), assertProviderId(input.provider), input.expectedGeneration, JSON.stringify(usage)]
  );
  return rows.length === 1;
}

/** Invalidates first, then leaves provider logout and secret deletion as durable work. */
export async function invalidateUserModelConnection(input: {
  principalId: string; provider: string; expectedGeneration?: number; reasonCode: string;
}): Promise<UserModelConnection | null> {
  const db=await controlPlaneDb(); const client=await db.connect();
  try {
    await beginTransaction(client, DEFAULT_TRANSACTION_SETTINGS);
    const args:any[]=[requirePrincipalId(input.principalId),assertProviderId(input.provider)];
    let generationClause="";
    if(input.expectedGeneration!==undefined){args.push(input.expectedGeneration);generationClause=` AND generation=$${args.length}`;}
    const previous=(await client.query<any>(`SELECT * FROM user_model_connections WHERE principal_id=$1 AND provider=$2${generationClause} FOR UPDATE`,args)).rows[0];
    if(!previous){await client.query("COMMIT");return null;}
    if(previous.secret_locator){
      await client.query(
        `INSERT INTO user_model_connection_revocations
         (revocation_id,principal_id,provider,generation,secret_locator,reason_code)
         VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(principal_id,provider,generation,reason_code) DO NOTHING`,
        [randomUUID(),previous.principal_id,previous.provider,previous.generation,previous.secret_locator,input.reasonCode]
      );
    }
    const updated=(await client.query<any>(
      `UPDATE user_model_connections SET status=$3,generation=generation+1,usage_snapshot=NULL,outcome_version=outcome_version+1,
       secret_locator=NULL,plan_type=NULL,account_label=NULL,last_error_code=$4,updated_at=now()
       WHERE principal_id=$1 AND provider=$2 RETURNING *`,
      [previous.principal_id,previous.provider,previous.secret_locator ? "revoking" : "disconnected",input.reasonCode]
    )).rows[0];
    await client.query(
      `UPDATE user_model_connection_attempts SET status='cancelled',challenge_url=NULL,user_code=NULL,
       lease_token=NULL,lease_expires_at=NULL,outcome_version=outcome_version+1,updated_at=now()
       WHERE principal_id=$1 AND provider=$2 AND status IN ('pending','running')`,[previous.principal_id,previous.provider]
    );
    await client.query("COMMIT");return toUserModelConnection(updated);
  }catch(cause){await client.query("ROLLBACK").catch(()=>undefined);throw cause;}finally{client.release();}
}

/**
 * Stores a member's own provider API key and activates the connection in one
 * transaction. Unlike the OAuth ceremony there is no attempt to fence: the
 * console has already verified the key with the provider, and saving it only
 * needs the sealed row, a fresh generation and a new locator committed
 * together. The superseded credential is deleted outright: forgetting our copy
 * is the entire revocation for an API key, and the old generation is recorded
 * only as a completed revocation so the audit trail still shows it was
 * replaced.
 */
export async function saveUserModelApiKey(input: {
  principalId: string; provider: string; credential: string; accountLabel?: string | null;
}): Promise<UserModelConnection> {
  return saveUserModelCredential(input);
}

export async function prepareUserModelCredential(input: {
  principalId: string; provider: string;
}): Promise<number> {
  const db = await controlPlaneDb(); const client = await db.connect();
  try {
    await beginTransaction(client, DEFAULT_TRANSACTION_SETTINGS);
    const principalId = requirePrincipalId(input.principalId);
    const provider = assertProviderId(input.provider);
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [principalId]);
    const deleted = await client.query("SELECT 1 FROM user_model_connection_deletions WHERE principal_id=$1", [principalId]);
    if (deleted.rowCount) throw new Error("principal has been deleted");
    const result = await client.query<{ generation: string }>(
      `INSERT INTO user_model_connections (principal_id,provider,status) VALUES ($1,$2,'disconnected')
       ON CONFLICT (principal_id,provider) DO UPDATE SET principal_id=EXCLUDED.principal_id RETURNING generation`,
      [principalId, provider]
    );
    await client.query("COMMIT");
    return Number(result.rows[0]!.generation);
  } catch (cause) { await client.query("ROLLBACK").catch(() => undefined); throw cause; }
  finally { client.release(); }
}

export async function saveUserModelCredential(input: {
  principalId: string; provider: string; credential: string; accountLabel?: string | null; expectedGeneration?: number;
}): Promise<UserModelConnection> {
  const db = await controlPlaneDb(); const client = await db.connect();
  try {
    await beginTransaction(client, DEFAULT_TRANSACTION_SETTINGS);
    const principalId = requirePrincipalId(input.principalId);
    const provider = assertProviderId(input.provider);
    const credential = input.credential;
    if (typeof credential !== "string" || credential.trim().length === 0 || credential.length > 16_384) {
      throw new Error("credential is required");
    }
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [principalId]);
    const deleted = await client.query(
      "SELECT 1 FROM user_model_connection_deletions WHERE principal_id=$1",
      [principalId]
    );
    if (deleted.rowCount) throw new Error("principal has been deleted");
    const previous = (await client.query<any>(
      `INSERT INTO user_model_connections (principal_id, provider, status)
       VALUES ($1,$2,'disconnected') ON CONFLICT (principal_id,provider) DO UPDATE SET updated_at=now()
       RETURNING *`, [principalId, provider]
    )).rows[0];
    if (input.expectedGeneration !== undefined && Number(previous.generation) !== input.expectedGeneration) {
      throw Object.assign(new Error("model credential changed during verification"), { code: "model_credential_changed" });
    }
    const generation = Number(previous.generation) + 1;
    const locator = randomUUID();
    await client.query(
      `INSERT INTO user_model_credentials (principal_id,provider,generation,locator,sealed_credential)
       VALUES ($1,$2,$3,$4,$5)`,
      [principalId, provider, generation, requireOpaqueLocator(locator), seal(credential)]
    );
    const updated = (await client.query<any>(
      `UPDATE user_model_connections SET status='active',generation=$3,usage_snapshot=NULL,secret_locator=$4,
       plan_type=NULL,account_label=$5,last_error_code=NULL,outcome_version=outcome_version+1,updated_at=now()
       WHERE principal_id=$1 AND provider=$2 RETURNING *`,
      [principalId, provider, generation, locator, input.accountLabel ?? null]
    )).rows[0];
    if (previous.secret_locator && Number(previous.generation) > 0) {
      await client.query(
        `DELETE FROM user_model_credentials
          WHERE principal_id=$1 AND provider=$2 AND generation=$3 AND locator=$4`,
        [principalId, provider, previous.generation, previous.secret_locator]
      );
      await client.query(
        `INSERT INTO user_model_connection_revocations
         (revocation_id,principal_id,provider,generation,secret_locator,reason_code,status,completed_at)
         VALUES ($1,$2,$3,$4,$5,'replaced','completed',now())
         ON CONFLICT (principal_id,provider,generation,reason_code) DO NOTHING`,
        [randomUUID(), principalId, provider, previous.generation, previous.secret_locator]
      );
    }
    await client.query(
      `UPDATE user_model_connection_attempts SET status='cancelled',challenge_url=NULL,user_code=NULL,
       lease_token=NULL,lease_expires_at=NULL,outcome_version=outcome_version+1,updated_at=now()
       WHERE principal_id=$1 AND provider=$2 AND status IN ('pending','running')`,
      [principalId, provider]
    );
    await client.query("COMMIT");
    return toUserModelConnection(updated);
  } catch (cause) { await client.query("ROLLBACK").catch(() => undefined); throw cause; }
  finally { client.release(); }
}

/**
 * Removes a member's stored provider API key. There is no provider-side
 * revocation for an API key, so the sealed row is deleted and the connection
 * goes straight to 'disconnected'; the generation still advances so a turn
 * already holding the old locator cannot keep using it.
 */
export async function removeUserModelApiKey(input: {
  principalId: string; provider: string; expectedGeneration?: number; reasonCode?: string;
}): Promise<UserModelConnection | null> {
  const db = await controlPlaneDb(); const client = await db.connect();
  try {
    await beginTransaction(client, DEFAULT_TRANSACTION_SETTINGS);
    const principalId = requirePrincipalId(input.principalId);
    const provider = assertProviderId(input.provider);
    const reasonCode = input.reasonCode ?? "member_removed_key";
    const args: any[] = [principalId, provider];
    let generationClause = "";
    if (input.expectedGeneration !== undefined) {
      args.push(input.expectedGeneration);
      generationClause = ` AND generation=$${args.length}`;
    }
    const previous = (await client.query<any>(
      `SELECT * FROM user_model_connections WHERE principal_id=$1 AND provider=$2${generationClause} FOR UPDATE`,
      args
    )).rows[0];
    if (!previous) { await client.query("COMMIT"); return null; }
    if (previous.secret_locator && Number(previous.generation) > 0) {
      await client.query(
        `DELETE FROM user_model_credentials
          WHERE principal_id=$1 AND provider=$2 AND generation=$3 AND locator=$4`,
        [principalId, provider, previous.generation, previous.secret_locator]
      );
      await client.query(
        `INSERT INTO user_model_connection_revocations
         (revocation_id,principal_id,provider,generation,secret_locator,reason_code,status,completed_at)
         VALUES ($1,$2,$3,$4,$5,$6,'completed',now())
         ON CONFLICT (principal_id,provider,generation,reason_code) DO NOTHING`,
        [randomUUID(), principalId, provider, previous.generation, previous.secret_locator, reasonCode]
      );
    }
    const updated = (await client.query<any>(
      `UPDATE user_model_connections SET status='disconnected',generation=generation+1,usage_snapshot=NULL,
       outcome_version=outcome_version+1,secret_locator=NULL,plan_type=NULL,account_label=NULL,
       last_error_code=$3,updated_at=now()
       WHERE principal_id=$1 AND provider=$2 RETURNING *`,
      [principalId, provider, reasonCode]
    )).rows[0];
    await client.query("COMMIT");
    return toUserModelConnection(updated);
  } catch (cause) { await client.query("ROLLBACK").catch(() => undefined); throw cause; }
  finally { client.release(); }
}

export async function invalidateDeletedUserModelConnections(principalId: string, sourceVersion: number): Promise<number> {
  if (!Number.isSafeInteger(sourceVersion) || sourceVersion < 0) throw new Error("sourceVersion is invalid");
  const id=requirePrincipalId(principalId);const db=await controlPlaneDb();const client=await db.connect();
  try{
    await beginTransaction(client, DEFAULT_TRANSACTION_SETTINGS);
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))",[id]);
    const accepted=(await client.query(
      `INSERT INTO user_model_connection_deletions(principal_id,source_version) VALUES($1,$2)
       ON CONFLICT(principal_id) DO UPDATE SET source_version=excluded.source_version,updated_at=now()
       WHERE user_model_connection_deletions.source_version<excluded.source_version RETURNING principal_id`,
      [id,sourceVersion]
    )).rowCount;
    if(!accepted){await client.query("COMMIT");return 0;}
    await client.query(
      `INSERT INTO user_model_connection_revocations
         (revocation_id,principal_id,provider,generation,secret_locator,reason_code)
       SELECT gen_random_uuid()::text,principal_id,provider,generation,secret_locator,$2
         FROM user_model_connections WHERE principal_id=$1 AND secret_locator IS NOT NULL
       ON CONFLICT(principal_id,provider,generation,reason_code) DO NOTHING`,
      [id,`user_deleted:${sourceVersion}`]
    );
    const updated=await client.query(
      `UPDATE user_model_connections SET status=CASE WHEN secret_locator IS NULL THEN 'disconnected' ELSE 'revoking' END,
       generation=generation+1,usage_snapshot=NULL,outcome_version=outcome_version+1,secret_locator=NULL,plan_type=NULL,
       account_label=NULL,last_error_code=$2,updated_at=now() WHERE principal_id=$1 RETURNING principal_id`,
      [id,`user_deleted:${sourceVersion}`]
    );
    await client.query(
      `UPDATE user_model_connection_attempts SET status='cancelled',challenge_url=NULL,user_code=NULL,
       lease_token=NULL,lease_expires_at=NULL,outcome_version=outcome_version+1,updated_at=now()
       WHERE principal_id=$1 AND status IN ('pending','running')`,[id]
    );
    await client.query("COMMIT");return updated.rowCount??0;
  }catch(cause){await client.query("ROLLBACK").catch(()=>undefined);throw cause;}finally{client.release();}
}

export async function listUserModelConnectionRevocations(principalId: string): Promise<UserModelConnectionRevocation[]> {
  const rows=await controlPlaneQuery<any>(
    "SELECT * FROM user_model_connection_revocations WHERE principal_id=$1 ORDER BY created_at",
    [requirePrincipalId(principalId)]
  );
  return rows.map(toUserRevocation);
}

export async function finishUserModelConnectionAttempt(input: {
  attemptId: string; leaseToken: string; generation: number;
  status: "failed" | "cancelled" | "timed_out"; lastErrorCode: string;
}): Promise<boolean> {
  const rows=await controlPlaneQuery<any>(
    `UPDATE user_model_connection_attempts SET status=$4,last_error_code=$5,challenge_url=NULL,user_code=NULL,
     lease_token=NULL,lease_expires_at=NULL,outcome_version=outcome_version+1,updated_at=now()
     WHERE attempt_id=$1 AND lease_token=$2 AND generation=$3 AND status='running' RETURNING principal_id,provider`,
    [input.attemptId,input.leaseToken,input.generation,input.status,input.lastErrorCode]
  );
  if(!rows[0])return false;
  await controlPlaneQuery(
    `UPDATE user_model_connections SET status=CASE WHEN secret_locator IS NULL THEN $3 ELSE 'active' END,
     last_error_code=CASE WHEN secret_locator IS NULL THEN $4 ELSE last_error_code END,
     outcome_version=outcome_version+1,updated_at=now()
     WHERE principal_id=$1 AND provider=$2 AND generation<$5`,
    [rows[0].principal_id,rows[0].provider,input.status,input.lastErrorCode,input.generation]
  );
  return true;
}

export async function claimUserModelConnectionRevocation(input: { workerId: string; leaseMs: number; principalId?: string }): Promise<UserModelConnectionRevocation | null> {
  const principal = input.principalId === undefined ? null : requirePrincipalId(input.principalId);
  const token=`${input.workerId}:${randomUUID()}`;
  const rows=await controlPlaneQuery<any>(
    `WITH candidate AS (SELECT revocation_id FROM user_model_connection_revocations revocation
       WHERE (status IN ('pending','failed','running') OR (status='provisional' AND NOT EXISTS (
         SELECT 1 FROM user_model_connection_attempts attempt
          WHERE attempt.principal_id=revocation.principal_id AND attempt.provider=revocation.provider
            AND attempt.generation=revocation.generation AND attempt.status='running'
            AND attempt.lease_expires_at>now())))
         AND ($3::text IS NULL OR revocation.principal_id=$3)
         AND (lease_expires_at IS NULL OR lease_expires_at<=now())
       ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 1)
     UPDATE user_model_connection_revocations r SET status='running',lease_token=$1,
       lease_expires_at=now()+($2::bigint*interval '1 millisecond'),attempt_count=attempt_count+1
     FROM candidate WHERE r.revocation_id=candidate.revocation_id RETURNING r.*`,[token,input.leaseMs,principal]
  );
  return rows[0]?toUserRevocation(rows[0]):null;
}

export async function heartbeatUserModelConnectionRevocation(revocationId:string,leaseToken:string,leaseMs:number):Promise<boolean>{
  const rows=await controlPlaneQuery<any>(
    `UPDATE user_model_connection_revocations SET lease_expires_at=now()+($3::bigint*interval '1 millisecond')
     WHERE revocation_id=$1 AND lease_token=$2 AND status='running' AND lease_expires_at>now() RETURNING revocation_id`,
    [revocationId,leaseToken,leaseMs]
  );
  return rows.length===1;
}

export async function finishUserModelConnectionRevocation(input:{
  revocationId:string;leaseToken:string;generation:number;success:boolean;lastErrorCode?:string|null;
}):Promise<boolean>{
  const db=await controlPlaneDb();const client=await db.connect();
  try{
    await beginTransaction(client, DEFAULT_TRANSACTION_SETTINGS);
    const row=(await client.query<any>(
      `UPDATE user_model_connection_revocations SET status=CASE WHEN $4 THEN 'completed' ELSE 'failed' END,
       completed_at=CASE WHEN $4 THEN now() ELSE NULL END,last_error_code=$5,lease_token=NULL,lease_expires_at=NULL
       WHERE revocation_id=$1 AND lease_token=$2 AND generation=$3 AND status='running'
       RETURNING principal_id,provider`,
      [input.revocationId,input.leaseToken,input.generation,input.success,input.lastErrorCode??null]
    )).rows[0];
    if(!row){await client.query("COMMIT");return false;}
    if(input.success){
      await client.query(
        `UPDATE user_model_connections connection SET status='disconnected',last_error_code=NULL,
         outcome_version=outcome_version+1,updated_at=now()
         WHERE principal_id=$1 AND provider=$2 AND status='revoking' AND generation=$3+1
           AND NOT EXISTS (SELECT 1 FROM user_model_connection_revocations revocation
             WHERE revocation.principal_id=connection.principal_id AND revocation.provider=connection.provider
               AND revocation.status IN ('pending','running','failed'))`,
        [row.principal_id,row.provider,input.generation]
      );
    }
    await client.query("COMMIT");return true;
  }catch(cause){await client.query("ROLLBACK").catch(()=>undefined);throw cause;}finally{client.release();}
}

/**
 * Projects legacy tenant-owned links without treating any legacy external id
 * as a direct credential. Every projected user must reconnect. Disagreement is
 * retained only as a sanitized reason code.
 */
export interface LegacyUserModelConnectionSummary {
  principals: number;
  unambiguous: number;
  conflicting: number;
}

interface LegacyUserModelConnectionRow {
  connected_by_principal: string;
  provider: string;
  row_count: string;
  identity_count: string;
}

function legacyConnectionConflict(row: LegacyUserModelConnectionRow): boolean {
  return Number(row.identity_count) > 1;
}

function legacyUserModelConnectionRows(): Promise<LegacyUserModelConnectionRow[]> {
  return controlPlaneQuery<LegacyUserModelConnectionRow>(
    `SELECT connected_by_principal,provider,count(*)::text AS row_count,
       count(DISTINCT (external_connection_id IS NULL,external_connection_id))::text AS identity_count
     FROM tenant_model_connections WHERE adapter IN ('pattystack_legacy','codex_account')
     GROUP BY connected_by_principal,provider`
  );
}

export async function summarizeLegacyUserModelConnections(): Promise<LegacyUserModelConnectionSummary> {
  const rows = await legacyUserModelConnectionRows();
  const conflicting = rows.filter(legacyConnectionConflict).length;
  return { principals: rows.length, unambiguous: rows.length - conflicting, conflicting };
}

export async function projectLegacyUserModelConnections():Promise<number>{
  const rows=await legacyUserModelConnectionRows();
  let projected=0;
  for(const row of rows){
    const reason=legacyConnectionConflict(row)
      ? "legacy_connection_conflict" : "legacy_connection_requires_reauthentication";
    const inserted=await controlPlaneQuery<any>(
      `INSERT INTO user_model_connections
       (principal_id,provider,status,last_error_code,outcome_version)
       VALUES($1,$2,'reauthentication_required',$3,1)
       ON CONFLICT(principal_id,provider) DO NOTHING RETURNING principal_id`,
      [requirePrincipalId(row.connected_by_principal),assertProviderId(row.provider),reason]
    );
    projected+=inserted.length;
  }
  return projected;
}

export async function closeControlPlaneDb(): Promise<void> {
  const handle = pool;
  const placements = placementPool;
  const fences = fencePool;
  pool = null;
  ready = null;
  placementPool = null;
  fencePool = null;
  if (handle) await handle.end();
  if (placements) await placements.end();
  if (fences) await fences.end();
}
