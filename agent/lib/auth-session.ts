// Self-host signs people in with its own accounts only. Replaces auth-session.ts in the self-host copy.
import { selfhostSession } from "./selfhost-session.ts";

export type RuntimeSession = {
  orgId: string | null;
  userId: string;
  clerkOrganizationId: string | null;
  clerkOrganizationRole: string | null;
  clerkOrganizationPermissions: readonly string[];
  clerkOrganizationSlug: string | null;
  selfhostSessionId?: string;
};

export async function verifySession(request: Request): Promise<RuntimeSession | null> {
  return selfhostSession(request);
}
