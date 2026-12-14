/** Every avatar colour slot. Never reorder; new slots go at the end. */
export const AGENT_AVATAR_TONES = ["coral", "tangerine", "citron", "mint", "aqua", "cobalt", "violet", "rose",
  "pink", "black", "white", "brown", "lime", "sky"] as const;
export type AgentAvatarTone = typeof AGENT_AVATAR_TONES[number];

/** The slots new agents are given, far apart in hue and lightness so two agents are told apart at a glance. The rest are picked by a person. */
export const AGENT_AVATAR_ASSIGNED_TONES = ["coral", "tangerine", "citron", "mint", "cobalt", "violet", "pink", "brown", "black", "white"] as const satisfies readonly AgentAvatarTone[];

export function isAgentAvatarTone(value: unknown): value is AgentAvatarTone {
  return AGENT_AVATAR_TONES.includes(value as AgentAvatarTone);
}

/** A tone read from storage; anything else is corrupt data, not a colour to guess. */
export function agentAvatarTone(value: unknown): AgentAvatarTone {
  if (!isAgentAvatarTone(value)) throw new Error("stored avatar tone is invalid");
  return value as AgentAvatarTone;
}

/** Every character an agent can be drawn as. New agents are given one too, so colour is not the only difference. */
export const AGENT_AVATAR_SHAPES = ["puffle", "bear", "cat", "bunny", "fox", "frog", "ghost", "robot", "octopus"] as const;
export type AgentAvatarShape = typeof AGENT_AVATAR_SHAPES[number];

export function isAgentAvatarShape(value: unknown): value is AgentAvatarShape {
  return AGENT_AVATAR_SHAPES.includes(value as AgentAvatarShape);
}

/** A shape read from storage; a run saved before characters existed was a puffle. */
export function agentAvatarShape(value: unknown): AgentAvatarShape {
  if (value === undefined || value === null) return "puffle";
  if (!isAgentAvatarShape(value)) throw new Error("stored avatar shape is invalid");
  return value;
}

/** The console path for a tone and shape. Matches automationAgentAvatarPath in agent/lib. */
export function agentAvatarPath(tone: AgentAvatarTone, shape: AgentAvatarShape = "puffle"): string {
  return shape === "puffle" ? `/avatars/automation/v4/${tone}.png` : `/avatars/automation/shapes/${shape}/${tone}.png`;
}

const tones = `ARRAY[${AGENT_AVATAR_ASSIGNED_TONES.map(tone => `'${tone}'`).join(",")}]::text[]`;
const count = AGENT_AVATAR_ASSIGNED_TONES.length;
const shapes = `ARRAY[${AGENT_AVATAR_SHAPES.map(shape => `'${shape}'`).join(",")}]::text[]`;
const shapeCount = AGENT_AVATAR_SHAPES.length;

