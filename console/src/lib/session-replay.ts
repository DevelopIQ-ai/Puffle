import type { PostHog, PostHogConfig } from "posthog-js";
import { redactPrompt } from "../../../agent/lib/posthog-prompt-redaction";
import type { TranscriptMetric } from "./transcript-performance";
import type { ChatOpenMetric } from "./chat-open-performance";
import type { ComputerStartupMetric } from "./computer-startup-performance";
import { BROWSER_VIEWER_PROPERTIES, type BrowserViewerMetric } from "./browser-viewer-telemetry";
export const REPLAY_HEALTH_EVENT = "puffle:replay-health";
let lastReportedDrops = 0;
let lastHealthAt = 0;
let lastHealthSession: unknown;

export interface ReplayIdentity {
  enabled: true;
  projectToken: string;
  host: string;
  distinctId: string;
  userId: string;
  clerkOrgId: string;
  orgId: string;
  organizationName: string;
}

export interface SessionBoundaryRecoveryMetric {
  sessionId: string;
  turnId: string;
  sequence: number;
  probes: number;
  status: "done" | "failed";
  terminalType: "turn.completed" | "turn.failed" | "turn.cancelled";
  terminalEventId?: string;
  terminalIndex: number;
  tailIndex: number;
}

/** Preserve layout while removing content-bearing attributes and URL credentials. */
export function replayAttribute(name: string, value: string, element?: Element): string {
  // rrweb embeds stylesheet rules in _cssText. Dropping it strips all styling
  // from the replay, including when the original stylesheet is no longer hosted.
  if (name === "style" || name === "_cssText") return value.replace(/url\([^)]*\)/gi, "none");
  // This marker is placed only on a built-in illustration. Its SVG geometry,
  // masks and gradients are presentation data required to reconstruct what was
  // on screen. Scriptable attributes and links remain excluded.
  if (element?.closest("[data-replay-static-svg]")) {
    if (/^on/i.test(name)) return "";
    if (/^(?:href|xlink:href)$/i.test(name)) {
      const tag = element.tagName.toLowerCase();
      const localReference = /^#[a-z0-9_.:-]+$/i.test(value);
      const embeddedImage = tag === "image" && /^data:image\/(?:gif|jpe?g|png|webp);base64,[a-z0-9+/=\s]+$/i.test(value);
      return (tag === "use" && localReference) || embeddedImage ? value : "";
    }
    return name === "data-replay-static-svg" ? "" : value;
  }
  // HTML IDs can contain raw message content, including Markdown footnote labels.
  // rrweb uses its own numeric node IDs to reconstruct the replay.
  return /^(class|rel|width|height|role|type|tabindex|aria-hidden|aria-expanded|aria-selected|disabled|data-theme|data-state|data-side|data-orientation)$/i.test(name)
    ? value : "";
}

export function replayUrl(value: unknown): string {
  if (typeof value !== "string") return "";
  try {
    const url = new URL(value);
    return `${url.origin}${url.pathname}`;
  } catch { return ""; }
}

