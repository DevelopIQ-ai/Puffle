/**
 * What the model reads after the person cancelled the private sign-in card. The
 * card is the only way to sign in during a task, so a cancel never turns into a
 * request for the same login through chat or a secret card.
 */
export const SIGN_IN_CANCELLED = {
  ok: false, code: "sign_in_cancelled", browserOutcomeUnknown: false, message: "Sign-in cancelled. This task is stopped.",
  modelInstruction: "The person cancelled the private sign-in card, so this website task is stopped. Say so in one sentence. "
    + "Do not ask for this website's email or password in chat or with workspace secret_request. The card offers Sign in again; "
    + "when the person says to continue or retry, call browser action sign_in with mode retry to reopen the private sign-in."
} as const;
