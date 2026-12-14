import { createHash } from "node:crypto";
import type { Attributes } from "@opentelemetry/api";
import type { ReadableSpan, SpanExporter } from "@opentelemetry/sdk-trace-base";
import { DetailSpanFolder } from "./posthog-detail-spans.ts";
import { isNativeGenerationCandidate, primePostHogTraceIdentities, sanitizePostHogSpan } from "./posthog-telemetry-schema.ts";
import { internalTelemetryEmail } from "./posthog-telemetry-identity.ts";
import { diagnosticTelemetryProject, flushPostHogDiagnostics } from "./posthog-diagnostic-routing.ts";

export interface PostHogProfileClient {
  identify(input: { distinctId: string; properties: Record<string, unknown>; disableGeoip?: boolean }): void;
  groupIdentify(input: { groupType: string; groupKey: string; properties: Record<string, unknown>; distinctId?: string; disableGeoip?: boolean }): void;
  /** Present on the real client; stored prompts need it, profiles do not. */
  capture?(input: { distinctId: string; event: string; properties: Record<string, unknown>; groups?: Record<string, string>; disableGeoip?: boolean }): void;
  flush(): Promise<void>;
  _shutdown(timeoutMs?: number): Promise<void>;
}

/** Shorter system prompts stay inline: a pointer would save almost nothing. */
const MIN_STORED_PROMPT_CHARS = 2_048;
const MAX_STORED_PROMPTS = 1_024;
export const PROMPT_VERSION_EVENT = "puffle_prompt_version";

const MAX_PROFILE_IDENTITIES = 4_096;
type ExportStage = "prepare" | "transport" | "export" | "flush_pending" | "flush_diagnostics" | "flush_destination" | "flush_profiles" | "flush";
type ExporterLabel = "primary" | "team";
let timingMeasurement = 0;
const measurementId = (): number | undefined => process.env.VERCEL_ENV === "preview" ? ++timingMeasurement : undefined;

/** Temporary Preview probe: local ordinals and timing only, never span or tenant data. */
function exportTimer(stage: ExportStage, exporter: ExporterLabel, measurement: number | undefined): (success: boolean) => void {
  if (measurement === undefined) return () => {};
  const startedAtMs = Date.now();
  const started = performance.now();
  let recorded = false;
  return success => {
    if (recorded) return;
    recorded = true;
    try {
      console.info(JSON.stringify({
        puffle_posthog_export_timing: true, version: 1, measurement, exporter, stage,
        startedAtMs, completedAtMs: Date.now(), durationMs: performance.now() - started, success
      }));
    } catch {
    }
  };
}

const stringAttribute = (span: ReadableSpan, name: string): string | undefined => {
  const value = span.attributes[name];
  return typeof value === "string" && value.length > 0 ? value : undefined;
};

/** `invoke_agent puffle console` or `... automation`, so trace lists show where a turn came from. */
function rootName(span: ReadableSpan): string {
  if (!span.name.startsWith("invoke_agent ")) return span.name;
  const workload = stringAttribute(span, "puffle.workload");
  const origin = workload === "automation" ? workload : stringAttribute(span, "puffle.channel");
  return origin && /^[a-z0-9_-]{1,32}$/u.test(origin) && !span.name.endsWith(` ${origin}`) ? `${span.name} ${origin}` : span.name;
}

function exposeTraceRoots(spans: readonly ReadableSpan[]): ReadableSpan[] {
  return spans.map((span) => {
    const root = span.name === "ai.eve.turn" || (
      span.attributes["gen_ai.operation.name"] === "invoke_agent"
      && typeof span.attributes["agent.subagent.name"] !== "string"
    );
    if (!root) return span;
    const name = rootName(span);
    return span.parentSpanContext || name !== span.name ? { ...span, name, parentSpanContext: undefined } : span;
  });
}

/** Sanitizes and enriches Eve's native spans at the final PostHog boundary. */
export class SanitizingPostHogExporter implements SpanExporter {
  private readonly pendingExports = new Set<Promise<void>>();
  private readonly profileSignatures = new Map<string, string>();
  private readonly storedPrompts = new Map<string, true>();
  private readonly detailSpans = new DetailSpanFolder();
  private readonly teamExporter?: SanitizingPostHogExporter;
  private timingLabel: ExporterLabel = "primary";

  constructor(
    private readonly destination: SpanExporter,
    private readonly profiles?: PostHogProfileClient,
    team?: { destination: SpanExporter; profiles?: PostHogProfileClient }
  ) {
    if (team) {
      this.teamExporter = new SanitizingPostHogExporter(team.destination, team.profiles);
      this.teamExporter.timingLabel = "team";
    }
  }

