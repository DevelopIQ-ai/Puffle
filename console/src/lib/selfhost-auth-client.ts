"use client";

import { useSyncExternalStore } from "react";
import type { ConsoleApiSessionToken } from "./console-api";
import { publishSelfhostSessionChange, subscribeSelfhostSessionChanges } from "./selfhost-session-sync";
import { safeReturnBackUrl } from "./selfhost-return-url";

export interface SelfhostSessionData {
  user: { id: string; email: string; emailVerified: boolean; name: string; image?: string | null; createdAt: string };
  session: { id: string; userId: string; activeOrganizationId: string };
  organization: { id: string; name: string; logo: string | null };
}

interface SessionSnapshot {
  isPending: boolean;
  data: SelfhostSessionData | null;
  error: string | null;
}

const initial: SessionSnapshot = { isPending: true, data: null, error: null };
let snapshot = initial;
let revision = 0;
let request: Promise<void> | null = null;
let bearer: Promise<string | null> | null = null;
const subscribers = new Set<() => void>();

function emit(next: SessionSnapshot) {
  snapshot = next;
  for (const subscriber of subscribers) subscriber();
}

export function readSelfhostIdentity(): { userId: string | null; orgId: string | null } {
  return { userId: snapshot.data?.user.id ?? null, orgId: snapshot.data?.organization.id ?? null };
}

export function useSelfhostSession(): SessionSnapshot {
  return useSyncExternalStore((subscriber) => {
    subscribers.add(subscriber);
    return () => { subscribers.delete(subscriber); };
  }, () => snapshot, () => initial);
}

function validSession(value: unknown): value is SelfhostSessionData {
  if (!value || typeof value !== "object") return false;
  const data = value as Partial<SelfhostSessionData>;
  return typeof data.user?.id === "string" && data.user.id.length > 0 &&
    typeof data.user.email === "string" && typeof data.user.emailVerified === "boolean" && typeof data.user.name === "string" &&
    typeof data.user.createdAt === "string" && typeof data.session?.id === "string" &&
    data.session.userId === data.user.id && typeof data.organization?.id === "string" &&
    data.organization.id.length > 0 && data.session.activeOrganizationId === data.organization.id &&
    typeof data.organization.name === "string";
}

export function refreshSelfhostSession(): Promise<void> {
  if (request) return request;
  if (snapshot.error !== null) emit({ ...snapshot, isPending: true });
  const started = revision;
  const pending = (async () => {
    try {
      const response = await fetch("/api/auth/get-session", { credentials: "same-origin", cache: "no-store" });
      if (started !== revision) return;
      if (response.status === 401) {
        emit({ isPending: false, data: null, error: null });
        return;
      }
      if (!response.ok) throw new Error("Authentication is unavailable. Try again.");
      const data: unknown = await response.json();
      if (started !== revision) return;
      if (data === null) {
        emit({ isPending: false, data: null, error: null });
        return;
      }
      if (!validSession(data)) throw new Error("Authentication is unavailable. Try again.");
      emit({ isPending: false, data, error: null });
    } catch {
      if (started === revision) emit({ isPending: false, data: null, error: "Authentication is unavailable. Try again." });
    }
  })();
  request = pending;
  void pending.finally(() => { if (request === pending) request = null; });
  return pending;
}

export function invalidateSelfhostSession(): void {
  revision++;
  request = bearer = null;
  emit(initial);
}

/** Tokens are never persisted or reused across identity changes. */
export const selfhostSessionToken: ConsoleApiSessionToken = async (options) => {
  const expected = readSelfhostIdentity();
  if (!expected.userId || !expected.orgId ||
      (options?.organizationId && options.organizationId !== expected.orgId)) return null;
  if (bearer) return bearer;
  const started = revision;
  const pending = (async () => {
    const response = await fetch("/api/session-bearer", { credentials: "same-origin", cache: "no-store" });
    if (started !== revision) return null;
    if (response.status === 401 || response.status === 403) {
      invalidateSelfhostSession();
      void refreshSelfhostSession();
      return null;
    }
    if (!response.ok) throw new Error("Could not authenticate this request.");
    const data = await response.json() as { token?: unknown; userId?: unknown; orgId?: unknown };
    const current = readSelfhostIdentity();
    if (started !== revision) return null;
    if (data.userId !== expected.userId || data.orgId !== expected.orgId ||
        current.userId !== expected.userId || current.orgId !== expected.orgId) {
      invalidateSelfhostSession();
      void refreshSelfhostSession();
      return null;
    }
    return typeof data.token === "string" && data.token.length > 0 ? data.token : null;
  })();
  bearer = pending;
  try { return await pending; } finally { if (bearer === pending) bearer = null; }
};

export function watchSelfhostSession(): () => void {
  const refresh = () => { void refreshSelfhostSession(); };
  const changed = () => { invalidateSelfhostSession(); refresh(); };
  const visible = () => { if (document.visibilityState === "visible") refresh(); };
  const unsubscribe = subscribeSelfhostSessionChanges(changed);
  window.addEventListener("focus", refresh);
  document.addEventListener("visibilitychange", visible);
  refresh();
  return () => {
    unsubscribe();
    window.removeEventListener("focus", refresh);
    document.removeEventListener("visibilitychange", visible);
  };
}

export async function selfhostAuthRequest(
  path: "sign-in/email" | "self-host/setup" | "self-host/register" | "sign-out" | "update-user",
  body: Record<string, string>, headers: Record<string, string> = {}
): Promise<void> {
  const response = await fetch(`/api/auth/${path}`, {
    method: "POST", credentials: "same-origin", cache: "no-store",
    headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body)
  });
  if (!response.ok) throw new Error(response.status === 429
    ? "Too many attempts. Wait a minute and try again."
    : "That did not work. Check your details and try again.");
  invalidateSelfhostSession();
  publishSelfhostSessionChange();
  await refreshSelfhostSession();
  if (path !== "sign-out" && !snapshot.data) throw new Error("Your session could not be verified. Try signing in again.");
}

export async function updateSelfhostUser(userId: string, name: string): Promise<void> {
  if (readSelfhostIdentity().userId !== userId) throw new Error("Your account changed. Refresh and try again.");
  await selfhostAuthRequest("update-user", { name }, { "x-puffle-expected-user": userId });
}

export async function requestSelfhostEmailVerification(userId: string, email: string): Promise<void> {
  if (snapshot.data?.user.id !== userId || snapshot.data.user.email !== email) {
    throw new Error("Your account changed. Refresh and try again.");
  }
  let response: Response;
  try {
    response = await fetch("/api/auth/send-verification-email", {
      method: "POST", credentials: "same-origin", cache: "no-store",
      headers: { "content-type": "application/json", "x-puffle-expected-user": userId },
      body: JSON.stringify({ email, callbackURL: "/self-host/verify-email" })
    });
  } catch { throw new Error("Could not send verification email. Check your connection and try again."); }
  if (response.ok) return;
  if (response.status === 503) throw new Error("Ask your administrator to configure PUFFLE_AUTH_SMTP_URL and PUFFLE_AUTH_EMAIL_FROM for authentication email.");
  if (response.status === 429) throw new Error("Too many attempts. Wait a minute and try again.");
  throw new Error("Could not send verification email. Refresh your session and try again.");
}

export async function signOutSelfhost(options: { redirectUrl: string }): Promise<void> {
  await selfhostAuthRequest("sign-out", {});
  window.location.assign(safeReturnBackUrl(options.redirectUrl));
}
