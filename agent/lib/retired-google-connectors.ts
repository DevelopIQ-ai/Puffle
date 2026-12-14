import {
  accountOwnerForSubject,
  invalidateExecutorCatalog,
  listConnectorApps,
  PUFFLE_OWNER,
  type TenantExecutor,
} from "@puffle/executor";
import { retiredGoogleIntegration } from "./official-registrations.ts";

/** Workspaces whose retired Google connectors are fully gone, in this process. */
const removed = new Set<string>();

export function resetRetiredGoogleRemovalForTests(): void {
  removed.clear();
}

/**
 * Deletes the direct Google connectors the managed ones replaced, with every
 * member's account on them. Every executor opener runs it before handing the
 * executor out, until it has fully succeeded once for the workspace in this
 * process. Each saved account is deleted before the profile that selects it,
 * and a connector only after all of its profiles, so a failed deletion is
 * still referenced and retried on the next open, never orphaned. One failure
 * does not stop the others. It never fails
 * the open, and it takes no connector lock: callers may already hold one, and
 * nothing can connect to these connectors any more.
 *
 * Until a connector is gone, `refuseRetiredGoogleCall` and the inventory keep
 * it unlisted and uncallable.
 */
export async function removeRetiredGoogleConnectors(orgId: string, executor: TenantExecutor): Promise<void> {
  if (removed.has(orgId)) return;
  let complete = true;
  let changed = false;
  try {
    const apps = (await listConnectorApps(executor.executor)).filter(app => retiredGoogleIntegration(app.slug));
    for (const app of apps) {
      let appClear = true;
      try {
        const profiles = await executor.executor.apps.profiles.list({ app: app.id as never, owner: PUFFLE_OWNER as never });
        for (const profile of profiles) {
          if (profile.status === "removed") continue;
          // Accounts go first. The profile keeps their ids until it is
          // removed, so a failed deletion is found again on the next open.
          const owner = accountOwnerForSubject(profile.subject);
          const accounts = Object.values(profile.accounts).flatMap(value => typeof value === "string" ? [value] : [...value]);
          let accountsClear = true;
          for (const account of accounts) {
            try {
              await executor.executor.accounts.remove({ account: account as never, owner: owner as never });
              changed = true;
            } catch (cause) {
              accountsClear = false;
              warn(orgId, app.slug, cause);
            }
          }
          if (!accountsClear) {
            appClear = false;
            continue;
          }
          try {
            await executor.executor.apps.profiles.remove({ app: app.id as never, profile: profile.id as never });
            changed = true;
          } catch (cause) {
            appClear = false;
            warn(orgId, app.slug, cause);
          }
        }
        if (appClear) {
          await executor.executor.apps.remove({ app: app.id as never });
          changed = true;
        }
      } catch (cause) {
        appClear = false;
        warn(orgId, app.slug, cause);
      }
      complete &&= appClear;
    }
  } catch (cause) {
    complete = false;
    warn(orgId, null, cause);
  }
  if (changed) invalidateExecutorCatalog(orgId);
  if (complete) removed.add(orgId);
}

/** Why a retired Google connector cannot be set up or called. */
export const RETIRED_GOOGLE_MESSAGE = "This Google connection was replaced. Connect Google from Plugins.";

/** Refuses a retired Google connector at the executor's tool boundary, for listing and calls alike. */
export function refuseRetiredGoogleCall(integration: string): void {
  if (retiredGoogleIntegration(integration)) throw new Error(`${integration}: ${RETIRED_GOOGLE_MESSAGE}`);
}

function warn(orgId: string, integration: string | null, cause: unknown): void {
  console.warn("retired Google connector removal failed", {
    orgId, integration, error: cause instanceof Error ? cause.message.split("\n")[0] : "unknown",
  });
}
