// Self-host has no PR Previews, so nothing is ever a Preview organization, slot or lane.
// Replaces edition-preview.ts in the self-host copy.
export type PreviewSlackSlotId = "slot-1" | "slot-2" | "slot-3" | "slot-4";

export function assertPreviewOrganization(_clerkOrganizationId: string | undefined, _env: NodeJS.ProcessEnv = process.env): void {}

export async function assertPreviewNativeSlackLane(_input: unknown): Promise<boolean> {
  return false;
}

export async function assertPreviewSlackSlotAdmission(_input: unknown): Promise<boolean> {
  return false;
}
