import type { SandboxSessionContext } from "eve/sandbox/provider";
import { rememberSandboxOwnerForTurn } from "./sandbox-scope";
import { forgetSlackIdentity, rememberSlackIdentity, verifiedSlackIdentity } from "./slack-workspace";

/**
 * Eve stages inbound files before session.started and turn.started. Restore
 * identity directly from the verified provider context so admission and Slack
 * file retrieval cannot depend on those later events, including on resume.
 */
export async function initializeSandboxSession(
  session: SandboxSessionContext["session"],
  rememberOwner: typeof rememberSandboxOwnerForTurn = rememberSandboxOwnerForTurn
): Promise<void> {
  await rememberOwner(session.id, session.auth.current);
  const identity = verifiedSlackIdentity(session.auth.current);
  if (identity === undefined) forgetSlackIdentity();
  else rememberSlackIdentity(identity);
}
