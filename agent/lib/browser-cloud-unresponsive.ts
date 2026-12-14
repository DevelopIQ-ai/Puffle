/**
 * What a cloud browser that stopped answering looks like to the code around it.
 * The relay names why it never became ready, the lifecycle decides whether the
 * browser is dead, and the tool tells the model. This file holds only the shared
 * vocabulary, so the three can agree without importing each other.
 */

export const BROWSER_UNRESPONSIVE_CODE = "browser_unresponsive";

/** Safe recovery information for the owner viewer. Addresses omit query strings and fragments. */
export interface BrowserRecovery {
  readonly state: "needed" | "restarted";
  readonly scope: "page" | "browser";
  readonly page?: string;
  /** The previous safe address was opened in a fresh owned tab. No website actions were replayed. */
  readonly restored?: true;
}

export class BrowserRecoveryRequired extends Error {
  readonly code = "browser_recovery_required";
  constructor(readonly recovery: BrowserRecovery) {
    super("The browser is still not responding, and this script did not run. "
      + "Make one more browser call. It checks the browser again and restarts what stays unresponsive. "
      + "Observe the website before continuing, and do not repeat an action that may have changed it.");
  }
}

/**
 * The pane keeps a line to the browser it opened. A restart, a replacement or a
 * failed start can leave that line dead while the person still sees the pane, and
 * the model has no other way to learn it. Every result that follows one of those
 * carries this sentence.
 */
export const BROWSER_PANE_NOTE =
  "Make one more browser call before you give up. It checks the browser again and starts a new one if needed. "
  + "The visible browser pane checks and reconnects automatically. "
  + "Wait for a later successful browser call before directing the person to use it. "
  + "Make a fresh read-only observation before continuing, and never replay an action whose outcome is unknown.";

export const BROWSER_UNRESPONSIVE_MESSAGE =
  "The browser stopped responding, and Puffle could not start a new one yet. "
  + "Tabs and page state in it may be lost. The script did not run. "
  + BROWSER_PANE_NOTE;

/** What the model reads when a call succeeded on a replacement browser. */
/** What the model reads when this chat's browser was replaced since its last call, for a reason this call did not cause. */
export const BROWSER_CHANGED_INSTRUCTION =
  "This chat's browser was replaced since your last call, for example because it froze in another of the person's chats, "
  + "was stopped while idle, or reached its time limit. Your earlier tabs, their ids and their page state are gone. "
  + "List your tabs and observe before you continue, and open the page again if you still need it. "
  + "Saved website sessions are kept, but check the page before you assume you are signed in.";

/**
 * What the model reads when the browser stopped answering and was replaced before or during this call.
 * `page` is the last recorded origin and path, not evidence of what caused the freeze.
 */
export function browserRestartedInstruction(page?: string): string {
  return "The browser stopped responding, so Puffle stopped it and started a new one. "
    + "Tabs and page state from earlier calls are gone. Observe the new browser before you continue. "
    + "Saved website sessions are kept, but check the page before you assume you are signed in. "
    + `The last recorded page was ${page ?? "not available"}; this does not prove that page caused the problem. `
    + "Resume the requested task with a fresh observation. Reopen the needed page once if necessary, without repeating submissions or other actions whose outcomes are unknown. "
    + "The person's browser pane moves to the new browser by itself.";
}

/**
 * What the model reads when the browser answered but its own tab did not, and only that tab was replaced.
 * `page` is the last recorded origin and path, never its query or fragment.
 */
export function tabRestartedInstruction(page?: string): string {
  return "One of your browser tabs stopped responding, so Puffle closed it and opened a new one. "
    + "The page and its state in that tab are gone. Other chats' tabs and the browser itself are untouched. "
    + "Observe the new tab before you continue. "
    + `The last recorded page was ${page ?? "not available"}; a slow page does not prove a permanent site failure. `
    + "Resume the requested task with a fresh observation. Reopen the needed page once if necessary, without repeating submissions or other actions whose outcomes are unknown. "
    + "The person's browser pane follows the new tab by itself.";
}

/** What the model reads when a script timed out, the browser then failed the check, and no replacement was ready. */
export const BROWSER_FROZEN_AFTER_TIMEOUT_INSTRUCTION =
  "The browser is still not responding after this script timed out. Its earlier effects may have completed. "
  + "Do not repeat an action that may have changed the website. " + BROWSER_PANE_NOTE;

/**
 * The relay did not become ready. `reason` is the `relay.closed` reason, and
 * the two flags say which sockets reached open. The message stays the one safe
 * sentence callers have always seen.
 */
export class CloudBrowserRelayError extends Error {
  constructor(message: string, readonly reason: string, readonly providerOpen: boolean, readonly vmOpen: boolean) {
    super(message);
    this.name = "CloudBrowserRelayError";
  }

  /**
   * True when the failure is on the provider side of the connection, so a
   * browser that no longer answers can explain it. A relay can fail for a
   * reason that is ours (the script VM, a frame the filter refused, a cancelled
   * call), and those never implicate the browser.
   *
   * - `tab_bootstrap_failed`: both sockets opened and `Target.getTargets` got
   *   no answer in 10 s. This is the incident's first failure.
   * - `provider_socket_error` and `provider_socket_closed_*`: the provider's
   *   socket failed before the relay was ready. This is the incident's second
   *   failure.
   * - `connect_timeout`: not ready after 15 s. It counts unless only the VM
   *   side was missing, because the provider socket was open and healthy then.
   *
   * A suspicion is not a verdict. The lifecycle confirms it with one probe
   * before it stops anything.
   */
  get suspectsBrowser(): boolean {
    if (this.reason === "tab_bootstrap_failed" || this.reason === "provider_socket_error") return true;
    if (this.reason.startsWith("provider_socket_closed_")) return true;
    return this.reason === "connect_timeout" && !(this.providerOpen && !this.vmOpen);
  }
}

/** The relay failure that may mean the browser is dead, or null for any other failure. */
export function relayFailureSuspectingBrowser(cause: unknown): CloudBrowserRelayError | null {
  return cause instanceof CloudBrowserRelayError && cause.suspectsBrowser ? cause : null;
}

/**
 * A browser the provider calls active did not answer, a probe confirmed it, and
 * the replacement could not be finished. The call never ran its script.
 */
export class CloudBrowserUnresponsiveError extends Error {
  readonly code = BROWSER_UNRESPONSIVE_CODE;
  readonly retryable = true;
  constructor(options?: { cause?: unknown }) {
    super(BROWSER_UNRESPONSIVE_MESSAGE, options);
    this.name = "CloudBrowserUnresponsiveError";
  }
}

/** By code, so a caller that mocks the lifecycle module needs no class import. */
export function isCloudBrowserUnresponsive(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === BROWSER_UNRESPONSIVE_CODE;
}
