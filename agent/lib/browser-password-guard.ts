import { cookieCdp } from "./browser-cookie-cdp.ts";
import { withBrowserCdpSession } from "./browser-cdp-session.ts";
import { LOGIN_CREDENTIAL_FIELDS_SOURCE } from "./browser-private-fields.ts";
import { browserEvent, browserSwallowed } from "./browser-trace.ts";

/**
 * Every password field a script could reach in the page: the document, every
 * open shadow root, and every same-origin frame, to any depth. A cross-origin
 * frame and a closed shadow root cannot be read from here.
 */
const PASSWORD_FIELDS = `${LOGIN_CREDENTIAL_FIELDS_SOURCE}
const passwordFields = (privateSignIn = false) => {
  const found = [];
  const seen = new Set();
  const visit = root => {
    if (!root || seen.has(root)) return;
    seen.add(root);
    for (const field of root.querySelectorAll('input')) {
      if (passwordField(field) || field.autocomplete === 'one-time-code' || (privateSignIn && codeField(field)) || field.autocomplete === 'new-password') found.push(field);
    }
    for (const element of root.querySelectorAll('*')) {
      if (element.shadowRoot) visit(element.shadowRoot);
      if (element.tagName === 'IFRAME' || element.tagName === 'FRAME') {
        try { visit(element.contentDocument); } catch (error) { /* A cross-origin frame cannot be read. */ }
      }
    }
  };
  visit(document);
  return found;
};`;

/** True when any visible or hidden password field the page can reach holds a value. */
const passwordFieldHoldsValueExpression = (privateSignIn: boolean) => `(()=>{
  ${PASSWORD_FIELDS}
  for (const field of passwordFields(${privateSignIn})) if (field.value !== "") return true;
  return false;
})()`;

/**
 * Empties every password field on the page through the field's own setter and
 * tells the page, so a framework that mirrors the field sees it cleared.
 */
export const CLEAR_PASSWORD_FIELDS = `(()=>{
  ${PASSWORD_FIELDS}
  for (const field of passwordFields(true)) {
    if (field.value === "") continue;
    const view = field.ownerDocument.defaultView;
    const setter = Object.getOwnPropertyDescriptor(view.HTMLInputElement.prototype, "value")?.set;
    if (setter) setter.call(field, ""); else field.value = "";
    field.dispatchEvent(new view.Event("input", { bubbles: true }));
    field.dispatchEvent(new view.Event("change", { bubbles: true }));
  }
  return true;
})()`;

/**
 * Whether a password field in any of the chat's tabs still holds a value. A
 * script could read that value, so no ordinary script runs while one does. A
 * tab that cannot answer counts as holding one: a page that will not say is
 * not shown to be empty. Ambiguous code names are protected only during private
 * sign-in; outside that flow they may be ordinary product or coupon codes.
 */
export async function passwordFieldHoldsValue(
  cdpUrl: string,
  targetIds: readonly string[],
  signal?: AbortSignal,
  options: { privateSignIn?: boolean; evaluate?: typeof cookieCdp } = {}
): Promise<boolean> {
  return withBrowserCdpSession(() => checkPasswordFields(cdpUrl, targetIds, signal, options), { reuseCurrent: true });
}

async function checkPasswordFields(
  cdpUrl: string,
  targetIds: readonly string[],
  signal: AbortSignal | undefined,
  options: { privateSignIn?: boolean; evaluate?: typeof cookieCdp }
): Promise<boolean> {
  const evaluate = options.evaluate ?? cookieCdp;
  for (const targetId of targetIds) {
    try {
      const answer = await evaluate(cdpUrl, "Runtime.evaluate", { expression: passwordFieldHoldsValueExpression(options.privateSignIn === true), returnByValue: true },
        undefined, signal ?? AbortSignal.timeout(5_000), targetId);
      const value = (answer?.result as { value?: unknown } | undefined)?.value;
      if (value !== false) {
        // A filled field and a tab that would not answer both block the script; the trace tells them apart.
        browserEvent("password_guard.blocked", { reason: value === true ? "field_filled" : answer === null ? "tab_unreachable" : "unexpected_answer",
          tabs: targetIds.length, private_sign_in: options.privateSignIn === true });
        return true;
      }
    } catch (cause) {
      browserEvent("password_guard.blocked", { reason: "evaluate_threw", tabs: targetIds.length,
        error_name: cause instanceof Error ? cause.name : typeof cause, error_message: cause instanceof Error ? cause.message : undefined });
      return true;
    }
  }
  return false;
}

/** Clears the password fields of one tab. Best effort: a tab that is already gone has nothing left to clear. */
export async function clearPasswordFields(
  cdpUrl: string,
  targetId: string,
  evaluate: typeof cookieCdp = cookieCdp
): Promise<void> {
  try {
    await evaluate(cdpUrl, "Runtime.evaluate", { expression: CLEAR_PASSWORD_FIELDS, returnByValue: true },
      undefined, AbortSignal.timeout(5_000), targetId);
  } catch (cause) {
    /* A page that cannot be reached holds nothing a script can read. */
    browserSwallowed("password_guard.clear", undefined)(cause);
  }
}