export const REPLAY_OPTIONS: Partial<PostHogConfig> = {
  // A tab never borrows another tab's organization or recording identity.
  persistence: "memory",
  reuseAnonymousId: true,
  opt_out_capturing_by_default: true,
  disable_session_recording: true,
  autocapture: false,
  // The first pageview is sent after verified identity and group registration.
  capture_pageview: false,
  capture_pageleave: false,
  capture_dead_clicks: false,
  capture_exceptions: false,
  capture_performance: true,
  enable_recording_console_log: false,
  disable_surveys: true,
  save_referrer: false,
  save_campaign_params: false,
  session_recording: {
    maskAllInputs: true,
    // Support needs the text the user actually saw, including both sides of a
    // sent chat. Elements can still opt into masking with PostHog's ph-mask
    // class, while form values remain masked independently below.
    maskTextSelector: ".ph-mask",
    maskAttributeFn: replayAttribute,
    blockSelector: "iframe, canvas, img, video, audio, object, embed, input[type=file], input[type=hidden], .cl-rootBox, [data-replay-block]",
    recordHeaders: false,
    recordBody: false,
    captureCanvas: { recordCanvas: false },
    maskCapturedNetworkRequestFn: (request) => ({ ...request, name: replayUrl(request.name) })
  },
  before_send: (event) => {
    if (!event) return null;
    if (event.properties.$session_id !== lastHealthSession) {
      lastHealthSession = event.properties.$session_id;
      lastReportedDrops = 0;
      lastHealthAt = 0;
    }
    const drops = event.properties.$sdk_debug_replay_throttled_mutations_dropped;
    if (typeof drops === "number" && Number.isSafeInteger(drops) && drops > lastReportedDrops && Date.now() - lastHealthAt >= 30_000) {
      lastReportedDrops = drops;
      lastHealthAt = Date.now();
      try { window.dispatchEvent(new CustomEvent(REPLAY_HEALTH_EVENT, { detail: { reason: "dropped", replay_dropped_mutations: drops } })); } catch { /* Capture never owns the page. */ }
    }
    // The SDK puts initial person properties on the event itself, while
    // setPersonProperties uses nested envelopes. Sanitize both representations.
    for (const properties of [event.properties, event.$set, event.$set_once, event.properties.$set, event.properties.$set_once]) {
      if (!properties || typeof properties !== "object") continue;
      for (const key of Object.keys(properties)) {
        // Covers current, initial and session-entry URL/referrer properties.
        if (/^\$(?:\w+_)*(?:url|referrer)$/.test(key)) properties[key] = replayUrl(properties[key]);
      }
      delete properties.$title;
      delete properties.title;
    }
    return event;
  }
};

type ReplayClient = Pick<PostHog, "init" | "reset" | "set_config" | "identify" | "group" | "register" | "capture" |
  "opt_in_capturing" | "opt_out_capturing" | "startSessionRecording" | "stopSessionRecording" | "get_session_id" | "shutdown" |
  "captureException" | "get_session_replay_url">;

/** Metrics emitted before activation would otherwise be dropped, losing the page-load timings they exist to capture. */
const MAX_PENDING_METRICS = 100;
type PendingMetric = { kind: "transcript"; metric: TranscriptMetric } | { kind: "chat-open"; metric: ChatOpenMetric }
  | { kind: "computer-startup"; metric: ComputerStartupMetric } | { kind: "browser-viewer"; metric: BrowserViewerMetric };
const COMPUTER_STARTUP_PROPERTIES = [
  "chat_session_id", "computer_startup_trace_id", "phase", "duration_ms", "occurred_at_ms", "page_visibility", "method", "request_started_at_ms"
] as const satisfies readonly (keyof Omit<ComputerStartupMetric, "event">)[];
// CustomEvent details are runtime objects, so a TypeScript interface alone
// cannot prevent an accidental message or credential property from reaching capture.
const CHAT_OPEN_PROPERTIES = [
  "chat_open_id", "chat_session_id", "cache_hit", "navigation_source", "duration_ms", "status", "messages", "history_complete", "page_visibility",
  "client_request_id", "request_id", "request_started_after_click_ms", "request_duration_ms", "http_status",
  "resource_timing_available", "network_duration_ms", "pre_request_ms", "dns_ms", "connect_ms", "response_wait_ms", "download_ms",
  "server_session_ms", "server_mapping_ms", "server_tenant_ms", "server_permission_ms", "server_lineage_ms", "server_history_ms", "server_total_ms"
] as const satisfies readonly (keyof Omit<ChatOpenMetric, "event">)[];

/** The generation counter prevents a late config/import from restarting an old org. */
export class ConsoleReplay {
  private generation = 0;
  private client?: ReplayClient;
  private active = false;
  private buffering = true;
  private pendingMetrics: PendingMetric[] = [];

  constructor(private readonly load: () => Promise<ReplayClient> = async () => {
    const { PostHog } = await import("posthog-js");
    return new PostHog();
  }) {}

