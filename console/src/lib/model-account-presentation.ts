import type { ModelAccount } from "./console-api.ts";

export interface ModelAccountPresentation {
  action: "Checking" | "Connect" | "Manage";
  badge: string;
  description: string;
  connected: boolean;
}

export function sameModelAccount(left: ModelAccount | null, right: ModelAccount): boolean {
  return left !== null &&
    left.status === right.status &&
    left.planType === right.planType &&
    left.serviceTier === right.serviceTier &&
    left.connectedAt === right.connectedAt &&
    left.lastErrorCode === right.lastErrorCode &&
    left.pendingRevocationToken === right.pendingRevocationToken &&
    left.pendingLoginId === right.pendingLoginId &&
    left.userCode === right.userCode &&
    left.verificationUri === right.verificationUri &&
    left.expiresAt === right.expiresAt &&
    left.selectedModel === right.selectedModel &&
    left.selectionErrorCode === right.selectionErrorCode &&
    left.selectedConnectionPrincipalId === right.selectedConnectionPrincipalId &&
    left.selectedConnectionState === right.selectedConnectionState &&
    left.modelOptions.length === right.modelOptions.length &&
    left.modelOptions.every((option, index) =>
      option.id === right.modelOptions[index]?.id && option.label === right.modelOptions[index]?.label
    ) && JSON.stringify(left.connections) === JSON.stringify(right.connections);
}

/**
 * A reconnect keeps the healthy generation usable, so the account reports
 * "replacing" rather than "pending" while the new device login runs. The
 * challenge belongs to the attempt, so the attempt is what decides whether a
 * sign-in link and code are on screen.
 */
export function modelAccountLoginInFlight(
  account: Pick<ModelAccount, "status" | "pendingLoginId"> | null
): boolean {
  return account !== null &&
    account.pendingLoginId !== null &&
    (account.status === "pending" || account.status === "replacing");
}

/**
 * A login worker records where the ceremony stopped. Reading that back is the
 * difference between an owner who can act and one who only sees "failed".
 */
export function modelAccountLoginFailureReason(lastErrorCode: string | null): string | null {
  switch (lastErrorCode) {
    case "codex_login_app_server_failed":
      return "Puffle could not start the Codex sign-in helper. Try again.";
    case "codex_login_challenge_failed":
      return "OpenAI did not issue a device code. Try again in a minute.";
    case "codex_login_authorization_failed":
      return "OpenAI did not approve this sign-in. Try again and approve it there.";
    case "codex_login_account_failed":
      return "OpenAI did not return a ChatGPT account for this sign-in.";
    case "codex_login_credential_failed":
    case "codex_login_activation_failed":
      return "The sign-in finished but the credential could not be stored. Try again.";
    case "codex_login_worker_lost":
      return "The sign-in window closed before it finished. Try again for a new code.";
    case "codex_login_timed_out":
      return "The last sign-in attempt expired before it was approved.";
    case "codex_login_cancelled":
      return "The last sign-in attempt was cancelled.";
    default:
      return null;
  }
}

export function modelAccountPresentation(
  account: Pick<ModelAccount, "status" | "serviceTier" | "selectedConnectionPrincipalId" | "selectedConnectionState" | "connections"> | null
): ModelAccountPresentation {
  if (account === null) {
    return {
      action: "Checking",
      badge: "checking",
      description: "Checking your Codex account.",
      connected: false
    };
  }

  const connections = account.connections ?? [];
  const selected = connections.find((connection) => connection.selected);
  const selectedReauthentication = selected?.reauthenticationRequired === true;
  const selectedState = selected !== undefined
    ? selected.available ? "available" : selectedReauthentication ? "unavailable" : "rate_limited"
    : account.selectedConnectionState ?? null;
  const selectedUnavailable = account.selectedConnectionPrincipalId !== null && selectedState === "unavailable";
  // Nothing selected means the roster is only a list to switch to; the caller's own account still counts.
  const ownAccountOnly = account.selectedConnectionPrincipalId === null;
  const linked = !selectedUnavailable && (selected !== undefined || selectedState === "available" || selectedState === "rate_limited" ||
    ((connections.length === 0 || ownAccountOnly) && (account.status === "active" || account.status === "replacing")));
  return {
    action: selectedUnavailable || linked ? "Manage" : "Connect",
    badge: selectedReauthentication
      ? "sign in again"
      : selectedUnavailable
      ? "unavailable"
      : selectedState === "rate_limited"
      ? "rate limited"
      : selectedState === "available"
        ? "connected"
        : statusLabel(account.status, account.serviceTier),
    description: selectedReauthentication
      ? "The selected Codex account needs a new sign-in. Reconnect it or choose another account."
      : selectedUnavailable
      ? "The selected Codex account is unavailable. Choose another account."
      : selected !== undefined
      ? selected.available === false
        ? "Limit reached. Choose another account."
        : `Puffle is using ${selected.you ? "your" : `${selected.name}'s`} Codex account.`
      : selectedState === "rate_limited"
        ? "Limit reached. Choose another account."
        : selectedState === "available"
          ? "Puffle is using the selected Codex account from your workspace."
      : ownAccountOnly && account.status === "active"
        ? "Your Codex account is connected."
      : accountDescription(account.status, account.serviceTier),
    connected: linked
  };
}

function statusLabel(status: ModelAccount["status"], serviceTier: ModelAccount["serviceTier"]): string {
  switch (status) {
    case "unlinked":
      return "not connected";
    case "pending":
      return "pending login";
    case "active":
      return "connected";
    case "replacing":
      return "reconnecting";
    case "reauthentication_required":
      return "reauthentication required";
    case "rate_limited":
      return "rate limited";
    case "revoking":
      return "disconnecting";
    case "disconnected":
      return serviceTier === "managed_pattystack" ? "not connected" : "disconnected";
    case "failed":
      return "failed";
    case "timed_out":
      return "sign-in expired";
    case "cancelled":
      return "sign-in cancelled";
    default:
      return status;
  }
}

function accountDescription(status: ModelAccount["status"], serviceTier: ModelAccount["serviceTier"]): string {
  switch (status) {
    case "unlinked":
      return "Connect your ChatGPT account to run tasks with Codex.";
    case "pending":
      return "Open the sign-in link and enter the code.";
    case "active":
      return "Puffle is using your Codex account.";
    case "replacing":
      return "Finish the new sign-in. Your current account keeps working.";
    case "reauthentication_required":
      return "Codex needs signing in again.";
    case "rate_limited":
      return "Codex is rate limited. Reconnect when it resets.";
    case "revoking":
      return "Disconnecting your Codex account.";
    case "disconnected":
      return serviceTier === "managed_pattystack"
        ? "Connect your ChatGPT account to run tasks with Codex."
        : "Connect Codex or use Puffle's included model.";
    case "failed":
      return "The connection failed. Try again, or use the included model.";
    case "timed_out":
      return "The sign-in expired before it was approved. Try again for a new code.";
    case "cancelled":
      return "The sign-in was cancelled. Try again when you are ready.";
    default:
      return "";
  }
}
