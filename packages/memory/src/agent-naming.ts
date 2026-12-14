/** Short names with different sounds and silhouettes, shared by creation and backfill. */
export const AGENT_NAMES = [
  "Radar", "Quill", "Scout", "Rook", "Pulse", "Ledger", "Flint", "Atlas",
  "Beacon", "Echo", "Bolt", "Forge", "Orbit", "Lynx", "Kite", "Dash",
  "Piper", "Compass", "Ember", "Anchor", "Falcon", "Onyx", "Scribe", "Maven",
  "Wren", "Otter", "Tally", "Quest", "Loom", "Relay", "Vector", "Cedar",
] as const;

export const AGENT_NAME_ROLES = [
  { pattern: "competitor|pricing|prices|price tracker", names: ["Radar", "Beacon", "Lynx"] },
  { pattern: "newsletter|writing|write|draft|content|blog|copywriter", names: ["Quill", "Scribe", "Loom"] },
  { pattern: "sales|leads|prospect|outreach", names: ["Scout", "Compass", "Falcon"] },
  { pattern: "pull request|code review|review.*code|github|coding", names: ["Rook", "Flint", "Forge"] },
  { pattern: "invoice|finance|billing|spending|expense|budget", names: ["Ledger", "Tally", "Anchor"] },
  { pattern: "feedback|customer|support|sentiment", names: ["Pulse", "Echo", "Relay"] },
  { pattern: "research|brief|digest|news|report", names: ["Atlas", "Maven", "Quest"] },
] as const;

export function agentNameCandidates(task: string): string[] {
  const preferred = AGENT_NAME_ROLES.find(role => new RegExp(role.pattern, "iu").test(task))?.names ?? ["Flint"];
  return [...new Set<string>([...preferred, ...AGENT_NAMES])];
}

/** Handles, rather than spelling or casing, determine whether two names conflict. */
export function agentNameKey(name: string): string {
  return name.normalize("NFKC").trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/gu, "");
}

export function distinctiveAgentName(task: string, taken: readonly string[]): string {
  const occupied = new Set(taken.map(agentNameKey));
  const candidates = agentNameCandidates(task);
  for (const name of candidates) if (!occupied.has(agentNameKey(name))) return name;
  for (const first of candidates) {
    for (const second of AGENT_NAMES) {
      if (first === second) continue;
      const name = `${first} ${second}`;
      if (!occupied.has(agentNameKey(name))) return name;
    }
  }
  for (let sequence = AGENT_NAMES.length ** 2 + AGENT_NAMES.length; ; sequence++) {
    const words: string[] = [];
    let value = sequence;
    do {
      words.unshift(AGENT_NAMES[value % AGENT_NAMES.length]!);
      value = Math.floor(value / AGENT_NAMES.length) - 1;
    } while (value >= 0);
    const name = words.join(" ");
    if (!occupied.has(agentNameKey(name))) return name;
  }
}
