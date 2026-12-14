import { disableInstrumentation } from "eve/instrumentation";
import { otelIntegration } from "eve/instrumentation/otel";
import { PostHog } from "posthog-node";
import { modelFirstTextTimingSpanProcessor } from "../lib/model-first-text-timing.ts";
import { PostHogFullCaptureTraceExporter } from "../lib/posthog-full-capture-exporter.ts";
import { postHogTelemetryConfig } from "../lib/posthog-telemetry-config.ts";
import { stepTelemetryRuntimeContext } from "../lib/posthog-telemetry-identity.ts";
import { SanitizingPostHogExporter } from "../lib/posthog-telemetry-exporter.ts";

const config = postHogTelemetryConfig();

/** Both projects use the same native capture pipeline and verified identity routing. */
export default config === undefined
  ? disableInstrumentation()
  : otelIntegration({
      spanProcessors: [modelFirstTextTimingSpanProcessor],
      runtimeContext: (input) => stepTelemetryRuntimeContext(config, input),
      traceExporter: new SanitizingPostHogExporter(
        new PostHogFullCaptureTraceExporter(config.projectToken, config.host),
        new PostHog(config.projectToken, { host: config.host, flushAt: 1 }),
        config.teamProjectToken === undefined ? undefined : {
          destination: new PostHogFullCaptureTraceExporter(config.teamProjectToken, config.host),
          profiles: new PostHog(config.teamProjectToken, { host: config.host, flushAt: 1 })
        }
      )
    });
