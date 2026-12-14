type Environment = Readonly<Record<string, string | undefined>>;

/** This gate controls Goal behavior only; tenant schemas still install lazily when a tenant database opens. */
export function goalModeEnabled(env: Environment = process.env): boolean {
  return env.PUFFLE_GOAL_MODE_ENABLED === "1";
}
