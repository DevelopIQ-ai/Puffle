type Environment = Readonly<Record<string, string | undefined>>;

/**
 * The `classify` tool is off unless a deployment opts in. Traces showed it
 * spent whole steps classifying content the agent then read anyway, so it no
 * longer ships by default; setting this flag restores it without a code change.
 */
export function classifyToolEnabled(env: Environment = process.env): boolean {
  return env.PUFFLE_CLASSIFY_ENABLED === "1";
}
