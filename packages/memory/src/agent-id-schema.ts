export const AGENT_ID_TABLES = [
  "automation_definitions",
  "automation_definition_webhook_endpoints",
  "automation_definition_webhook_events",
  "automation_definition_runs",
  "automation_definition_instruction_refinements",
  "automation_definition_schedule_state",
  "automation_definition_health"
] as const;

export const AGENT_ID_SCHEMA = `
CREATE OR REPLACE FUNCTION puffle_sync_agent_id() RETURNS trigger
LANGUAGE plpgsql AS $agent_id$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.agent_id := COALESCE(NEW.agent_id, NEW.automation_id);
    NEW.automation_id := COALESCE(NEW.automation_id, NEW.agent_id);
  ELSIF NEW.agent_id IS DISTINCT FROM OLD.agent_id
    AND NEW.automation_id IS NOT DISTINCT FROM OLD.automation_id THEN
    NEW.automation_id := NEW.agent_id;
  ELSIF NEW.automation_id IS DISTINCT FROM OLD.automation_id
    AND NEW.agent_id IS NOT DISTINCT FROM OLD.agent_id THEN
    NEW.agent_id := NEW.automation_id;
  END IF;
  IF NEW.agent_id IS DISTINCT FROM NEW.automation_id THEN
    RAISE EXCEPTION 'agent identifiers must agree' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$agent_id$;

${AGENT_ID_TABLES.map(table => `
ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS agent_id TEXT;
DROP TRIGGER IF EXISTS sync_agent_id ON ${table};
CREATE TRIGGER sync_agent_id BEFORE INSERT OR UPDATE ON ${table}
  FOR EACH ROW EXECUTE FUNCTION puffle_sync_agent_id();
UPDATE ${table} SET agent_id = automation_id WHERE agent_id IS NULL;
ALTER TABLE ${table} ALTER COLUMN agent_id SET NOT NULL;
DO $agent_id$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = '${table}'::regclass AND conname = '${table}_agent_ids_match'
  ) THEN
    ALTER TABLE ${table} ADD CONSTRAINT ${table}_agent_ids_match
      CHECK (agent_id = automation_id);
  END IF;
END $agent_id$;
`).join("\n")}

CREATE UNIQUE INDEX IF NOT EXISTS agent_definitions_identity
  ON automation_definitions (org_id, agent_id);
CREATE UNIQUE INDEX IF NOT EXISTS agent_definition_webhook_endpoints_active_agent
  ON automation_definition_webhook_endpoints (org_id, agent_id) WHERE state='active';
CREATE INDEX IF NOT EXISTS agent_definition_webhook_events_agent
  ON automation_definition_webhook_events (org_id, agent_id, accepted_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS agent_definition_runs_delivery
  ON automation_definition_runs (org_id, agent_id, (occurrence->>'deliveryId'));
CREATE INDEX IF NOT EXISTS agent_definition_runs_history
  ON automation_definition_runs (org_id, agent_id, created_at DESC, run_id DESC);
CREATE INDEX IF NOT EXISTS agent_definition_instruction_refinements_history
  ON automation_definition_instruction_refinements (org_id, agent_id, created_at DESC, refinement_id DESC);
CREATE UNIQUE INDEX IF NOT EXISTS agent_definition_schedule_state_identity
  ON automation_definition_schedule_state (org_id, agent_id);
CREATE UNIQUE INDEX IF NOT EXISTS agent_definition_health_identity
  ON automation_definition_health (org_id, agent_id);
`;
