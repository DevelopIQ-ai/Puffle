import { query } from "./db";

/** Features still being built. Each is off for a workspace until an admin turns it on. */
export const EXPERIMENTS = ["sites"] as const;
export type Experiment = (typeof EXPERIMENTS)[number];
export type ExperimentSettings = Record<Experiment, boolean>;

export function isExperiment(value: unknown): value is Experiment {
  return typeof value === "string" && (EXPERIMENTS as readonly string[]).includes(value);
}

function scope(orgId: string, environment: string): [string, string] {
  if (orgId.length === 0 || orgId.length > 256 || environment.length === 0 || environment.length > 64) {
    throw new Error("invalid experiment scope");
  }
  return [orgId, environment];
}

export async function workspaceExperiments(orgId: string, environment: string): Promise<ExperimentSettings> {
  const rows = await query<{ experiment: string; enabled: boolean }>(
    "SELECT experiment, enabled FROM org_experiments WHERE org_id = $1 AND environment = $2",
    scope(orgId, environment)
  );
  const settings = Object.fromEntries(EXPERIMENTS.map((experiment) => [experiment, false])) as ExperimentSettings;
  for (const row of rows) if (isExperiment(row.experiment)) settings[row.experiment] = row.enabled;
  return settings;
}

export async function experimentEnabled(orgId: string, environment: string, experiment: Experiment): Promise<boolean> {
  const rows = await query<{ enabled: boolean }>(
    "SELECT enabled FROM org_experiments WHERE org_id = $1 AND environment = $2 AND experiment = $3",
    [...scope(orgId, environment), experiment]
  );
  return rows[0]?.enabled === true;
}

export async function setExperiment(
  orgId: string,
  environment: string,
  experiment: Experiment,
  enabled: boolean,
  actorId: string
): Promise<void> {
  if (!isExperiment(experiment)) throw new Error("unknown experiment");
  await query(
    `INSERT INTO org_experiments (org_id, environment, experiment, enabled, updated_by)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (org_id, environment, experiment)
     DO UPDATE SET enabled = EXCLUDED.enabled, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [...scope(orgId, environment), experiment, enabled, actorId]
  );
}
