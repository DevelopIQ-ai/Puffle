/** The visible first user message for every Goal Mode run. */
export function goalKickoffMessage(objective: string, successCriteria: string): string {
  return [
    "Goal Mode is active.",
    "",
    `Objective: ${objective}`,
    "",
    `Success criteria: ${successCriteria}`,
    "",
    "Start working toward this goal. Continue automatically until the success criteria are met, you need my input or approval, or the automatic follow-up limit is reached."
  ].join("\n");
}
