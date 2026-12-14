/* Dead-egress detection for the browser tool.
 *
 * When the browser's own outbound path is dead (provider account out of credit,
 * proxy down), every navigation lands on chrome's error page instead of the
 * site. The script still exits cleanly and the tool result still reads like a
 * page load, so the agent burns turns retrying a "site outage" that is not one.
 * The page's own strings are the only honest signal here: `chrome-error://`
 * appears only when the browser could not deliver the request, and the `ERR_`
 * code it prints names which side failed. Tunnel/proxy/link-class codes mean
 * the browser cannot reach the network at all; DNS/refused/reset-class codes
 * mean the request reached the destination and the site failed, which stays a
 * normal page result.
 *
 * One tunnel-class failure is still destination-ambiguous: through the
 * provider's CONNECT proxy a DNS miss on one bad domain lands on the same
 * error page a dead tunnel produces. A dead tunnel fails every destination,
 * so the outage is only named once a second destination fails the same way
 * (or a provider failure already explained the session's egress). The first
 * strike passes through as the honest page result, which is also correct for
 * a genuinely unreachable site.
 */

const CHROME_ERROR_PAGE = /chrome-error:\/\/chromewebdata/u;
const NET_ERROR_CODE = /\b(ERR_[A-Z_]+)\b/gu;

/* Codes where the failure is between the browser and the open internet: the
   browser itself is alive but nothing it sends gets out. */
const EGRESS_ERROR_CODES = new Set([
  "ERR_INTERNET_DISCONNECTED",
  "ERR_MANDATORY_PROXY_CONFIGURATION_FAILED",
  "ERR_NETWORK_ACCESS_DENIED",
  "ERR_NETWORK_CHANGED",
  "ERR_NO_SUPPORTED_PROXIES",
  "ERR_PAC_SCRIPT_FAILED",
  "ERR_PAC_SCRIPT_TERMINATED",
  "ERR_PROXY_CONNECTION_FAILED",
  "ERR_TUNNEL_CONNECTION_FAILED"
]);

export type BrowserEgressSignal =
  | { kind: "egress"; errorCode: string }
  | { kind: "site"; errorCode: string }
  | { kind: "ambiguous" };

/* Reads the error code and the failed destination's host off the current tab,
   only when that tab is a chrome error page; a real page cannot forge either
   because location.protocol and the error page's own text lie outside page
   content. Output is `ERR_*@host`, a bare `ERR_*` when the page names no URL,
   or `PUFFLE_BROWSER_HEALTHY` on a healthy tab. An error page without a
   readable code returns `null`, which remains unknown. */
export const BROWSER_EGRESS_PROBE_SCRIPT = `print(js(r"""(() => {
  if (location.protocol !== "chrome-error:") return "PUFFLE_BROWSER_HEALTHY";
  const text = document.body ? document.body.innerText : "";
  const match = /\\b(ERR_[A-Z_]+)\\b/.exec(text);
  if (match === null) return null;
  const url = /https?:\\/\\/([a-z0-9][a-z0-9.-]*)/iu.exec(text);
  return match[1] + (url === null ? "" : "@" + url[1].toLowerCase());
})()"""))`;

/* Parses a probe answer: `{code, host}` with host null when the error page did
   not name its destination. */
type BrowserEgressProbe = { code: string; host: string | null } | "healthy" | null;

function parseBrowserEgressProbe(result: { ok?: boolean; stdout?: string; stderr?: string }): BrowserEgressProbe {
  if (result.ok === false) return null;
  if (result.ok === true && result.stdout?.trim() === "PUFFLE_BROWSER_HEALTHY") return "healthy";
  const match = /\b(ERR_[A-Z_]+)\b(?:@([a-z0-9][a-z0-9.-]*))?/u.exec(`${result.stdout ?? ""}`);
  return match === null ? null : { code: match[1]!, host: match[2] ?? null };
}

/* Page text can contain these strings without any failure (a status page
   documenting errors, or a script echoing output), so output alone is
   suspicion, never proof: an egress code only counts with the error-page URL
   beside it, and anything weaker is left for the probe and the provider to
   confirm. A site-class code always keeps its ordinary meaning. */
export function browserEgressSignal(result: { stdout?: string; stderr?: string }): BrowserEgressSignal | null {
  const text = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  const errorPage = CHROME_ERROR_PAGE.test(text);
  const codes = [...text.matchAll(NET_ERROR_CODE)].map(match => match[1]!);
  const egress = codes.find(code => EGRESS_ERROR_CODES.has(code));
  if (errorPage && egress !== undefined) return { kind: "egress", errorCode: egress };
  const site = codes.find(code => !EGRESS_ERROR_CODES.has(code));
  if (site !== undefined) return { kind: "site", errorCode: site };
  return errorPage || egress !== undefined ? { kind: "ambiguous" } : null;
}

