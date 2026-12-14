"use client";

// Self-host identity comes from its own account session. Replaces identity.ts in the self-host copy.
import type { ConsoleApiSessionToken } from "./console-api";

export interface IdentityAuth {
  isLoaded: boolean;
  userId: string | null;
  orgId: string | null;
  /** Self-host keeps the role on the server session, so the browser has none. */
  orgRole: string | null;
  getToken: ConsoleApiSessionToken;
}

export interface IdentityUser {
  id: string;
  hasImage: boolean;
  imageUrl: string | null;
  fullName: string | null;
  firstName: string | null;
  createdAt: Date | null;
  unsafeMetadata: Record<string, unknown>;
  primaryEmailAddress: { emailAddress: string } | null;
  update: (profile: { firstName: string; lastName: string }) => Promise<unknown>;
  reload: () => Promise<unknown>;
}

export interface IdentityOrganization {
  id: string;
  name: string;
  hasImage: boolean;
  imageUrl: string | null;
  reload: () => Promise<unknown>;
}

export interface IdentityMembership {
  organization: { id: string; name: string };
}

export interface IdentityOrganizationList {
  isLoaded: boolean;
  setActive: (options: { organization: string | null }) => Promise<void>;
  userMemberships: {
    data: IdentityMembership[];
    isLoading: boolean;
    revalidate: () => Promise<unknown>;
  };
}

export {
  useSelfhostIdentityAuth as useIdentityAuth,
  useSelfhostIdentityUser as useIdentityUser,
  useSelfhostIdentityOrganization as useIdentityOrganization,
  useSelfhostIdentityOrganizationList as useIdentityOrganizationList,
  useSelfhostIdentitySignOut as useIdentitySignOut,
  useSelfhostIdentityCurrent as useIdentityCurrent
} from "./identity-selfhost";