  private exportSanitized(spans: ReadableSpan[], callback: Parameters<SpanExporter["export"]>[1], measurement: number | undefined): void {
    this.projectProfiles(spans);
    this.storeSystemPrompts(spans);
    if (spans.length === 0) { callback({ code: 0 }); return; }
    const complete = exportTimer("transport", this.timingLabel, measurement);
    try {
      this.destination.export(spans, result => { complete(result.code === 0); callback(result); });
    } catch (error) {
      complete(false);
      throw error;
    }
  }

  /**
   * The system prompt is about two fifths of everything the project stores and
   * barely changes between calls. Each organization's distinct prompt is sent
   * once per process as a `puffle_prompt_version` event; generations carry its
   * SHA-256 and a short pointer in its place. The pointer is written only after
   * the full text was handed to this destination's client, so every pointer
   * names a prompt that was sent to the same project.
   */
  private storeSystemPrompts(spans: readonly ReadableSpan[]): void {
    const capture = this.profiles?.capture?.bind(this.profiles);
    if (capture === undefined) return;
    for (const span of spans) {
      if (!isNativeGenerationCandidate(span)) continue;
      const prompt = span.attributes["gen_ai.system_instructions"];
      const organizationId = stringAttribute(span, "puffle.organization_id");
      const distinctId = stringAttribute(span, "posthog.distinct_id");
      if (typeof prompt !== "string" || prompt.length < MIN_STORED_PROMPT_CHARS || !organizationId || !distinctId) continue;
      const sha256 = createHash("sha256").update(prompt).digest("hex");
      const key = `${organizationId}\u0000${sha256}`;
      if (!this.storedPrompts.has(key)) {
        try {
          const sessionId = stringAttribute(span, "$ai_session_id");
          capture({
            distinctId,
            event: PROMPT_VERSION_EVENT,
            properties: {
              prompt_sha256: sha256,
              prompt_chars: prompt.length,
              prompt_text: prompt,
              puffle_organization_id: organizationId,
              $ai_trace_id: span.spanContext().traceId,
              ...(sessionId ? { $ai_session_id: sessionId } : {}),
              ...(stringAttribute(span, "service.version") ? { release: stringAttribute(span, "service.version") } : {}),
              $process_person_profile: false
            },
            groups: { organization: organizationId },
            disableGeoip: true
          });
        } catch {
          // Without a stored copy the generation keeps its full prompt.
          continue;
        }
        if (this.storedPrompts.size >= MAX_STORED_PROMPTS) {
          const oldest = this.storedPrompts.keys().next().value;
          if (typeof oldest === "string") this.storedPrompts.delete(oldest);
        }
        this.storedPrompts.set(key, true);
      }
      const attributes = span.attributes as Attributes;
      attributes["gen_ai.system_instructions"] = JSON.stringify([{
        type: "text",
        content: `[System prompt stored once: ${PROMPT_VERSION_EVENT} event with prompt_sha256 ${sha256} (${String(prompt.length)} characters).]`
      }]);
      attributes["puffle.prompt.sha256"] = sha256;
      attributes["puffle.prompt.chars"] = prompt.length;
    }
  }

  private projectProfiles(spans: readonly ReadableSpan[]): void {
    if (!this.profiles) return;
    for (const span of spans) {
      const distinctId = stringAttribute(span, "posthog.distinct_id");
      const organizationId = stringAttribute(span, "puffle.organization_id");
      const organizationName = stringAttribute(span, "puffle.organization_name") ?? organizationId;
      const userName = stringAttribute(span, "puffle.user_name");
      if (!distinctId || !organizationId || !organizationName || !userName) continue;
      const userEmail = stringAttribute(span, "puffle.user_email");
      const userId = stringAttribute(span, "puffle.user_id");
      const actorType = stringAttribute(span, "puffle.actor_type");
      const properties = {
        name: userName,
        ...(userEmail ? { email: userEmail } : {}),
        organization_id: organizationId,
        organization_name: organizationName,
        ...(userId ? { puffle_user_id: userId } : {}),
        ...(actorType ? { actor_type: actorType } : {})
      };
      const signature = JSON.stringify(properties);
      if (this.profileSignatures.get(distinctId) === signature) continue;
      if (!this.profileSignatures.has(distinctId) && this.profileSignatures.size >= MAX_PROFILE_IDENTITIES) {
        const oldest = this.profileSignatures.keys().next().value;
        if (typeof oldest === "string") this.profileSignatures.delete(oldest);
      }
      try {
        this.profiles.identify({ distinctId, properties, disableGeoip: true });
        this.profiles.groupIdentify({
          groupType: "organization",
          groupKey: organizationId,
          properties: { name: organizationName },
          distinctId,
          disableGeoip: true
        });
        this.profileSignatures.set(distinctId, signature);
      } catch {
        // A profile update must never prevent the trace itself from shipping.
      }
    }
  }

