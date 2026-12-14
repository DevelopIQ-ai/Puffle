import { BROWSER_LOGIN_CONTINUE_MESSAGE } from "./browser-login-continuation-message.ts";

/**
 * True when eve, rather than a channel participant, authored this turn input.
 * Eve 0.69 stopped publishing task results as `message.received`; streams
 * recorded before that still carry background-task deliveries with this kind.
 * The private-login wire instruction is reserved runtime input, including in
 * older streams that have no kind. This is presentation only, never admission.
 */
export function isRuntimeAuthoredMessage(data: object): boolean {
  if (Reflect.get(data, "kind") === "execution.background_task" || Reflect.get(data, "message") === BROWSER_LOGIN_CONTINUE_MESSAGE) return true;
  const source = Reflect.get(data, "source");
  return typeof source === "object" && source !== null
    && (typeof Reflect.get(source, "hook") === "string" || typeof Reflect.get(source, "callback") === "string");
}