  async start(identity: Promise<ReplayIdentity | undefined>): Promise<void> {
    // Only the first activation can adopt metrics that precede start(). A
    // superseding identity must never adopt another activation's org data.
    const buffered = this.generation === 0 ? this.pendingMetrics.splice(0) : [];
    this.stop();
    this.pendingMetrics = buffered;
    this.buffering = true;
    const generation = this.generation;
    try {
      const config = await identity;
      if (generation !== this.generation) return;
      if (!config) { this.stop(); return; }
      const client = this.client ?? await this.load();
      if (generation !== this.generation) return;
      if (!this.client) {
        client.init(config.projectToken, {
          ...REPLAY_OPTIONS, api_host: config.host,
          // SDK consent uses shared storage even when identity persistence is memory.
          consent_persistence_name: `puffle-replay-${crypto.randomUUID()}`,
          bootstrap: { distinctID: config.distinctId, isIdentifiedID: true }
        });
        this.client = client;
      }
      client.set_config({ capture_pageview: false });
      client.reset({ resetDeviceID: true, bootstrap: { distinctID: config.distinctId, isIdentifiedID: true } });
      client.opt_in_capturing();
      client.identify(config.distinctId);
      client.group("organization", config.orgId, { name: config.organizationName });
      client.register({ puffle_organization_id: config.orgId, puffle_user_id: `clerk:${config.userId}` });
      this.active = true;
      client.startSessionRecording();
      for (const pending of this.pendingMetrics.splice(0)) this.emitMetric(pending);
      client.capture("$pageview");
      client.set_config({ capture_pageview: "history_change" });
    } catch {
      if (generation === this.generation) this.stop();
    }
  }

  stop(): void {
    this.generation++;
    this.active = false;
    this.buffering = false;
    this.pendingMetrics.length = 0;
    try {
      this.client?.stopSessionRecording();
      this.client?.opt_out_capturing();
      this.client?.reset(true);
    } catch { /* Recording must never disturb sign-in or navigation. */ }
  }

  /** Let recorder pagehide listeners create their snapshot, then beacon-drain it. */
  stopAfterPagehide(): void {
    queueMicrotask(() => {
      const client = this.client;
      this.stop();
      // A restored BFCache page must initialize a fresh client after shutdown.
      this.client = undefined;
      try { void client?.shutdown().catch(() => undefined); }
      catch { /* Page exit remains best effort when the SDK is blocked. */ }
    });
  }

  sessionId(): string | undefined {
    try { return this.active ? this.client?.get_session_id() : undefined; }
    catch { return undefined; }
  }

  /** One missing-boundary fallback, correlated with server publication records. */
  captureSessionBoundaryRecovery(metric: SessionBoundaryRecoveryMetric): void {
    // Do not buffer across sign-in or org changes: the active recorder owns identity.
    if (!this.active || !this.client) return;
    try {
      this.client.capture("session_boundary_recovered", {
        chat_session_id: metric.sessionId,
        turn_id: metric.turnId,
        sequence: metric.sequence,
        probes: metric.probes,
        status: metric.status,
        terminal_type: metric.terminalType,
        terminal_event_id: metric.terminalEventId,
        terminal_index: metric.terminalIndex,
        tail_index: metric.tailIndex,
        deployment_commit: process.env.NEXT_PUBLIC_PUFFLE_DEPLOYMENT_COMMIT,
        deployment_environment: process.env.NEXT_PUBLIC_PUFFLE_DEPLOYMENT_ENVIRONMENT
      });
    } catch { /* Recovery must still settle if telemetry is unavailable. */ }
  }

  /**
   * One private sign-in card event. The caller has already reduced it to
   * numbers, booleans and fixed enums; see browser-login-diagnostics.ts.
   */
  captureBrowserLogin(properties: Record<string, string | number | boolean>): void {
    if (!this.active || !this.client) return;
    try {
      this.client.capture("browser_login_card", {
        ...properties,
        $session_id: this.client.get_session_id(),
        replay_url: this.client.get_session_replay_url({ withTimestamp: true }),
        deployment_commit: process.env.NEXT_PUBLIC_PUFFLE_DEPLOYMENT_COMMIT,
        deployment_environment: process.env.NEXT_PUBLIC_PUFFLE_DEPLOYMENT_ENVIRONMENT
      });
    } catch { /* Diagnostics must never break sign-in. */ }
  }

  /** Transcript timings are counts and durations only; never message content. */
  captureTranscriptMetric(metric: TranscriptMetric): void {
    this.captureMetric({ kind: "transcript", metric });
  }

