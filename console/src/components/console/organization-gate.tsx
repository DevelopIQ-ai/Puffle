"use client";

import { PuffleMark as BrandMark } from "@/components/puffle-mark";
import { useIdentityAuth, useIdentityOrganization, useIdentityOrganizationList, useIdentityUser } from "@/lib/identity";
import { selfhostIdentity } from "@/lib/identity-flag";
import { refreshSelfhostSession, useSelfhostSession } from "@/lib/selfhost-auth-client";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { ChevronRightIcon } from "@/components/ui/icons";
import { Spinner } from "@/components/ui/spinner";
import { PuffleLoadingScreen } from "@/components/puffle-loading";
import {
  configureConsoleApiSessionToken,
  createOrganization,
  getCompanyOrganization,
  getOrganization,
  previewSessionToken,
  type ConsoleApiSessionToken
} from "@/lib/console-api";
import { BILLING_SETTINGS } from "@/lib/edition-flags";
import { DeleteAccountButton } from "@/components/console/account-pane";

const workspaceNameMaxLength = 60;

// Shared with the onboarding screens that follow this gate, so signing in and
// setting up read as one flow.
const GATE_MAIN_CLASS = "min-h-screen w-full bg-background flex items-center justify-center font-sans px-6 sm:px-12 py-12 sm:py-16";
const GATE_TITLE_CLASS = "text-display text-[#3F3F3F] dark:text-[color:var(--puffle-text)]";
const GATE_COPY_CLASS = "text-body text-[#71717A] dark:text-[color:var(--puffle-text-muted)] mt-2.5 max-w-[400px] text-balance";
const GATE_LABEL_CLASS = "text-action text-[#3F3F3F] dark:text-[color:var(--puffle-text)]";
const GATE_INPUT_CLASS = "h-10 w-full rounded-[8px] border border-[#E5E5E5] dark:border-[var(--puffle-border-strong)] bg-card px-3 text-body text-[#18181B] dark:text-[color:var(--puffle-text)] placeholder:text-[#A1A1AA] dark:placeholder:text-[color:var(--puffle-text-muted)] shadow-2xs outline-none transition-colors focus-visible:border-[#A1A1AA] dark:focus-visible:border-[var(--puffle-border-strong)] focus-visible:ring-2 focus-visible:ring-foreground/15";
const GATE_PRIMARY_BUTTON_CLASS = "w-full inline-flex items-center justify-center gap-2 rounded-[8px] !bg-puffle-fill hover:!bg-puffle-fill/90 active:!bg-puffle-fill/80 !text-puffle-on-fill px-4 py-2.5 text-action shadow-sm hover:shadow-md active:scale-[0.99] transition-all disabled:opacity-50 disabled:cursor-default cursor-pointer border-none select-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-foreground";

function PuffleMark() {
  return (
    <div className="flex justify-center mb-5 sm:mb-6">
      <div className="size-12 rounded-[10px] bg-card border border-[#EAEAEA] dark:border-[var(--puffle-border)] flex items-center justify-center p-2.5 shadow-2xs">
        <BrandMark aria-hidden="true" className="size-6 object-contain" />
      </div>
    </div>
  );
}
const workspaceSuffix = "'s workspace";

function suggestedWorkspaceName(fullName: string | null | undefined): string {
  const name = fullName?.trim() ?? "";
  if (name.length === 0) return "My workspace";
  return `${name.slice(0, workspaceNameMaxLength - workspaceSuffix.length)}${workspaceSuffix}`;
}

/**
 * The console has one kind of workspace, an organization, because an
 * organization is what usage is billed to. So a signed-in person who is in none
 * has nothing to open: they create one here, and every route below this gate can
 * then rely on there being an organization to scope its reads and writes to.
 *
 * Someone who was invited and has exactly one membership but no active one is
 * put into it without being asked; only a person in several is asked to pick.
 *
 * Someone with a verified work address belongs in their company's organization,
 * which the server places them in on request. That placement is asked for before
 * the create form is offered, because the Clerk webhook that also does it can
 * arrive a minute after signup, and a form shown in that minute invites a second
 * workspace the server then refuses.
 */
