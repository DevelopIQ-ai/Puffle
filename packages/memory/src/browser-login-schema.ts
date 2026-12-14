export const BROWSER_LOGIN_SCHEMA = `
CREATE TABLE IF NOT EXISTS tenant_person_browser_logins (
  tenant_id TEXT NOT NULL,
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
CREATE TABLE IF NOT EXISTS tenant_browser_login_sessions (
  org_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  phase TEXT NOT NULL DEFAULT 'available',
  sealed_challenge TEXT,
  revision BIGINT NOT NULL DEFAULT 1,
  resume_revision BIGINT,
  operation_token TEXT,
  operation_expires_at TIMESTAMPTZ,
  cancellation_pending BOOLEAN NOT NULL DEFAULT false,
  browser_generation BIGINT,
  stopping_generation BIGINT,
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
ALTER TABLE tenant_browser_login_sessions ADD COLUMN IF NOT EXISTS resume_revision BIGINT;
CREATE TABLE IF NOT EXISTS tenant_browser_login_continuations (
  org_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  revision BIGINT NOT NULL CHECK (revision>0),
  delivery_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','accepted')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id,session_id,principal_id,revision)
);

CREATE TABLE IF NOT EXISTS tenant_private_inputs (
  org_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  input_id TEXT NOT NULL,
  label TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('text', 'secret')),
  origin TEXT NOT NULL,
  sealed_value TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  fulfilled_at TIMESTAMPTZ,
  expires_at TIMESTAMPTZ NOT NULL,
  browser_generation BIGINT,
  PRIMARY KEY (org_id, session_id, input_id)
);
CREATE INDEX IF NOT EXISTS tenant_private_inputs_owner ON tenant_private_inputs (org_id, session_id, principal_id, created_at);
ALTER TABLE tenant_private_inputs ADD COLUMN IF NOT EXISTS browser_generation BIGINT;
`;
