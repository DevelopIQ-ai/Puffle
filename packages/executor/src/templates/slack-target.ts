import { connectorTargetResult, targetRecord, type ConnectorTargetBinding } from "../targets.ts";

/** Workspace identity is independent of a Slack Connect channel's owning team. */
export function slackChannelBinding(locator: string): ConnectorTargetBinding {
  if (!/^[CG][A-Z0-9]{2,30}$/u.test(locator)) throw new Error("Use an exact Slack channel ID.");
  return {
    locator,
    verification: [
      { tool: "queries.getWorkspaceIdentity", input: {}, accepts: input => Object.keys(input).length === 0 },
      { tool: "queries.getChannel", input: { query: { channel: locator } }, accepts: input => Object.keys(input).length === 1
        && targetRecord(input.query)?.channel === locator && Object.keys(targetRecord(input.query)!).length === 1 },
    ],
    resolve(results) {
      const workspace = connectorTargetResult(results[0]), conversation = connectorTargetResult(results[1]);
      const channel = targetRecord(conversation?.channel);
      return workspace?.ok === true && typeof workspace.team_id === "string" && /^T[A-Z0-9]{2,30}$/u.test(workspace.team_id)
        && conversation?.ok === true && channel?.id === locator ? { workspaceId: workspace.team_id, channelId: locator } : null;
    },
    covers(operation, input, readOnly) {
      return readOnly && ["getChannel", "readThread", "readChannelHistory"].includes(operation)
        && targetRecord(input.query)?.channel === locator;
    },
  };
}
