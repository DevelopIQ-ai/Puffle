export function needsClearConfirmation(saved: string, draft: string): boolean {
  return saved.length > 0 && draft.length === 0;
}

export function instructionUsage(tokens: number, budget: number): { percentage: number; label: string } {
  const percentage = budget <= 0 ? 100 : Math.min(100, Math.round((tokens / budget) * 100));
  const label = tokens > budget ? "Over the limit" : percentage >= 80 ? "Getting full" : "Plenty of room";
  return { percentage, label };
}