/** The database picks every tone: the least used in the workspace, preferring the id's hashed slot. */
export const AGENT_AVATAR_TONE_SCHEMA = `
ALTER TABLE automation_definitions ADD COLUMN IF NOT EXISTS avatar_tone TEXT;
ALTER TABLE automation_definitions ADD COLUMN IF NOT EXISTS avatar_shape TEXT;
ALTER TABLE automation_definitions ALTER COLUMN avatar_shape DROP DEFAULT;

CREATE OR REPLACE FUNCTION puffle_agent_avatar_slot(agent TEXT) RETURNS INT
LANGUAGE sql IMMUTABLE AS $slot$
  SELECT (((get_byte(bytes,0)::bigint << 24) | (get_byte(bytes,1)::bigint << 16)
    | (get_byte(bytes,2)::bigint << 8) | get_byte(bytes,3)::bigint) % ${count})::int
    FROM (SELECT sha256(convert_to('automation-avatar:v1:' || $1,'UTF8')) AS bytes) digest;
$slot$;

CREATE OR REPLACE FUNCTION puffle_agent_avatar_tones_used(org TEXT, except_agent TEXT) RETURNS INT[]
LANGUAGE sql STABLE AS $used$
  SELECT array_agg(uses ORDER BY position) FROM (
    SELECT t.position,count(d.automation_id)::int AS uses
      FROM unnest(${tones}) WITH ORDINALITY AS t(tone,position)
      LEFT JOIN automation_definitions d
        ON d.org_id=$1 AND d.automation_id IS DISTINCT FROM $2 AND d.avatar_tone=t.tone
      GROUP BY t.position
  ) counted;
$used$;

CREATE OR REPLACE FUNCTION puffle_pick_agent_avatar_tone(preferred INT, used INT[]) RETURNS TEXT
LANGUAGE sql IMMUTABLE AS $pick$
  SELECT tone FROM unnest(${tones}) WITH ORDINALITY AS t(tone,position)
    ORDER BY $2[position],(position - 1 - $1 + ${count}) % ${count}
    LIMIT 1;
$pick$;

CREATE OR REPLACE FUNCTION puffle_agent_avatar_shape_slot(agent TEXT) RETURNS INT
LANGUAGE sql IMMUTABLE AS $shape_slot$
  SELECT (((get_byte(bytes,0)::bigint << 24) | (get_byte(bytes,1)::bigint << 16)
    | (get_byte(bytes,2)::bigint << 8) | get_byte(bytes,3)::bigint) % ${shapeCount})::int
    FROM (SELECT sha256(convert_to('automation-avatar-shape:v1:' || $1,'UTF8')) AS bytes) digest;
$shape_slot$;

-- No two agents share a look while one is free: the character least used in this colour, then in the workspace.
CREATE OR REPLACE FUNCTION puffle_pick_agent_avatar_shape(org TEXT, agent TEXT, tone TEXT) RETURNS TEXT
LANGUAGE sql STABLE AS $pick_shape$
  SELECT s.shape FROM unnest(${shapes}) WITH ORDINALITY AS s(shape,position)
    ORDER BY
      (SELECT count(*) FROM automation_definitions d WHERE d.org_id=$1 AND d.automation_id IS DISTINCT FROM $2
        AND d.avatar_tone=$3 AND d.avatar_shape=s.shape),
      (SELECT count(*) FROM automation_definitions d WHERE d.org_id=$1 AND d.automation_id IS DISTINCT FROM $2
        AND d.avatar_shape=s.shape),
      (s.position - 1 - puffle_agent_avatar_shape_slot($2) + ${shapeCount}) % ${shapeCount}
    LIMIT 1;
$pick_shape$;

-- Named to sort after sync_agent_id, which fills automation_id first.
CREATE OR REPLACE FUNCTION puffle_fill_agent_avatar_tone() RETURNS trigger
LANGUAGE plpgsql AS $fill$
BEGIN
  IF NEW.avatar_tone IS NULL THEN
    NEW.avatar_tone := puffle_pick_agent_avatar_tone(puffle_agent_avatar_slot(NEW.automation_id),
      puffle_agent_avatar_tones_used(NEW.org_id,NEW.automation_id));
  END IF;
  IF NEW.avatar_shape IS NULL THEN
    NEW.avatar_shape := puffle_pick_agent_avatar_shape(NEW.org_id,NEW.automation_id,NEW.avatar_tone);
  END IF;
  RETURN NEW;
END;
$fill$;
DROP TRIGGER IF EXISTS sync_avatar_tone ON automation_definitions;
CREATE TRIGGER sync_avatar_tone BEFORE INSERT ON automation_definitions
  FOR EACH ROW EXECUTE FUNCTION puffle_fill_agent_avatar_tone();

-- A run delivers in its agent's tone; a deleted agent's run keeps its hashed slot.
CREATE OR REPLACE FUNCTION puffle_run_avatar_tone(org TEXT, agent TEXT) RETURNS TEXT
LANGUAGE sql STABLE AS $run_tone$
  SELECT COALESCE(
    (SELECT avatar_tone FROM automation_definitions WHERE org_id=$1 AND automation_id=$2),
    (${tones})[puffle_agent_avatar_slot($2) + 1]);
$run_tone$;
CREATE OR REPLACE FUNCTION puffle_stamp_run_avatar_tone() RETURNS trigger
LANGUAGE plpgsql AS $stamp$
BEGIN
  IF jsonb_typeof(NEW.definition_snapshot)='object' AND NOT NEW.definition_snapshot ? 'avatar_tone' THEN
    NEW.definition_snapshot := NEW.definition_snapshot
      || jsonb_build_object('avatar_tone',puffle_run_avatar_tone(NEW.org_id,NEW.automation_id));
  END IF;
  RETURN NEW;
END;
$stamp$;
DROP TRIGGER IF EXISTS sync_avatar_tone ON automation_definition_runs;
CREATE TRIGGER sync_avatar_tone BEFORE INSERT ON automation_definition_runs
  FOR EACH ROW EXECUTE FUNCTION puffle_stamp_run_avatar_tone();

DO $backfill$
DECLARE
  agent RECORD;
  current_org TEXT;
  used INT[];
  picked TEXT;
  slot INT;
  orgs TEXT[] := '{}';
  ids TEXT[] := '{}';
  picks TEXT[] := '{}';
BEGIN
  -- Once the column is NOT NULL the triggers fill every new row, so later applies skip the scans.
  IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid='automation_definitions'::regclass
    AND attname='avatar_tone' AND NOT attnotnull) THEN RETURN; END IF;
  -- Oldest agents keep their colour; a later agent sharing it moves to a free one.
  FOR agent IN SELECT org_id,automation_id FROM automation_definitions
    WHERE avatar_tone IS NULL ORDER BY org_id,created_at,automation_id
  LOOP
    IF current_org IS DISTINCT FROM agent.org_id THEN
      current_org := agent.org_id;
      used := puffle_agent_avatar_tones_used(agent.org_id,NULL);
    END IF;
    picked := puffle_pick_agent_avatar_tone(puffle_agent_avatar_slot(agent.automation_id),used);
    slot := array_position(${tones},picked);
    used[slot] := used[slot] + 1;
    orgs := orgs || agent.org_id;
    ids := ids || agent.automation_id;
    picks := picks || picked;
  END LOOP;
  UPDATE automation_definitions d SET avatar_tone=chosen.tone
    FROM unnest(orgs,ids,picks) AS chosen(org_id,automation_id,tone)
    WHERE d.org_id=chosen.org_id AND d.automation_id=chosen.automation_id;
  ALTER TABLE automation_definitions ALTER COLUMN avatar_tone SET NOT NULL;
  UPDATE automation_definition_runs SET definition_snapshot=definition_snapshot
      || jsonb_build_object('avatar_tone',puffle_run_avatar_tone(org_id,automation_id))
    WHERE jsonb_typeof(definition_snapshot)='object' AND NOT definition_snapshot ? 'avatar_tone';
END;
$backfill$;

DO $shape_backfill$
DECLARE
  agent RECORD;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid='automation_definitions'::regclass
    AND attname='avatar_shape' AND NOT attnotnull) THEN RETURN; END IF;
  -- One at a time, oldest first, so each pick sees the characters already given out.
  FOR agent IN SELECT org_id,automation_id,avatar_tone FROM automation_definitions
    WHERE avatar_shape IS NULL ORDER BY org_id,created_at,automation_id
  LOOP
    UPDATE automation_definitions
       SET avatar_shape=puffle_pick_agent_avatar_shape(agent.org_id,agent.automation_id,agent.avatar_tone)
     WHERE org_id=agent.org_id AND automation_id=agent.automation_id;
  END LOOP;
  ALTER TABLE automation_definitions ALTER COLUMN avatar_shape SET NOT NULL;
END;
$shape_backfill$;
`;
