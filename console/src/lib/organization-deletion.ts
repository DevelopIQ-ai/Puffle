/**
 * What an admin types to confirm deleting the organization: the word delete
 * and the org's exact name. The browser and the server check the same phrase.
 */
export function organizationDeletionPhrase(name: string): string {
  return `delete ${name}`;
}

/** These stores have no complete, verified workspace-erasure implementation. */
const ERASURE_BLOCKERS = Object.freeze([
  "workflow_history",
  "saved_computers_and_browsers",
  "outstanding_upload_capabilities"
] as const);

export const ORGANIZATION_ERASURE_UNAVAILABLE_MESSAGE =
  "Workspace deletion is unavailable because complete removal of conversation history, saved computers and uploads cannot yet be confirmed.";

export function organizationErasureBlockers(): readonly string[] {
  return ERASURE_BLOCKERS;
}
