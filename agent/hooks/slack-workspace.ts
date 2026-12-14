import { defineHook } from "eve/hooks";
import { observeSlackWorkspace } from "../lib/slack-diagnostics.ts";
import {
  forgetSlackIdentity,
  rememberSlackIdentity,
  verifiedSlackIdentity
} from "../lib/slack-workspace";

/**
 * A slack turn runs in a durable workflow step long after the webhook that
 * started it returned, so the async scope pinned to the payload's workspace is
 * gone by the time the turn replies. The session's verified auth principal
 * survives, so the first event of every turn copies the workspace out of it and
 * into durable session state, where the channel's token resolver can find it.
 *
 * The initiator is the fallback: current auth can rotate to a non-slack
 * principal inside a slack-originated session, and forgetting the workspace
 * there leaves every later workspace call failing as unattributed, even
 * though the session's slack origin is still verified.
 *
 * Every event, not just the first, because state is written once per workspace
 * and the read is a field on an object already in memory. A session that is not
 * a slack session has no slack principal and writes nothing.
 */
export default defineHook({
  events: {
    "*": (event, ctx) => {
      const current = verifiedSlackIdentity(ctx.session.auth.current);
      const identity = current
        ?? verifiedSlackIdentity(ctx.session.auth.initiator);
      observeSlackWorkspace(event, ctx, identity, current !== undefined ? "current" : identity !== undefined ? "initiator" : "unavailable");
      if (identity === undefined) {
        forgetSlackIdentity();
        return;
      }
      rememberSlackIdentity(identity);
    }
  }
});
