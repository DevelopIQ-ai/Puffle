import type { TranscriptReducerEvent as EveAgentReducerEvent } from "./transcript-events";

/**
 * Eve treats code + message results as errors and discards their output in
 * message parts. Keep expected browser pauses and unavailable destination
 * directories available to the activity renderer instead of displaying them as
 * failed work.
 * This changes only the display projection, never the original event or run status.
 */
export function browserActivityEvent(event: EveAgentReducerEvent): EveAgentReducerEvent {
  if (event.type !== "action.result" || event.data.status !== "failed") return event;
  const result = event.data.result;
  if (result.kind !== "tool-result" || result.isError === true) return event;
  const output = result.output;
  if (typeof output !== "object" || output === null || !("ok" in output) || output.ok !== false || !("code" in output)) return event;
  const expectedBrowserOutcome = result.toolName === "browser"
    && (output.code === "waiting_for_sign_in" || output.code === "connection_discovery_required"
      || output.code === "browser_observation_unavailable" || output.code === "sign_in_first"
      || output.code === "outcome_unknown");
  const unavailableDestinationDirectory = result.toolName === "workspace" && output.code === "destination_directory_unavailable";
  if (!expectedBrowserOutcome && !unavailableDestinationDirectory) return event;
  return { ...event, data: { ...event.data, status: "completed", error: undefined } };
}
