"use client";

import { useCallback, useMemo } from "react";
import { useToast } from "@/components/ui/toast-indicator";
import type { IdentityAuth, IdentityOrganization, IdentityOrganizationList, IdentityUser } from "./identity";
import {
  readSelfhostIdentity, refreshSelfhostSession, selfhostSessionToken, signOutSelfhost,
  updateSelfhostUser, useSelfhostSession
} from "./selfhost-auth-client";

export function useSelfhostIdentityAuth(): IdentityAuth {
  const { isPending, data, error } = useSelfhostSession();
  return { isLoaded: !isPending && error === null, userId: data?.user.id ?? null, orgId: data?.organization.id ?? null, orgRole: null, getToken: selfhostSessionToken };
}

export function useSelfhostIdentityUser(): { isLoaded: boolean; user: IdentityUser | null } {
  const { isPending, data, error } = useSelfhostSession();
  const user = useMemo<IdentityUser | null>(() => data ? {
    id: data.user.id,
    hasImage: !!data.user.image,
    imageUrl: data.user.image ?? null,
    fullName: data.user.name,
    firstName: data.user.name.split(" ")[0] ?? null,
    createdAt: new Date(data.user.createdAt),
    unsafeMetadata: {},
    primaryEmailAddress: { emailAddress: data.user.email },
    update: ({ firstName, lastName }) => updateSelfhostUser(data.user.id, `${firstName} ${lastName}`.trim()),
    reload: refreshSelfhostSession
  } : null, [data]);
  return { isLoaded: !isPending && error === null, user };
}

export function useSelfhostIdentityOrganization(): { isLoaded: boolean; organization: IdentityOrganization | null } {
  const { isPending, data, error } = useSelfhostSession();
  const organization = useMemo<IdentityOrganization | null>(() => data ? {
    id: data.organization.id, name: data.organization.name,
    hasImage: !!data.organization.logo, imageUrl: data.organization.logo,
    reload: refreshSelfhostSession
  } : null, [data]);
  return { isLoaded: !isPending && error === null, organization };
}

const setActive: IdentityOrganizationList["setActive"] = async ({ organization }) => {
  if (organization !== readSelfhostIdentity().orgId) throw new Error("This installation has one workspace.");
  await refreshSelfhostSession();
};

export function useSelfhostIdentityOrganizationList(): IdentityOrganizationList {
  const { isPending, data, error } = useSelfhostSession();
  const memberships = useMemo(() => data ? [{ organization: { id: data.organization.id, name: data.organization.name } }] : [], [data]);
  return { isLoaded: !isPending && error === null, setActive, userMemberships: { data: memberships, isLoading: isPending || error !== null, revalidate: refreshSelfhostSession } };
}

export function useSelfhostIdentitySignOut() {
  const { showToast } = useToast();
  return useCallback(async (options: { redirectUrl: string }) => {
    try { await signOutSelfhost(options); }
    catch { showToast("Could not sign out. Check your connection and try again.", "error"); }
  }, [showToast]);
}
export function useSelfhostIdentityCurrent() { return readSelfhostIdentity; }
