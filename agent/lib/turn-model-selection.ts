/**
 * What the model resolver picked for a turn's steps: the billing route, the
 * provider model it built, and the reasoning effort it attached.
 * `step.started` only records the model's label, so the resolver publishes
 * the rest here and the chat-turn scorecard reads the whole list when the
 * turn closes and the entry is dropped. Process-local like the scorecard
 * itself: a runtime that took over mid-turn simply records nothing.
 */
export interface TurnModelSelection {
  readonly route: "managed_gateway" | "linked_codex" | "linked_claude" | "local_codex" | "byok";
  /** The provider-side model id the call was built for, e.g. `gpt-6-astra`. */
  readonly model: string;
  /** Saved effort for a linked Codex or OpenAI BYOK call; absent otherwise. */
  readonly reasoningEffort: string | null;
}

/**
 * The organization a session's turns belong to, from verified auth
 * attributes; sessions without one record no selections.
 */
export function sessionOrganizationId(session: {
  readonly auth?: {
    readonly current?: { readonly attributes?: Record<string, unknown> } | null;
    readonly initiator?: { readonly attributes?: Record<string, unknown> } | null;
  } | null;
}): string | undefined {
  const orgId = session?.auth?.initiator?.attributes?.orgId ?? session?.auth?.current?.attributes?.orgId;
  return typeof orgId === "string" ? orgId : undefined;
}

const MAX_OPEN_TURNS = 4_096;
const selections = new Map<string, TurnModelSelection[]>();

const key = (orgId: string, sessionId: string, turnId: string): string => `${orgId}\u0000${sessionId}\u0000${turnId}`;

export function recordTurnModelSelection(orgId: string, sessionId: string, turnId: string, selection: TurnModelSelection): void {
  const k = key(orgId, sessionId, turnId);
  const list = selections.get(k);
  if (list !== undefined) {
    list.push(selection);
    return;
  }
  if (selections.size >= MAX_OPEN_TURNS) {
    const oldest = selections.keys().next().value;
    if (typeof oldest === "string") selections.delete(oldest);
  }
  selections.set(k, [selection]);
}

export function turnModelSelections(orgId: string, sessionId: string, turnId: string): readonly TurnModelSelection[] | undefined {
  return selections.get(key(orgId, sessionId, turnId));
}

export function forgetTurnModelSelection(orgId: string, sessionId: string, turnId: string): void {
  selections.delete(key(orgId, sessionId, turnId));
}

export function forgetTurnModelSelections(orgId: string, sessionId: string): void {
  const prefix = `${orgId}\u0000${sessionId}\u0000`;
  for (const k of selections.keys()) if (k.startsWith(prefix)) selections.delete(k);
}