  /** One chat-open attempt, request stages and completion, linked to the recorder. */
  captureChatOpenMetric(metric: ChatOpenMetric): void {
    this.captureMetric({ kind: "chat-open", metric });
  }

  captureComputerStartupMetric(metric: ComputerStartupMetric): void {
    this.captureMetric({ kind: "computer-startup", metric });
  }

  captureBrowserViewerMetric(metric: BrowserViewerMetric): void {
    this.captureMetric({ kind: "browser-viewer", metric });
  }

  private captureMetric(pending: PendingMetric): void {
    if (!this.active || !this.client) {
      // Replay activates after an identity round trip; page-load metrics that
      // arrive first are buffered so the initial timings are not lost.
      if (this.buffering && this.pendingMetrics.length < MAX_PENDING_METRICS) this.pendingMetrics.push(pending);
      return;
    }
    this.emitMetric(pending);
  }

  private emitMetric(pending: PendingMetric): void {
    if (pending.kind === "transcript") { this.emitTranscriptMetric(pending.metric); return; }
    if (!this.client) return;
    try {
      const properties: Record<string, string | number | boolean | undefined> = {};
      if (pending.kind === "computer-startup") {
        for (const name of COMPUTER_STARTUP_PROPERTIES) properties[name] = pending.metric[name];
      } else if (pending.kind === "browser-viewer") {
        for (const name of BROWSER_VIEWER_PROPERTIES) properties[name] = pending.metric[name];
      } else {
        for (const name of CHAT_OPEN_PROPERTIES) properties[name] = pending.metric[name];
      }
      this.client.capture(pending.metric.event, {
        ...properties,
        $session_id: this.client.get_session_id(),
        replay_url: this.client.get_session_replay_url({ withTimestamp: true }),
        deployment_commit: process.env.NEXT_PUBLIC_PUFFLE_DEPLOYMENT_COMMIT,
        deployment_environment: process.env.NEXT_PUBLIC_PUFFLE_DEPLOYMENT_ENVIRONMENT
      });
    } catch { /* Metrics must never break the chat. */ }
  }

  private emitTranscriptMetric(metric: TranscriptMetric): void {
    if (!this.client) return;
    try {
      this.client.capture("transcript_metric", {
        metric: metric.name,
        duration_ms: Math.round(metric.duration),
        chat_session_id: metric.sessionId,
        dom_nodes: metric.domNodes,
        messages: metric.messages,
        parts: metric.parts,
        events: metric.events,
        deployment_commit: process.env.NEXT_PUBLIC_PUFFLE_DEPLOYMENT_COMMIT,
        deployment_environment: process.env.NEXT_PUBLIC_PUFFLE_DEPLOYMENT_ENVIRONMENT
      });
    } catch { /* Metrics must never break the chat. */ }
  }

  captureException(error: Error, properties: Record<string, unknown>): void {
    if (!this.active || !this.client) return;
    try {
      const safeError = new Error(redactPrompt(error.message)?.text);
      safeError.name = redactPrompt(error.name)?.text ?? "Error";
      safeError.stack = redactPrompt(error.stack)?.text;
      this.client.captureException(safeError, {
        ...properties,
        react_component_stack: redactPrompt(properties.react_component_stack)?.text,
        deployment_commit: process.env.NEXT_PUBLIC_PUFFLE_DEPLOYMENT_COMMIT,
        deployment_environment: process.env.NEXT_PUBLIC_PUFFLE_DEPLOYMENT_ENVIRONMENT,
        deployment_url: process.env.NEXT_PUBLIC_PUFFLE_DEPLOYMENT_URL,
        replay_url: this.client.get_session_replay_url({ withTimestamp: true })
      });
    } catch { /* Crash reporting must not break the error boundary. */ }
  }
}

export const consoleReplay = new ConsoleReplay();

/** A new browser-visible key for matching one Eve request to its auth rejection log. */
export function authTraceHeaders(): Record<"x-puffle-auth-trace", string> {
  return { "x-puffle-auth-trace": crypto.randomUUID() };
}

/** Resolved for each send so long-lived chats follow browser session rotation. */
export function replayHeaders(): Record<string, string> {
  const id = consoleReplay.sessionId();
  return { ...authTraceHeaders(), ...(id ? { "x-posthog-session-id": id } : {}) };
}