/** `returnTo` is where a newly opened or created workspace lands; the console home by default. */
export function OrganizationGate({ children, singleTenant = false, returnTo = "/?new=1" }: { children: ReactNode; singleTenant?: boolean; returnTo?: string }) {
  return selfhostIdentity ? <SelfhostSessionGate><WorkspaceOrganizationGate singleTenant={singleTenant} returnTo={returnTo}>{children}</WorkspaceOrganizationGate></SelfhostSessionGate>
    : <WorkspaceOrganizationGate singleTenant={singleTenant} returnTo={returnTo}>{children}</WorkspaceOrganizationGate>;
}

function SelfhostSessionGate({ children }: { children: ReactNode }) {
  const { error, isPending } = useSelfhostSession();
  if (error === null) return <>{children}</>;
  return <main className={GATE_MAIN_CLASS}><section>
    <PuffleMark />
    <p className={GATE_COPY_CLASS} role="alert">Could not verify your session. Check your connection and try again.</p>
    <button type="button" className={`${GATE_PRIMARY_BUTTON_CLASS} mt-4`} disabled={isPending}
      onClick={() => { void refreshSelfhostSession(); }}>{isPending ? "Retrying..." : "Retry"}</button>
  </section></main>;
}

function WorkspaceOrganizationGate({ children, singleTenant, returnTo }: { children: ReactNode; singleTenant: boolean; returnTo: string }) {
  const previewOrganizationId = process.env.NEXT_PUBLIC_PUFFLE_PREVIEW_CLERK_ORGANIZATION_ID;
  const { getToken } = useIdentityAuth();
  const sessionToken = useMemo(
    () => previewSessionToken(getToken, previewOrganizationId),
    [getToken, previewOrganizationId]
  );
  const { isLoaded: organizationLoaded, organization } = useIdentityOrganization();
  const { isLoaded, setActive, userMemberships } = useIdentityOrganizationList();
  const { isLoaded: userLoaded, user } = useIdentityUser();
  const [personalName, setPersonalName] = useState("");
  const [workspaceName, setWorkspaceName] = useState("");
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [previewActivationFailed, setPreviewActivationFailed] = useState(false);
  const [configuredTokenProvider, setConfiguredTokenProvider] = useState<{ provider: ConsoleApiSessionToken } | null>(null);
  const [companyPlacement, setCompanyPlacement] = useState<"unknown" | "opening" | "none">("unknown");
  const [workspaceClaimed, setWorkspaceClaimed] = useState(false);
  const [activeWorkspace, setActiveWorkspace] = useState<{ id: string; state: "ready" | "claimed" | "error" } | null>(null);
  const previewActivationAttempt = useRef<string | null>(null);
  const companyPlacementAsked = useRef(false);
  const soleMembershipAttempt = useRef<string | null>(null);
  const [soleMembershipFailed, setSoleMembershipFailed] = useState(false);
  const nameSuggested = useRef(false);
  const workspaceNameEdited = useRef(false);

  useEffect(() => {
    const release = configureConsoleApiSessionToken(sessionToken);
    setConfiguredTokenProvider({ provider: sessionToken });
    return release;
  }, [sessionToken]);

  useEffect(() => {
    if (
      typeof previewOrganizationId !== "string"
      || previewOrganizationId.length === 0
      || !organizationLoaded
      || !isLoaded
      || organization?.id === previewOrganizationId
      || previewActivationAttempt.current === previewOrganizationId
    ) return;

    previewActivationAttempt.current = previewOrganizationId;
    setPreviewActivationFailed(false);
    void setActive({ organization: previewOrganizationId }).catch(() => {
      setPreviewActivationFailed(true);
    });
  }, [isLoaded, organization?.id, organizationLoaded, previewOrganizationId, setActive]);

  const memberships = userMemberships?.data ?? [];
  const soleMembershipOrganizationId = memberships.length === 1 ? memberships[0].organization.id : null;

  useEffect(() => {
    if (
      (typeof previewOrganizationId === "string" && previewOrganizationId.length > 0)
      || !organizationLoaded
      || (organization !== null && organization !== undefined)
      || !isLoaded
      || userMemberships?.isLoading
      || soleMembershipOrganizationId === null
      || soleMembershipAttempt.current === soleMembershipOrganizationId
    ) return;

    soleMembershipAttempt.current = soleMembershipOrganizationId;
    setSoleMembershipFailed(false);
    void setActive({ organization: soleMembershipOrganizationId }).catch(() => {
      setSoleMembershipFailed(true);
    });
  }, [
    isLoaded,
    organization,
    organizationLoaded,
    previewOrganizationId,
    setActive,
    soleMembershipOrganizationId,
    userMemberships?.isLoading
  ]);

  useEffect(() => {
    if (!userLoaded || nameSuggested.current) return;
    nameSuggested.current = true;
    const nextPersonalName = user?.fullName?.trim() ?? "";
    setPersonalName(nextPersonalName);
    setWorkspaceName(suggestedWorkspaceName(nextPersonalName));
  }, [user?.fullName, userLoaded]);

  const previewing = typeof previewOrganizationId === "string" && previewOrganizationId.length > 0;
  const membershipsKnown = organizationLoaded && isLoaded && userLoaded && userMemberships?.isLoading !== true;
  const noWorkspaceYet = !previewing
    && configuredTokenProvider?.provider === sessionToken
    && membershipsKnown
    && (organization === null || organization === undefined)
    && (userMemberships?.data ?? []).length === 0;

  useEffect(() => {
    if (selfhostIdentity || !noWorkspaceYet || companyPlacementAsked.current) return;
    companyPlacementAsked.current = true;
    void (async () => {
      try {
        const { companyOrganizationId, workspaceClaimed: claimed } = await getCompanyOrganization();
        setWorkspaceClaimed(claimed);
        if (companyOrganizationId === null) {
          setCompanyPlacement("none");
          return;
        }
        setCompanyPlacement("opening");
        await setActive({ organization: companyOrganizationId });
        window.location.assign(returnTo);
      } catch {
        setCompanyPlacement("none");
      }
    })();
  }, [noWorkspaceYet, returnTo, setActive]);

  useEffect(() => {
    if (selfhostIdentity && userLoaded && user === null) window.location.assign("/sign-in");
  }, [userLoaded, user]);

  useEffect(() => {
    if (!singleTenant || previewing || !organization?.id || configuredTokenProvider?.provider !== sessionToken) return;
    const id = organization.id;
    let cancelled = false;
    void getOrganization({ fresh: true }).then(() => {
      if (!cancelled) setActiveWorkspace({ id, state: "ready" });
    }).catch((cause: unknown) => {
      if (!cancelled) setActiveWorkspace({ id, state: cause instanceof Error && cause.message === "workspace_exists" ? "claimed" : "error" });
    });
    return () => { cancelled = true; };
  }, [singleTenant, previewing, organization?.id, configuredTokenProvider, sessionToken]);

  if (previewing) {
    if (previewActivationFailed) {
      return (
        <GateNotice label="Could not open this preview workspace. Refresh the page or ask the PR author to check access." waiting={false} />
      );
    }
    if (
      !organizationLoaded
      || organization?.id !== previewOrganizationId
      || configuredTokenProvider?.provider !== sessionToken
    ) {
      return <GateNotice label="Opening this preview workspace..." />;
    }
    return <>{children}</>;
  }

  if (configuredTokenProvider?.provider !== sessionToken) return <GateNotice label="Loading your workspace..." />;
  if (!organizationLoaded) return <GateNotice label="Loading your workspace..." />;
  if (organization !== null && organization !== undefined) {
    if (singleTenant) {
      if (activeWorkspace?.id !== organization.id) return <GateNotice label="Loading your workspace..." />;
      if (activeWorkspace.state === "claimed") return <ClaimedWorkspaceNotice />;
      if (activeWorkspace.state === "error") return <GateNotice label="Could not open this workspace. Refresh the page to try again." waiting={false} />;
    }
    return <>{children}</>;
  }
  if (!isLoaded || !userLoaded || userMemberships?.isLoading) return <GateNotice label="Loading your workspace..." />;

  if (selfhostIdentity) return <GateNotice label="Ask your administrator for an invitation to this workspace." waiting={false} />;

  if (memberships.length === 0 && companyPlacement !== "none") {
    return <GateNotice label={companyPlacement === "opening" ? "Opening your company workspace..." : "Loading your workspace..."} />;
  }
  if (soleMembershipOrganizationId !== null && !soleMembershipFailed) {
    return <GateNotice label="Loading your workspace..." />;
  }

  if (memberships.length === 0 && workspaceClaimed) {
    return <ClaimedWorkspaceNotice />;
  }

  if (memberships.length > 0) {
    return (
      <main className={GATE_MAIN_CLASS}>
        <section aria-labelledby="pick-org-title" className="w-full max-w-[420px] flex flex-col items-center text-center">
          <PuffleMark />
          <h1 className={GATE_TITLE_CLASS} id="pick-org-title">Choose a workspace</h1>
          <p className={GATE_COPY_CLASS}>
            {memberships.length === 1
              ? "You belong to a workspace. Open it to continue."
              : `You belong to ${memberships.length} workspaces. Pick the one to open.`}
          </p>
          {/* Reserved for up to two lines of error, shown or not */}
          <div className="min-h-[2.625rem] pt-3">
            {error !== null ? <p className="text-caption text-destructive" role="alert">{error}</p> : null}
          </div>
          <div className="w-full flex flex-col gap-2">
            {memberships.map((membership) => (
              <button
                className="group w-full flex items-center justify-between gap-3 rounded-[10px] border border-[#E5E5E5] dark:border-[var(--puffle-border)] bg-card px-4 py-3 text-left text-item-title text-[#18181B] dark:text-[color:var(--puffle-text)] shadow-2xs transition-colors hover:bg-chip-fill disabled:opacity-50 disabled:cursor-default cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-foreground"
                disabled={creating}
                key={membership.organization.id}
                onClick={() => {
                  setCreating(true);
                  setError(null);
                  void setActive({ organization: membership.organization.id })
                    .then(() => window.location.assign(returnTo))
                    .catch(() => {
                      setError("Could not open that workspace. Try again.");
                      setCreating(false);
                    });
                }}
                type="button"
              >
                <span className="min-w-0 truncate">{membership.organization.name}</span>
                <ChevronRightIcon
                  aria-hidden="true"
                  className="size-4 shrink-0 text-[#A1A1AA] transition-transform group-hover:translate-x-0.5"
                />
              </button>
            ))}
          </div>
        </section>
      </main>
    );
  }

  return (
    <main className={GATE_MAIN_CLASS}>
      <section aria-labelledby="create-org-title" className="w-full max-w-[420px] flex flex-col items-center text-center">
        <PuffleMark />
        <h1 className={GATE_TITLE_CLASS} id="create-org-title">Create your workspace</h1>
        <p className={GATE_COPY_CLASS}>
          Your team&apos;s chats, memory{BILLING_SETTINGS ? " and billing" : ""} live here.
        </p>
        {/* Reserved for up to two lines of error, shown or not */}
        <div className="min-h-[2.625rem] pt-3">
          {error !== null ? <p className="text-caption text-destructive" role="alert">{error}</p> : null}
        </div>
        <form
          className="w-full flex flex-col gap-4 text-left"
          onSubmit={(event) => {
            event.preventDefault();
            const wanted = workspaceName.trim();
            if (wanted.length < 2) return;
            setCreating(true);
            setError(null);
            void (async () => {
              try {
                const submittedName = personalName.trim();
                if (user && submittedName.length > 0 && submittedName !== user.fullName?.trim()) {
                  const [firstName, ...lastName] = submittedName.split(/\s+/u);
                  await user.update({ firstName, lastName: lastName.join(" ") });
                }
                const clerkOrgId = await createOrganization(wanted);
                // Everything below reads the session's active organization, so
                // the new one has to become active before the console can open
                // it, and its own database is created on that first read.
                await setActive({ organization: clerkOrgId });
                window.location.assign(returnTo);
              } catch (cause) {
                if (cause instanceof Error && cause.message === "already_in_organization") {
                  await userMemberships?.revalidate().catch(() => undefined);
                  setError("You already belong to a workspace. Refresh the page to open it.");
                } else if (cause instanceof Error && cause.message === "workspace_exists") {
                  setWorkspaceClaimed(true);
                  setError(null);
                } else {
                  setError(cause instanceof Error ? cause.message : "That did not work.");
                }
                setCreating(false);
              }
            })();
          }}
        >
          <label className="flex flex-col gap-1.5">
            <span className={GATE_LABEL_CLASS}>Your name</span>
            <input
              autoComplete="name"
              className={GATE_INPUT_CLASS}
              maxLength={80}
              onChange={(event) => {
                const nextPersonalName = event.target.value;
                setPersonalName(nextPersonalName);
                if (!workspaceNameEdited.current) setWorkspaceName(suggestedWorkspaceName(nextPersonalName));
              }}
              placeholder="Ada Lovelace"
              value={personalName}
            />
          </label>
          <label className="flex flex-col gap-1.5">
            <span className={GATE_LABEL_CLASS}>Workspace name</span>
            <input
              className={GATE_INPUT_CLASS}
              maxLength={workspaceNameMaxLength}
              onChange={(event) => {
                workspaceNameEdited.current = true;
                setWorkspaceName(event.target.value);
              }}
              placeholder="Acme"
              value={workspaceName}
            />
          </label>
          <button
            aria-busy={creating}
            className={`${GATE_PRIMARY_BUTTON_CLASS} mt-2`}
            disabled={creating || workspaceName.trim().length < 2}
            type="submit"
          >
            {creating ? <Spinner aria-hidden="true" className="size-3.5 shrink-0 motion-reduce:animate-none" /> : null}
            <span>{creating ? "Creating..." : "Create workspace"}</span>
          </button>
        </form>
        {!selfhostIdentity && <div className="pt-6"><DeleteAccountButton link /></div>}
      </section>
    </main>
  );
}

function ClaimedWorkspaceNotice() {
  return (
    <main className={GATE_MAIN_CLASS}>
      <section aria-labelledby="claimed-title" className="w-full max-w-[420px] flex flex-col items-center text-center">
        <PuffleMark />
        <h1 className={GATE_TITLE_CLASS} id="claimed-title">This instance already has a workspace</h1>
        <p className={GATE_COPY_CLASS}>Ask an administrator for an invitation to join it.</p>
      </section>
    </main>
  );
}

/** A wait shows Puffle hopping; a dead end shows the still mark over what to do next. */
function GateNotice({ label, waiting = true }: { label: string; waiting?: boolean }) {
  if (waiting) return <PuffleLoadingScreen label={label} />;
  return (
    <main className={GATE_MAIN_CLASS}>
      <section className="w-full max-w-[420px] flex flex-col items-center text-center">
        <PuffleMark />
        <p className={GATE_COPY_CLASS} role="status">{label}</p>
      </section>
    </main>
  );
}
