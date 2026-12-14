/**
 * How puffle models connections on the embedded Executor. One deployed app is
 * one connector (integration slug = app slug); one profile per (app, subject)
 * is one connection row. The subject is `org` for a shared connection and the
 * verified member's identity for a personal one. Account credentials never
 * leave the tenant database through this module; only safe metadata does.
 */
import type { TenantExecutor } from "./tenant.ts";
import { SHARED_PROFILE_SUBJECT } from "./tenant.ts";
import type {
  AccountId,
  AppId,
  OwnerId,
  ProfileId,
} from "../../../vendor/executor/packages/sdk/src/contracts/shared.ts";

export { SHARED_PROFILE_SUBJECT };

/** puffle's apps, providers and shared accounts all live under one owner. */
export const PUFFLE_OWNER = "puffle";

/**
 * The account owner belonging to one profile subject. Shared accounts live
 * under puffle's owner with the app; personal accounts live under the member's
 * subject so no other member can list or read them.
 */
export const accountOwnerForSubject = (subject: string): string =>
  subject === SHARED_PROFILE_SUBJECT ? PUFFLE_OWNER : subject;

export interface V2App {
  readonly id: string;
  readonly owner: string;
  readonly name: string;
  readonly slug: string;
  readonly activeDeployment: string | null;
  readonly requirements: {
    readonly accounts: Readonly<Record<
      string,
      {
        readonly provider: string;
        readonly definition: {
          readonly name: string;
          readonly auth: Readonly<Record<string, unknown>>;
        };
        readonly cardinality: "one" | "many";
      }
    >>;
  };
}

export interface V2Profile {
  readonly id: string;
  readonly app: string;
  readonly owner: string;
  readonly subject: string;
  readonly name: string | null;
  readonly enabled: boolean;
  readonly status: "pending" | "ready" | "needs-setup" | "failed" | "disabled" | "removing" | "removed";
  readonly revision: number;
  readonly accounts: Readonly<Record<string, string | readonly string[]>>;
}

export interface V2Account {
  readonly id: string;
  readonly provider: string;
  readonly method: string;
  readonly label: string;
  readonly owner: string;
  readonly createdAt: number;
}

export interface V2Tool {
  readonly name: string;
  readonly title?: string;
  readonly description?: string;
  readonly inputSchema?: Record<string, unknown>;
  readonly outputSchema?: Record<string, unknown>;
  readonly readOnly?: boolean;
  readonly readOnlyVerified?: boolean;
  readonly annotations?: {
    readonly readOnlyHint?: boolean;
    readonly destructiveHint?: boolean;
    readonly idempotentHint?: boolean;
    readonly openWorldHint?: boolean;
  };
}

export interface V2ToolPage {
  readonly profile?: string;
  readonly deployment: string;
  readonly items: readonly V2Tool[];
  readonly next?: string;
}

export type V2Executor = TenantExecutor["executor"];

/** Whether an error from the SDK carries a machine-readable tag. */
export const v2ErrorTag = (error: unknown): string | undefined =>
  typeof error === "object" && error !== null && "_tag" in error && typeof (error as { _tag: unknown })._tag === "string"
    ? (error as { _tag: string })._tag
    : undefined;

export const isV2Tag = (error: unknown, ...tags: string[]) => {
  const tag = v2ErrorTag(error);
  return tag !== undefined && tags.includes(tag);
};

/** Every app deployed under puffle's owner. */
export const listConnectorApps = async (executor: V2Executor): Promise<V2App[]> => [
  ...(await executor.apps.list({ owner: PUFFLE_OWNER as OwnerId })),
];

export const connectorAppBySlug = async (executor: V2Executor, slug: string): Promise<V2App | undefined> =>
  (await listConnectorApps(executor)).find((app) => app.slug === slug);

/**
 * Deploy connector source under puffle's owner. Updating an app requires its
 * ID; the SDK rejects creating another app with an existing owner's name.
 */
export const deployConnector = async (
  executor: V2Executor,
  input: { readonly name: string; readonly app?: string; readonly files: ReadonlyArray<{ path: string; content: string }> },
): Promise<{ app: V2App; deployment: unknown }> =>
  (await executor.apps.deploy({
    owner: PUFFLE_OWNER as OwnerId,
    ...(input.app === undefined ? { name: input.name } : { app: input.app as AppId }),
    files: input.files,
  })) as {
    app: V2App;
    deployment: unknown;
  };