/* Why egress was last seen dead for one computer session. A provider failure
   during provisioning (out of credit, provider down) and a dead tunnel on the
   surviving browser are the same root cause; this note carries the first known
   reason into every later failure instead of leaving each to be re-diagnosed.
   In-process and short-lived: a stale note is always bounded by the TTL and is
   cleared the moment a site-class error proves egress works again. */
const EGRESS_REASON_TTL_MS = 20 * 60_000;
const EGRESS_REASON_LIMIT = 500;
const sessionEgressReasons = new Map<string, { reason: string; at: number }>();

export function noteBrowserEgressReason(orgId: string, sessionId: string, reason: string): void {
  if (sessionEgressReasons.size >= EGRESS_REASON_LIMIT) {
    const now = Date.now();
    for (const [key, note] of sessionEgressReasons) {
      if (now - note.at > EGRESS_REASON_TTL_MS) sessionEgressReasons.delete(key);
    }
    if (sessionEgressReasons.size >= EGRESS_REASON_LIMIT) {
      const oldest = sessionEgressReasons.keys().next();
      if (!oldest.done) sessionEgressReasons.delete(oldest.value);
    }
  }
  sessionEgressReasons.set(`${orgId}:${sessionId}`, { reason, at: Date.now() });
}

export function recordedBrowserEgressReason(orgId: string, sessionId: string): string | null {
  const key = `${orgId}:${sessionId}`;
  const note = sessionEgressReasons.get(key);
  if (note === undefined) return null;
  if (Date.now() - note.at > EGRESS_REASON_TTL_MS) {
    sessionEgressReasons.delete(key);
    return null;
  }
  return note.reason;
}

export function clearBrowserEgressReason(orgId: string, sessionId: string): void {
  sessionEgressReasons.delete(`${orgId}:${sessionId}`);
}

/* Strikes remembered per computer session while no provider evidence exists:
   the destinations that failed with a tunnel-class code within the TTL. A
   clean or site-class result clears them because each proves egress worked. */
const EGRESS_SUSPECT_LIMIT = 500;
const EGRESS_SUSPECT_DESTINATIONS = 32;
const sessionEgressSuspects = new Map<string, { destinations: Set<string>; at: number }>();

/* Chrome's error page names the URL it could not deliver ("The webpage at
   https://host/..."), so a strike is keyed to that destination. A failure
   whose destination cannot be named never earns one: it could be a retry of
   the same unreachable site, and counting it as a different site would invent
   the outage this check exists to prevent. */
const DESTINATION_URL = /https?:\/\/([a-z0-9][a-z0-9.-]*)/iu;

function browserEgressDestination(result: { stdout?: string; stderr?: string }): string | null {
  const host = DESTINATION_URL.exec(`${result.stdout ?? ""}\n${result.stderr ?? ""}`)?.[1];
  return host === undefined ? null : host.toLowerCase();
}

/* Remembers one tunnel-class failure against its destination and returns how
   many distinct destinations have now failed this way inside the TTL. */
export function noteBrowserEgressSuspect(orgId: string, sessionId: string, destination: string): number {
  const key = `${orgId}:${sessionId}`;
  const now = Date.now();
  if (sessionEgressSuspects.size >= EGRESS_SUSPECT_LIMIT) {
    for (const [suspectKey, note] of sessionEgressSuspects) {
      if (now - note.at > EGRESS_REASON_TTL_MS) sessionEgressSuspects.delete(suspectKey);
    }
    if (sessionEgressSuspects.size >= EGRESS_SUSPECT_LIMIT) {
      const oldest = sessionEgressSuspects.keys().next();
      if (!oldest.done) sessionEgressSuspects.delete(oldest.value);
    }
  }
  const existing = sessionEgressSuspects.get(key);
  const entry = existing !== undefined && now - existing.at <= EGRESS_REASON_TTL_MS
    ? existing
    : { destinations: new Set<string>(), at: now };
  entry.at = now;
  if (entry.destinations.size >= EGRESS_SUSPECT_DESTINATIONS && !entry.destinations.has(destination)) {
    entry.destinations.delete(entry.destinations.keys().next().value!);
  }
  entry.destinations.add(destination);
  sessionEgressSuspects.set(key, entry);
  return entry.destinations.size;
}

export function clearBrowserEgressSuspects(orgId: string, sessionId: string): void {
  sessionEgressSuspects.delete(`${orgId}:${sessionId}`);
}

export const BROWSER_EGRESS_UNAVAILABLE_INSTRUCTION =
  "This is a browser-service failure, not a website outage: the page shown is the browser's own error screen, " +
  "which the browser displays when it cannot reach the network at all. Every site looks down to this browser; " +
  "the sites are fine. Do not retry the site, do not try other sites, and do not tell the person any site is " +
  "down. Report the browser service failure plainly and stop until the service is restored.";

