export const AUTOMATION_OUTCOMES = [
  "due", "admitted", "duplicate", "capacityRejected", "claimed", "started",
  "failed", "staleRecovered"
] as const;
export type AutomationOutcome = (typeof AUTOMATION_OUTCOMES)[number];
export type AutomationCounters = Record<AutomationOutcome, number>;

export function createAutomationCounters(): AutomationCounters {
  return Object.fromEntries(AUTOMATION_OUTCOMES.map(outcome => [outcome, 0])) as AutomationCounters;
}

export function recordAutomationOutcome(counters: AutomationCounters, outcome: AutomationOutcome, count = 1): void {
  if (!Number.isSafeInteger(count) || count < 0) throw new Error("agent counter increment must be a non-negative integer");
  counters[outcome] += count;
}

export function automationOperationalEvent(phase: string, counters: AutomationCounters) {
  return { component: "automations" as const, phase, ...counters };
}

export function logAutomationOperationalEvent(phase: string, counters: AutomationCounters): void {
  console.info(JSON.stringify(automationOperationalEvent(phase, counters)));
}