/** The profiles a subject may see or call on one app: its own plus the org's shared rows. */
export const subjectProfiles = async (executor: V2Executor, app: string, subject: string): Promise<V2Profile[]> => {
  const own = await executor.apps.profiles.list({
    app: app as AppId,
    owner: PUFFLE_OWNER as OwnerId,
    subject,
  });
  const shared =
    subject === SHARED_PROFILE_SUBJECT
      ? []
      : await executor.apps.profiles.list({
          app: app as AppId,
          owner: PUFFLE_OWNER as OwnerId,
          subject: SHARED_PROFILE_SUBJECT,
        });
  return [...own, ...shared];
};

/** The single profile puffle keeps per (app, subject); the newest wins if a retry duplicated. */
export const subjectProfile = (profiles: readonly V2Profile[], subject: string): V2Profile | undefined =>
  [...profiles]
    .filter((profile) => profile.subject === subject)
    .sort((a, b) => b.revision - a.revision || b.id.localeCompare(a.id))[0];

/**
 * Find or create the subject's one profile on an app, then reconcile it so its
 * status is current. New profiles start pending with empty account selections.
 */
export const ensureSubjectProfile = async (
  executor: V2Executor,
  app: V2App,
  subject: string,
): Promise<V2Profile> => {
  const existing = subjectProfile(await subjectProfiles(executor, app.id, subject), subject);
  if (existing !== undefined) return existing;
  const created = (await executor.apps.profiles.create({
    app: app.id as AppId,
    owner: app.owner as OwnerId,
    subject,
    accounts: {},
    idempotencyKey: `puffle-connect-${app.id}-${subject}`,
  })) as V2Profile;
  return (await executor.apps.profiles.reconcile({
    app: app.id as AppId,
    profile: created.id as ProfileId,
  })) as V2Profile;
};

/** Select accounts on the subject's profile for each declared slot, then reconcile. */
export const selectProfileAccounts = async (
  executor: V2Executor,
  profile: V2Profile,
  accounts: Record<string, string | string[]>,
): Promise<V2Profile> => {
  const current = (await executor.apps.profiles.get({
    app: profile.app as AppId,
    profile: profile.id as ProfileId,
  })) as V2Profile;
  const updated = (await executor.apps.profiles.update({
    app: profile.app as AppId,
    profile: profile.id as ProfileId,
    expectedRevision: current.revision,
    accounts: { ...current.accounts, ...accounts } as Record<string, string | string[]> as never,
  })) as V2Profile;
  return (await executor.apps.profiles.reconcile({
    app: updated.app as AppId,
    profile: updated.id as ProfileId,
  })) as V2Profile;
};

/** All of a profile's tools across pagination. */
export const profileTools = async (
  executor: V2Executor,
  app: V2App,
  profile: V2Profile,
): Promise<V2Tool[]> => {
  const items: V2Tool[] = [];
  let cursor: string | undefined;
  do {
    const page = (await executor.tools.list({
      app: app.id as AppId,
      profile: profile.id as ProfileId,
      ...(cursor === undefined ? {} : { cursor: cursor as never }),
    })) as V2ToolPage;
    items.push(...page.items);
    cursor = page.next;
  } while (cursor !== undefined);
  return items;
};

/**
 * Remove a profile and release the accounts no remaining profile selects.
 * Accounts still in use elsewhere stay; a removal refused by active webhooks
 * or workflows is left for the operator.
 */
export const removeProfileAndUnusedAccounts = async (
  executor: V2Executor,
  profile: V2Profile,
): Promise<void> => {
  const selected = new Set(
    Object.values(profile.accounts).flatMap((value): string[] =>
      typeof value === "string" ? [value] : [...value],
    ),
  );
  await executor.apps.profiles.remove({
    app: profile.app as AppId,
    profile: profile.id as ProfileId,
  });
  if (selected.size === 0) return;
  const remaining = await executor.apps.profiles.list({
    app: profile.app as AppId,
    owner: profile.owner as OwnerId,
  });
  const stillUsed = new Set<string>(
    remaining
      .filter((candidate) => candidate.id !== profile.id)
      .flatMap((candidate) =>
        Object.values(candidate.accounts).flatMap((value) => (typeof value === "string" ? [value] : [...value])),
      ),
  );
  const accountOwner = accountOwnerForSubject(profile.subject);
  for (const account of selected) {
    if (stillUsed.has(account)) continue;
    try {
      await executor.accounts.remove({ account: account as AccountId, owner: accountOwner as OwnerId });
    } catch (error) {
      if (!isV2Tag(error, "AccountNotFound", "AccountWebhooksActive", "AccountWorkflowsActive")) throw error;
    }
  }
};