  export(spans: ReadableSpan[], callback: Parameters<SpanExporter["export"]>[1]): void {
    const measurement = measurementId();
    const prepare = exportTimer("prepare", this.timingLabel, measurement);
    const complete = exportTimer("export", this.timingLabel, measurement);
    // Lifecycle content providers run immediately after Eve closes its spans.
    // One event-loop turn lets their approved content reach this final boundary
    // even when a full batch starts exporting during the terminal event.
    let settlePending: () => void = () => undefined;
    const pending = new Promise<void>((resolve) => { settlePending = resolve; });
    this.pendingExports.add(pending);
    setTimeout(async () => {
      let settled = false;
      const finish: typeof callback = (result) => {
        if (settled) return;
        settled = true;
        this.pendingExports.delete(pending);
        settlePending();
        complete(result.code === 0);
        callback(result);
      };
      try {
        primePostHogTraceIdentities(spans);
        const sanitized = this.detailSpans.fold(exposeTraceRoots(spans.flatMap((span) => {
          const exported = sanitizePostHogSpan(span);
          return exported === undefined ? [] : [exported];
        })));
        const customer: ReadableSpan[] = [];
        const team: ReadableSpan[] = [];
        const automationProjects = new Map<string, ReturnType<typeof diagnosticTelemetryProject>>();
        for (const span of sanitized) {
          let project = span.attributes["puffle.telemetry_project"];
          if (span.attributes["puffle.workload"] === "automation" && !stringAttribute(span, "puffle.user_email")) {
            const orgId = stringAttribute(span, "puffle.organization_id");
            if (!orgId) continue;
            const automationId = stringAttribute(span, "puffle.automation_id");
            const sessionId = stringAttribute(span, "$ai_session_id");
            const key = JSON.stringify([orgId, automationId, sessionId]);
            let resolved = automationProjects.get(key);
            if (!resolved) {
              resolved = diagnosticTelemetryProject({ orgId, automationId, sessionId }).catch(() => undefined);
              automationProjects.set(key, resolved);
            }
            project = await resolved;
            if (!project) continue;
            span.attributes["puffle.telemetry_project"] = project;
          }
          const internal = internalTelemetryEmail(stringAttribute(span, "puffle.user_email"));
          if (project === "team" || internal) team.push(span);
          else if (project === undefined || project === "customer") customer.push(span);
        }
        // Partition only after identity inheritance and redaction, so unlabelled
        // parent/tool spans follow the same project as their identified trace.
        const exports = [
          { exporter: this, spans: customer },
          ...(this.teamExporter ? [{ exporter: this.teamExporter, spans: team }] : [])
        ];
        prepare(true);
        let remaining = exports.length;
        let failure: Parameters<typeof finish>[0] | undefined;
        for (const batch of exports) {
          let completed = false;
          const done: typeof finish = (result) => {
            if (completed) return;
            completed = true;
            if (result.code !== 0) failure ??= result;
            if (--remaining === 0) finish(failure ?? { code: 0 });
          };
          try { batch.exporter.exportSanitized(batch.spans, done, measurement); }
          catch (error) { done({ code: 1, error: error instanceof Error ? error : new Error(String(error)) }); }
        }
      } catch (error) {
        prepare(false);
        finish({ code: 1, error: error instanceof Error ? error : new Error(String(error)) });
      }
    }, 0);
  }

  forceFlush(): Promise<void> {
    return this.flush(measurementId());
  }

  private async flush(measurement: number | undefined): Promise<void> {
    const complete = exportTimer("flush", this.timingLabel, measurement);
    let success = false;
    try {
      await this.measureWait("flush_pending", measurement, () => Promise.all(this.pendingExports));
      await this.measureWait("flush_diagnostics", measurement, flushPostHogDiagnostics);
      await Promise.all([
        this.measureWait("flush_destination", measurement, () => this.destination.forceFlush?.() ?? Promise.resolve()).catch(() => undefined),
        this.measureWait("flush_profiles", measurement, () => this.profiles?.flush() ?? Promise.resolve()).catch(() => undefined),
        this.teamExporter?.flush(measurement) ?? Promise.resolve()
      ]);
      success = true;
    } finally {
      complete(success);
    }
  }

  private measureWait(stage: ExportStage, measurement: number | undefined, wait: () => Promise<unknown>): Promise<unknown> {
    if (measurement === undefined) return wait();
    const complete = exportTimer(stage, this.timingLabel, measurement);
    try {
      return wait().then(value => { complete(true); return value; }, error => { complete(false); throw error; });
    } catch (error) {
      complete(false);
      throw error;
    }
  }

  async shutdown(): Promise<void> {
    await Promise.all(this.pendingExports);
    await flushPostHogDiagnostics();
    await Promise.all([
      this.destination.shutdown().catch(() => undefined),
      this.profiles?._shutdown(5_000).catch(() => undefined) ?? Promise.resolve(),
      this.teamExporter?.shutdown() ?? Promise.resolve()
    ]);
  }
}
