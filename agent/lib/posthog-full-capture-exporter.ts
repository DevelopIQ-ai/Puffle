import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";

/**
 * Sends already-sanitized spans to PostHog without the SDK exporter's unconditional
 * binary stripping. PostHog's ingestion pipeline offloads large media values and
 * serves them back to its conversation renderer.
 */
export class PostHogFullCaptureTraceExporter extends OTLPTraceExporter {
  constructor(projectToken: string, host: string) {
    super({
      url: `${new URL(host).origin}/i/v0/ai/otel`,
      headers: { Authorization: `Bearer ${projectToken}` }
    });
  }
}
