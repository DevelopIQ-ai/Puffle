import { connectionResultScript as publishConnectionResult } from "@/lib/server/connection-result-script";
import { connectionResultDocument } from "@/lib/server/connection-result-page";
import { pathForConsoleView } from "@/lib/console-routes";
import { classifyConnectionError, connectionFailureMessage, connectionErrorPayload } from "../../../../../../../agent/lib/connection-errors";
import {
  consumeGitHubConnectionState,
  githubInstallations,
  githubInstallationDetails,
  githubInstallationAvailableToUser,
  githubInstallationToken,
  validGitHubInstallationId
} from "../../../../../../../agent/lib/official-registrations";
import { GITHUB_V2_BINDING } from "../../../../../../../agent/lib/github-connection-binding";
import { canManageOrgConfig, withConsoleOrg } from "@/lib/server/console";
import { finishExternalGitHub } from "@/lib/server/connections";

const messages: Record<string, string> = {
  github_bad_state: "This GitHub connection link is expired or invalid. Please start again from Puffle.",
  github_no_installation: "GitHub did not return an installation.",
  github_wrong_account: "This GitHub installation is not available to the GitHub user who started this connection.",
  github_not_validated: "GitHub could not verify this installation. Please try again.",
  github_executor_failed: "GitHub was installed, but Puffle could not add it to this workspace's executor."
};

/**
 * GitHub sends the selected installation here after the person chooses an
 * account and repositories. New connections require one-time state belonging
 * to the current Puffle org and Clerk user. Settings updates may refresh only
 * an existing account the caller can manage. In both cases, that user's GitHub
 * authorization must prove access before an installation token is stored.
 */
export async function GET(request: Request) {
  return withConsoleOrg(async (orgId, caller) => {
    const params = new URL(request.url).searchParams;
    const state = params.get("state");
    const installationId = params.get("installation_id") ?? params.get("installationId");
    if (!validGitHubInstallationId(installationId)) return page("github_no_installation");

    let stage = "validate_user_access";
    try {
      // GitHub's installation settings return without state after repository edits.
      // This path may refresh an existing account, never create or re-scope one.
      const updating = state === null && params.get("setup_action") === "update";
      const installed = updating
        ? (await githubInstallations(orgId)).find(value => value.installationId === installationId
          && value.status === "connected"
          && (value.owner === "org" ? canManageOrgConfig(caller) : value.clerkUserId === caller.userId))
        : undefined;
      if (updating && !installed) return page("github_bad_state");
      const acceptedState = updating && installed
        ? { owner: installed.owner, clerkUserId: caller.userId, expectedInstallationId: installationId,
            bindingId: GITHUB_V2_BINDING }
        : await consumeGitHubConnectionState(orgId, caller.userId, state);
      if (!acceptedState) {
        // The link was already used. A second visit (a reload, a retry, a
        // browser preloading the link) cannot tell whether that first visit
        // finished, so when this caller has the installation connected it
        // says the link was used and points back to Puffle, claiming neither
        // success nor failure, and tells no waiting card anything.
        const known = state === null || !/^[A-Za-z0-9_-]{43}$/u.test(state) ? undefined : (await githubInstallations(orgId)).find(value => value.installationId === installationId
          && value.status === "connected" && (value.owner === "org" ? canManageOrgConfig(caller) : value.clerkUserId === caller.userId));
        return known ? usedLink() : page("github_bad_state");
      }
      if (acceptedState.owner === "org" && !canManageOrgConfig(caller)) return page("github_bad_state");
      if (
        acceptedState.expectedInstallationId !== null
        && acceptedState.expectedInstallationId !== installationId
      ) {
        return page("github_wrong_account", state);
      }
      if (!await githubInstallationAvailableToUser(installationId, caller.userId)) {
        return page("github_wrong_account", state);
      }
      stage = "mint_installation_token";
      const token = await githubInstallationToken(installationId, { forceRefresh: true });
      stage = "read_installation";
      const details = await githubInstallationDetails(installationId, token.token);
      stage = "register_executor_connection";
      const saved = await finishExternalGitHub(orgId, caller, {
        installationId,
        ...(updating ? { refreshExisting: true } : {}),
        ...(acceptedState.bindingId ? { bindingId: acceptedState.bindingId } : {}),
        token: token.token,
        expiresAt: token.expiresAt,
        accountLabel: details.accountLabel ?? token.accountLabel,
        repositoryCount: details.repositoryCount,
        managementUrl: details.managementUrl
      }, { owner: acceptedState.owner, clerkUserId: acceptedState.clerkUserId });
      if (saved.status !== "connected") return page("github_executor_failed", state, connectionErrorPayload(saved).error);
      return success(saved.account, state);
    } catch (cause) {
      logGitHubConnectionFailure(stage, cause);
      return page("github_not_validated", state, connectionFailureMessage(classifyConnectionError(cause, { phase: stage === "register_executor_connection" ? "write" : "preflight", origin: "connection_service" }).code));
    }
  }, "/api/connections/github/callback");
}

/** Records a bounded failure classification without logging credentials or callback data. */
function logGitHubConnectionFailure(stage: string, cause: unknown): void {
  console.error("github connection callback failed", { stage,
    code: classifyConnectionError(cause, { phase: stage === "register_executor_connection" ? "write" : "preflight", origin: "connection_service" }).code });
}

function success(account: string | null, state: string | null): Response {
  const detail = account === null
    ? "The repositories you selected are now available to Puffle."
    : `The repositories selected for ${account} are now available to Puffle.`;
  return new Response(document("GitHub connected", detail, false, state, "connected"), {
    status: 200,
    headers: { "content-type": "text/html; charset=utf-8" }
  });
}

function usedLink(): Response {
  return new Response(document("This link was already used",
    "Return to Puffle to see whether GitHub is connected. If it is not, start again from the card or Plugins.", false, null, "connected"), {
    status: 200,
    headers: { "content-type": "text/html; charset=utf-8" }
  });
}

function page(error: string, state: string | null = null, message?: string): Response {
  return new Response(document("Connection failed", message ?? messages[error] ?? "Something went wrong.", true, state, "failed"), {
    status: 400,
    headers: { "content-type": "text/html; charset=utf-8" }
  });
}

/**
 * The GitHub App must return in its own tab. Notify the Plugins card over a
 * same-origin channel so it can distinguish a failed extra installation from
 * the workspace's already-connected GitHub accounts.
 */
function connectionResultScript(
  state: string | null,
  outcome: "connected" | "failed",
  message: string | null
): string {
  if (state === null || !/^[A-Za-z0-9_-]{43}$/u.test(state)) return "";
  return publishConnectionResult("puffle-github-connect", { state, outcome, message });
}

function document(
  title: string,
  message: string,
  failed: boolean,
  state: string | null = null,
  outcome: "connected" | "failed" = "failed"
): string {
  const script = connectionResultScript(state, outcome, failed ? message : null);
  return connectionResultDocument({
    title,
    message,
    failed,
    script,
    // A repository update from GitHub's settings has no waiting Puffle tab to
    // tell, so it keeps this confirmation instead of closing without a word.
    returnPath: script === "" ? undefined : pathForConsoleView("connections")
  });
}
