export interface ResourceCandidate {
  id: string;
  label: string;
}

export type ResourceResolution<T extends ResourceCandidate = ResourceCandidate> =
  | { status: "missing"; resourceType: string; candidates: [] }
  | { status: "resolved"; resourceType: string; resource: T }
  | { status: "ambiguous"; resourceType: string; candidates: T[] };

/**
 * One selection rule for every provider-owned object. Provider tools discover
 * the candidates because only they know their object model; puffle applies the
 * same decision boundary after discovery regardless of the service involved.
 */
export const RESOURCE_RESOLUTION_POLICY = {
  scope: "All external accounts and resources, including repositories, channels, calendars, drives, databases, folders, projects, documents, and equivalent provider objects.",
  none: "report_missing",
  one: "continue",
  many: "ask_question",
  durable: "Durable work must save the selected stable provider identifier and its connection identity, never only a display name or a fresh runtime guess.",
  rule: "Discover candidates from live provider state. With zero candidates report what is missing. With one candidate continue. With multiple candidates ask the person to choose before any dependent write, activation, or execution."
} as const;

/**
 * A delivery route can be inferred from one live account, but a destination
 * resource itself is user intent. This rule applies to every durable outbound
 * adapter, not to any one provider's channel model.
 */
export const AUTOMATION_DESTINATION_RESOLUTION_POLICY = {
  ...RESOURCE_RESOLUTION_POLICY,
  scope: "All durable outbound destination resources, including channels, conversations, recipients, calendars, folders, projects, documents, and equivalent provider objects.",
  one: "ask_or_confirm",
  noDeliveryRequested: "Use an empty destinations list to keep results in agent run history when the person has not requested delivery at all. Do not ask for a delivery destination in that case. Never auto-select Slack or another external destination merely because it is available.",
  rule: "Interpret requests to keep or send results within Puffle as agent run history, using the person's meaning rather than requiring exact wording. Requests such as send to Puffle, keep it here, in this chat, in the app, or save it for me select an empty destinations list without a destination question or external destination discovery. State that results will be available in the agent's history. Still discover connections needed by the action itself, and retain any explicitly requested external delivery alongside history. This selects where results are kept; it does not promise a reply in the authoring chat or create a chat destination. When the person requests external delivery, discover destinations from live provider state. Supported external destinations are Slack and email. With zero candidates report what is missing. If the person did not name a concrete destination, ask them to select or confirm one even when there is one candidate. With multiple candidates ask the person to choose before any dependent write, activation, or execution. Save a real recipient or resource and its connection identity, never an example, placeholder, or guessed destination."
} as const;

export function resolveResourceCandidates<T extends ResourceCandidate>(
  resourceType: string,
  candidates: readonly T[]
): ResourceResolution<T> {
  if (candidates.length === 0) return { status: "missing", resourceType, candidates: [] };
  if (candidates.length === 1) return { status: "resolved", resourceType, resource: candidates[0]! };
  return { status: "ambiguous", resourceType, candidates: [...candidates] };
}
