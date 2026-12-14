import { defineInstrumentation, disableInstrumentation } from "eve/instrumentation";
import { postHogTelemetryConfig } from "../lib/posthog-telemetry-config.ts";
import {
  postHogFullContentTracePolicy,
  recordPostHogActionComplete,
  recordPostHogActionFailure,
  recordPostHogActionStart,
  recordPostHogModelComplete,
  recordPostHogModelFailure,
  recordPostHogModelStart
} from "../lib/posthog-telemetry-content.ts";

/** Eve lifecycle events retain approved private content before OTel redaction. */
export default postHogTelemetryConfig() === undefined
  ? disableInstrumentation()
  : defineInstrumentation({
      tracePolicy: postHogFullContentTracePolicy,
      events: {
        "model.call.started": recordPostHogModelStart,
        "model.call.settled": event => event.outcome === "completed" ? recordPostHogModelComplete(event) : recordPostHogModelFailure(event),
        "call.requested": recordPostHogActionStart,
        "call.settled": event => event.outcome === "completed" ? recordPostHogActionComplete(event) : recordPostHogActionFailure(event)
      }
    });