const CLOUD_EGRESS_FALLBACK =
  "The cloud browser's network egress is down: the remote browser is running but cannot reach any website.";
const LOCAL_EGRESS_FALLBACK =
  "The browser's network egress is down: the browser is running but cannot reach any website.";

export interface BrowserEgressContext {
  orgId: string;
  sessionId: string;
  cloud: boolean;
  /* Runs BROWSER_EGRESS_PROBE_SCRIPT against the live browser. */
  probe?: () => Promise<{ ok?: boolean; stdout?: string; stderr?: string }>;
  /* Asks the provider whether it sees itself broken; null means it looks fine. */
  providerReason?: () => Promise<string | null>;
}

/* Decides whether one browser result is a dead-egress failure and what the
   reason is. Returns null when the result is a normal page outcome (success or
   an ordinary site-side failure). */
export async function browserEgressFailure(
  result: { ok?: boolean; stdout?: string; stderr?: string },
  ctx: BrowserEgressContext
): Promise<{ errorCode: string | null; message: string } | null> {
  const signal = browserEgressSignal(result);
  if (signal === null) {
    /* A clean load proves egress works, so earlier strikes are stale. */
    clearBrowserEgressSuspects(ctx.orgId, ctx.sessionId);
    return null;
  }
  if (signal.kind === "site") {
    /* A site-class failure proves the request reached the destination: egress
       works again, so any remembered outage is stale. */
    clearBrowserEgressReason(ctx.orgId, ctx.sessionId);
    clearBrowserEgressSuspects(ctx.orgId, ctx.sessionId);
    return null;
  }
  /* The live tab is the arbiter: the probe reads the code off the real error
     page through location.protocol, which page text cannot forge. */
  let errorCode: string | null = null;
  let probeHost: string | null = null;
  if (ctx.probe !== undefined) {
    const probed = await ctx.probe().then(parseBrowserEgressProbe, () => null);
    if (probed === "healthy") {
      clearBrowserEgressReason(ctx.orgId, ctx.sessionId);
      clearBrowserEgressSuspects(ctx.orgId, ctx.sessionId);
      return null;
    } else if (probed !== null && EGRESS_ERROR_CODES.has(probed.code)) {
      errorCode = probed.code;
      probeHost = probed.host;
    } else if (probed !== null) {
      clearBrowserEgressReason(ctx.orgId, ctx.sessionId);
      clearBrowserEgressSuspects(ctx.orgId, ctx.sessionId);
      return null;
    } else if (signal.kind === "egress") errorCode = signal.errorCode;
  } else if (signal.kind === "egress") errorCode = signal.errorCode;
  const provider = ctx.providerReason !== undefined
    ? await ctx.providerReason().catch(() => null)
    : null;
  const recorded = recordedBrowserEgressReason(ctx.orgId, ctx.sessionId);
  /* A live provider answer is fresher than the remembered one, which is kept
     for the calls the provider cannot explain. With no evidence from the
     provider, one tunnel-class failure stays destination-ambiguous (a proxy
     reports a DNS miss with the same code a dead tunnel uses), so the outage
     is only named when a second destination fails the same way. */
  let message = provider ?? recorded ?? null;
  if (message === null && errorCode !== null) {
    /* The live tab names what actually failed, which is unforgeable; the
       output's own text is the fallback. A failure whose destination cannot
       be named never earns a strike: it could be a retry of the same
       unreachable site, and counting it as a different site would invent the
       outage this check exists to prevent. */
    const destination = probeHost ?? browserEgressDestination(result);
    if (destination !== null
      && noteBrowserEgressSuspect(ctx.orgId, ctx.sessionId, destination) >= 2) {
      message = ctx.cloud ? CLOUD_EGRESS_FALLBACK : LOCAL_EGRESS_FALLBACK;
    }
  }
  if (message === null) return null;
  noteBrowserEgressReason(ctx.orgId, ctx.sessionId, message);
  return { errorCode, message };
}

/* Classifies a browser tool-result event as the dead-egress failure for the
   automation channel, mirroring browserSignInFailure in browser-auth.ts. The
   tool's own message is carried so the pause the owner sees names the real
   cause, not a generic outage. */
export function browserEgressToolFailure(value: unknown): { message?: string; outcomeUnknown: boolean } | null {
  if (!value || typeof value !== "object") return null;
  const result = value as { kind?: unknown; toolName?: unknown; output?: { code?: unknown; message?: unknown; browserOutcomeUnknown?: unknown } };
  if (result.kind !== "tool-result" || result.toolName !== "browser" || !result.output
    || result.output.code !== "browser_egress_unavailable") return null;
  return {
    ...(typeof result.output.message === "string" ? { message: result.output.message } : {}),
    outcomeUnknown: result.output.browserOutcomeUnknown === true
  };
}
