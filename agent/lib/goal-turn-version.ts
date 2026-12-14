/** A parked input or auth turn advances the goal once to pause and once to resume. */
export function activeAcceptedGoalTurnVersionIsCurrent(current: number, claimed: number): boolean {
  return Number.isSafeInteger(current) && Number.isSafeInteger(claimed)
    && current >= claimed && (current - claimed) % 2 === 0;
}
