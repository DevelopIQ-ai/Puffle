import { AGENT_NAMES, AGENT_NAME_ROLES } from "./agent-naming";

const sqlText = (value: string) => `'${value.replaceAll("'", "''")}'`;
const sqlArray = (values: readonly string[]) => `ARRAY[${values.map(sqlText).join(",")}]::text[]`;

/** Runs in the tenant schema transaction. History keeps its immutable original names. */
export const AGENT_NAMING_SCHEMA = `
ALTER TABLE automation_definitions ADD COLUMN IF NOT EXISTS description TEXT NOT NULL DEFAULT '';
ALTER TABLE automation_definitions ADD COLUMN IF NOT EXISTS legacy_name TEXT;

CREATE OR REPLACE FUNCTION puffle_agent_name_candidates(task TEXT) RETURNS TEXT[]
LANGUAGE sql IMMUTABLE AS $names$
  SELECT array_agg(name ORDER BY position) FROM (
    SELECT name,min(position) AS position FROM unnest(
      CASE ${AGENT_NAME_ROLES.map(role => `WHEN task ~* ${sqlText(role.pattern)} THEN ${sqlArray(role.names)}`).join("\n")}
        ELSE ARRAY['Flint']::text[] END || ${sqlArray(AGENT_NAMES)}
    ) WITH ORDINALITY AS names(name,position) GROUP BY name
  ) candidates;
$names$;

CREATE OR REPLACE FUNCTION puffle_agent_name_key(name TEXT) RETURNS TEXT
LANGUAGE sql IMMUTABLE AS $key$
  SELECT lower(trim(both '-' from regexp_replace(normalize(name,NFKC),'[^[:alnum:]]+','-','g')));
$key$;

CREATE OR REPLACE FUNCTION puffle_available_agent_name(task TEXT, occupied JSONB) RETURNS TEXT
LANGUAGE plpgsql IMMUTABLE AS $pick$
DECLARE
  candidate TEXT;
  first_name TEXT;
  second_name TEXT;
  candidates TEXT[] := puffle_agent_name_candidates(task);
  pool TEXT[] := ${sqlArray(AGENT_NAMES)};
  sequence BIGINT := ${AGENT_NAMES.length ** 2 + AGENT_NAMES.length};
  value BIGINT;
  words TEXT[];
BEGIN
  FOREACH candidate IN ARRAY candidates LOOP
    IF NOT (occupied ? lower(candidate)) THEN RETURN candidate; END IF;
  END LOOP;
  FOREACH first_name IN ARRAY candidates LOOP
    FOREACH second_name IN ARRAY ${sqlArray(AGENT_NAMES)} LOOP
      IF first_name = second_name THEN CONTINUE; END IF;
      candidate := first_name || ' ' || second_name;
      IF NOT (occupied ? lower(replace(candidate,' ','-'))) THEN RETURN candidate; END IF;
    END LOOP;
  END LOOP;
  LOOP
    value := sequence;
    words := ARRAY[]::text[];
    LOOP
      words := array_prepend(pool[(value % array_length(pool,1))::integer+1],words);
      value := value / array_length(pool,1) - 1;
      EXIT WHEN value < 0;
    END LOOP;
    candidate := array_to_string(words,' ');
    IF NOT (occupied ? lower(replace(candidate,' ','-'))) THEN RETURN candidate; END IF;
    sequence := sequence + 1;
  END LOOP;
END;
$pick$;

CREATE OR REPLACE FUNCTION puffle_distinctive_agent_name(task TEXT, taken TEXT[]) RETURNS TEXT
LANGUAGE sql IMMUTABLE AS $pick$
  SELECT puffle_available_agent_name(task,coalesce(
    (SELECT jsonb_object_agg(puffle_agent_name_key(name),true) FROM unnest(taken) AS name),'{}'::jsonb));
$pick$;

DO $migrate$
DECLARE
  agent RECORD;
  current_org TEXT;
  occupied JSONB;
  taken JSONB;
  own_alias TEXT;
  alias_key TEXT;
  chosen TEXT;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM puffle_data_migrations WHERE migration_id='2026-11-09-distinctive-agent-names') THEN
    -- Use the compatibility id so this migration also composes with the earlier id backfill.
    FOR agent IN SELECT org_id,automation_id,name,legacy_name FROM automation_definitions
      WHERE description='' ORDER BY org_id,created_at,automation_id
    LOOP
      IF current_org IS DISTINCT FROM agent.org_id THEN
        current_org := agent.org_id;
        -- Reserve every old alias once per organization, including duplicates.
        SELECT coalesce(jsonb_object_agg(key,uses),'{}'::jsonb) INTO occupied FROM (
          SELECT puffle_agent_name_key(alias) AS key,count(DISTINCT d.automation_id) AS uses
            FROM automation_definitions d CROSS JOIN LATERAL unnest(ARRAY[d.name,d.legacy_name]) AS alias
            WHERE d.org_id=agent.org_id AND alias IS NOT NULL
            GROUP BY puffle_agent_name_key(alias)
        ) aliases;
      END IF;
      taken := occupied;
      FOREACH own_alias IN ARRAY ARRAY[agent.name,agent.legacy_name] LOOP
        IF own_alias IS NOT NULL THEN
          alias_key := puffle_agent_name_key(own_alias);
          IF occupied->>alias_key = '1' THEN taken := taken - alias_key; END IF;
        END IF;
      END LOOP;
      chosen := puffle_available_agent_name(agent.name,taken);
      UPDATE automation_definitions
        SET name=chosen,description=agent.name,legacy_name=agent.name,updated_at=clock_timestamp()
        WHERE org_id=agent.org_id AND automation_id=agent.automation_id;
      occupied := occupied || jsonb_build_object(puffle_agent_name_key(chosen),1);
    END LOOP;
    INSERT INTO puffle_data_migrations(migration_id) VALUES ('2026-11-09-distinctive-agent-names');
  END IF;
END;
$migrate$;
`;
