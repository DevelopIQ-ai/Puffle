// Self-host verifies its own account session. Replaces console-request-auth.ts in the self-host copy.
import type { ContactVerificationDiagnostic } from "../../../../agent/lib/clerk-contact-verification.ts";
import { selfhostRequestSession } from "./selfhost/session";

/** Verify the original session in this handler, without trusting proxy headers. */
export async function consoleRequestAuth(request: Request, _onContactCheck?: (result: ContactVerificationDiagnostic) => void) {
  return selfhostRequestSession(request);
}
