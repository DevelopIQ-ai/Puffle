export interface BrowserProblemAgent {
  agentId: string;
  health?: {
    browserSession?: { failureToken: string; origin: string | null; outcomeUnknown: boolean; problemId?: string; reuseUnsupported?: boolean } | null;
  };
}

export interface BrowserProblemGroup<T extends BrowserProblemAgent> {
  problemId: string;
  origin: string | null;
  agents: T[];
  outcomeUnknown: boolean;
}

/** One owner notice per durable site problem, even when several automations
 *  paused on that same sign-in. Legacy blockers without a marker stay run-keyed. */
export function groupBrowserAccessProblems<T extends BrowserProblemAgent>(agents: readonly T[]): BrowserProblemGroup<T>[] {
  const grouped = new Map<string, BrowserProblemGroup<T>>();
  for (const agent of agents) {
    const blocker = agent.health?.browserSession;
    if (!blocker || blocker.reuseUnsupported) continue;
    const problemId = blocker.problemId ?? `run:${blocker.failureToken}`;
    const group = grouped.get(problemId);
    if (group) {
      group.agents.push(agent);
      group.outcomeUnknown ||= blocker.outcomeUnknown;
    } else grouped.set(problemId, { problemId, origin: blocker.origin, agents: [agent], outcomeUnknown: blocker.outcomeUnknown });
  }
  return [...grouped.values()];
}
