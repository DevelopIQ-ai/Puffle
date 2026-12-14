/**
 * The CDP filter between a chat's VM and the member's shared browser. Several
 * chats of one person use one provider browser, so the runtime decides, frame
 * by frame, what each chat may do.
 *
 * - A chat controls only the tabs it created. It cannot list, attach to,
 *   navigate or close another chat's tab, and it cannot stop the browser.
 * - No chat reads, writes or clears cookies or storage through CDP, in either
 *   direction. Page scripts can still read what the page itself can read, which
 *   the plan accepts.
 * - A frame the filter cannot understand closes the relay. It never forwards a
 *   frame it did not classify.
 *
 * Commands without a session id go to the browser itself, so they use an
 * allowlist. Commands on an owned session use a denylist for ordinary domains
 * and an allowlist for the domains that can reach cookies or other chats
 * (`Network`, `Target`, `Browser`), so a method added by a later Chrome fails
 * closed.
 */

/** Ids at or above this belong to the filter's own requests and never come from the VM. */
const INTERNAL_ID_FLOOR = 2_000_000_000;
const INTERNAL_LIST_ID = INTERNAL_ID_FLOOR + 1;
const INTERNAL_CREATE_ID = INTERNAL_ID_FLOOR + 2;
/** The origin and path of an http or https address, never its query or fragment, which can hold tokens. */
export function webPage(address: string): string | undefined {
  try {
    const url = new URL(address);
    return url.protocol === "https:" || url.protocol === "http:" ? url.origin + url.pathname : undefined;
  } catch { return undefined; }
}

/* A tab id this chat does not own right now. It can be another chat's tab, or one of this chat's that closed when its
   browser or tab was restarted, so the refusal must not claim it is another chat's. */
const NOT_THIS_CHATS_TAB = "This tab is not one of this chat's tabs in the current browser. It belongs to another chat, "
  + "or it closed when the browser or the tab was restarted. List your tabs before you continue.";
const BOOTSTRAP_TIMEOUT_MS = 10_000;

export const DENIED_DOMAINS: ReadonlySet<string> = new Set([
  "Storage", "DOMStorage", "IndexedDB", "CacheStorage", "Fetch"
]);

/** Named even when their domain is open: every CDP method with cookie in its name. */
export const DENIED_METHODS: ReadonlySet<string> = new Set([
  "Page.getCookies", "Page.deleteCookie", "Emulation.setDocumentCookieDisabled",
  "Network.getCookies", "Network.getAllCookies", "Network.setCookie", "Network.setCookies",
  "Network.deleteCookies", "Network.clearBrowserCookies", "Network.canClearBrowserCookies",
  "Network.setCookieControls"
]);

/** The only `Network` methods a chat may call. Anything else in the domain is refused. */
export const ALLOWED_NETWORK_METHODS: ReadonlySet<string> = new Set([
  "enable", "disable", "setCacheDisabled", "setExtraHTTPHeaders", "setUserAgentOverride",
  "emulateNetworkConditions", "emulateNetworkConditionsByRule", "overrideNetworkState", "canEmulateNetworkConditions",
  "setBlockedURLs", "getResponseBody", "getRequestPostData", "searchInResponseBody", "setBypassServiceWorker",
  "setAttachDebugStack", "setAcceptedEncodings", "clearAcceptedEncodingsOverride", "getCertificate",
  "getSecurityIsolationStatus", "enableReportingApi"
]);

/** Browser-level commands, which act on the whole browser or on a target by id. */
const BROWSER_LEVEL_TARGET_METHODS: ReadonlySet<string> = new Set([
  "createTarget", "attachToTarget", "closeTarget", "activateTarget", "getTargets", "getTargetInfo",
  "setDiscoverTargets", "detachFromTarget"
]);
const BROWSER_LEVEL_BROWSER_METHODS: ReadonlySet<string> = new Set(["getVersion", "getWindowForTarget"]);

/** Every `Target`, `Browser` and `Network` method that is neither of the allowed sets is refused. */
export const GUARDED_DOMAINS: ReadonlySet<string> = new Set(["Network", "Target", "Browser"]);

const ERROR_CODE = -32601;
/** Keys that carry cookies in CDP events. Removed at any depth from `Network` events. */
const COOKIE_KEYS: ReadonlySet<string> = new Set([
  "headersText", "requestHeadersText", "associatedCookies", "blockedCookies", "cookiePartitionKey", "exemptedCookies"
]);
const COOKIE_HEADERS: ReadonlySet<string> = new Set(["cookie", "set-cookie", "set-cookie2"]);
/** Whole events dropped because their purpose is to carry raw cookies and headers. */
const DROPPED_NETWORK_EVENTS: ReadonlySet<string> = new Set([
  "Network.requestWillBeSentExtraInfo", "Network.responseReceivedExtraInfo", "Network.requestIntercepted",
  "Network.responseReceivedEarlyHints", "Network.policyUpdated"
]);

export type VmFrameVerdict =
  | { readonly forward: string }
  | { readonly reply: string }
  | { readonly close: true };
export type ProviderFrameVerdict =
  | { readonly forward: string }
  | { readonly drop: true }
  | { readonly close: true };

export interface CloudTabFilterOptions {
  /** Tabs this chat already owns in the browser it is attached to. */
  readonly ownedTargetIds?: Iterable<string>;
  /** Called when the chat opens a tab, so the runtime can persist ownership. */
  readonly onTargetOpened?: (targetId: string) => void | Promise<void>;
  /** Called when an owned tab closes or is gone from the browser. */
  readonly onTargetClosed?: (targetId: string) => void | Promise<void>;
  /** The page a chat's first tab opens on. */
  readonly startUrl?: string;
}

interface PendingRequest { readonly method: string; readonly params: Record<string, unknown>; readonly sessionId?: string }
type Frame = Record<string, unknown>;

function parseFrame(text: unknown): Frame | null {
  if (typeof text !== "string") return null;
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Frame : null;
  } catch {
    return null;
  }
}

const asRecord = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};

/** Removes cookie-bearing keys and headers from a Network event, at any depth. */
function stripCookies(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripCookies);
  if (typeof value !== "object" || value === null) return value;
  const result: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (COOKIE_KEYS.has(key) || COOKIE_HEADERS.has(key.toLowerCase())) continue;
    result[key] = stripCookies(entry);
  }
  return result;
}

/** What the filter did during one relay, for the trace. Method names only, never frame content. */
export interface CloudTabFilterDiagnostics {
  readonly closeReason?: string;
  readonly refusedMethods: Readonly<Record<string, number>>;
  readonly tabsOwned: number;
  readonly tabsOpened: number;
  readonly tabsClosed: number;
  readonly crashedTargets: number;
  readonly tabRecordFailures: number;
  readonly lastTabRecordError?: string;
}

export class CloudTabFilter {
  private readonly targets = new Set<string>();
  private closeReason: string | undefined;
  private readonly refused = new Map<string, number>();
  private readonly counts = { opened: 0, closed: 0, crashed: 0, recordFailures: 0 };
  private lastRecordError: string | undefined;
  /** Sessions this chat may use, mapped to the target they belong to. Child frames of owned pages join by auto-attach. */
  private readonly sessions = new Map<string, string>();
  /** Bounded provenance for sessions the browser detached, not arbitrary ids. */
  private readonly retiredSessions = new Map<string, string>();
  private readonly pending = new Map<number, PendingRequest>();
  private sendToProvider: ((frame: string) => void) | undefined;
  /** The last web page this relay's script asked a tab to open, origin and path only. */
  private openedPage: string | undefined;
  private bootstrapped: { resolve: () => void; reject: (error: Error) => void } | undefined;

  constructor(private readonly options: CloudTabFilterOptions = {}) {
    for (const id of options.ownedTargetIds ?? []) this.targets.add(id);
  }

  /** The last web page the script opened through this relay, as origin and path, never query or fragment. */
  lastOpenedPage(): string | undefined {
    return this.openedPage;
  }

  /** The tabs this chat owns right now. */
  ownedTargetIds(): string[] {
    return [...this.targets];
  }

  diagnostics(): CloudTabFilterDiagnostics {
    return {
      ...(this.closeReason === undefined ? {} : { closeReason: this.closeReason }),
      refusedMethods: Object.fromEntries(this.refused),
      tabsOwned: this.targets.size,
      tabsOpened: this.counts.opened,
      tabsClosed: this.counts.closed,
      crashedTargets: this.counts.crashed,
      tabRecordFailures: this.counts.recordFailures,
      ...(this.lastRecordError === undefined ? {} : { lastTabRecordError: this.lastRecordError })
    };
  }

  /** The first reason a frame closed the relay is the one that ended it. */
  private closeWith(reason: string): { close: true } {
    this.closeReason ??= reason;
    return { close: true };
  }

  /**
   * Makes sure the chat has a tab before any script frame flows. It lists the
   * browser's tabs, forgets owned tabs that are gone, and opens a blank tab
   * when none remain, so a script never attaches to another chat's page.
   */
  start(sendToProvider: (frame: string) => void): Promise<void> {
    this.sendToProvider = sendToProvider;
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("The browser did not answer the tab setup.")), BOOTSTRAP_TIMEOUT_MS);
      this.bootstrapped = {
        resolve: () => { clearTimeout(timer); resolve(); },
        reject: error => { clearTimeout(timer); reject(error); }
      };
      sendToProvider(JSON.stringify({ id: INTERNAL_LIST_ID, method: "Target.getTargets" }));
    });
  }

  /** Decides what happens to one frame the VM sent toward the browser. */
  fromVm(text: unknown): VmFrameVerdict {
    const frame = parseFrame(text);
    if (frame === null) return this.closeWith("vm_frame_unparsable");
    const { id, method, sessionId } = frame;
    if (!Number.isInteger(id) || typeof method !== "string" || (sessionId !== undefined && typeof sessionId !== "string")) return this.closeWith("vm_frame_malformed");
    const requestId = id as number;
    if (requestId < 0 || requestId >= INTERNAL_ID_FLOOR) return this.closeWith("vm_frame_reserved_id");
    if (frame.params !== undefined && (typeof frame.params !== "object" || frame.params === null || Array.isArray(frame.params))) return this.closeWith("vm_frame_params_malformed");
    const params = asRecord(frame.params);
    const refuse = (message: string): VmFrameVerdict => {
      const key = /^[A-Za-z0-9]+\.[A-Za-z0-9]+$/u.test(method) ? method : "invalid";
      if (this.refused.has(key) || this.refused.size < 32) this.refused.set(key, (this.refused.get(key) ?? 0) + 1);
      return { reply: JSON.stringify({ id: requestId, error: { code: ERROR_CODE, message }, ...(sessionId === undefined ? {} : { sessionId }) }) };
    };
    const forward = (): VmFrameVerdict => {
      if ((method === "Page.navigate" || method === "Target.createTarget") && typeof params.url === "string") {
        const page = webPage(params.url);
        if (page !== undefined) this.openedPage = page;
      }
      this.pending.set(requestId, { method, params, ...(sessionId === undefined ? {} : { sessionId: sessionId as string }) });
      return { forward: JSON.stringify(frame) };
    };
    const [domain, name] = splitMethod(method);
    if (domain === null || name === null) return refuse("Unknown CDP method.");
    if (DENIED_METHODS.has(method)) return refuse("This CDP method is not available in the cloud browser.");
    if (DENIED_DOMAINS.has(domain)) return refuse("This CDP domain is not available in the cloud browser.");

    if (sessionId === undefined) return this.browserLevel(domain, name, params, forward, refuse);

    const target = this.sessions.get(sessionId as string);
    if (target === undefined) {
      const retiredTarget = this.retiredSessions.get(sessionId as string);
      if (retiredTarget !== undefined && this.targets.has(retiredTarget)) return {
        reply: JSON.stringify({ id: requestId, sessionId, error: { code: -32001,
          message: "The owned browser session detached before dispatch.", data: { targetId: retiredTarget, dispatched: false } } })
      };
      return refuse("This session belongs to another chat.");
    }
    if (domain === "Network") {
      return ALLOWED_NETWORK_METHODS.has(name) ? forward() : refuse("This Network method is not available in the cloud browser.");
    }
    if (domain === "Target") {
      /* Auto-attach of child frames needs the flattened form. Anything else on
         a session would reach targets outside the chat's own. */
      return name === "setAutoAttach" && params.flatten === true ? forward() : refuse("This Target method is not available on a page session.");
    }
    if (domain === "Browser") return refuse("Browser methods are not available on a page session.");
    return forward();
  }

  private browserLevel(
    domain: string, name: string, params: Record<string, unknown>,
    forward: () => VmFrameVerdict, refuse: (message: string) => VmFrameVerdict
  ): VmFrameVerdict {
    const owned = (key: string): boolean => typeof params[key] === "string" && this.targets.has(params[key] as string);
    if (domain === "Target" && BROWSER_LEVEL_TARGET_METHODS.has(name)) {
      switch (name) {
        case "createTarget":
          if (params.browserContextId !== undefined) return refuse("A tab cannot be opened in another browser context.");
          return forward();
        case "attachToTarget":
          return owned("targetId") && params.flatten === true ? forward() : refuse(NOT_THIS_CHATS_TAB);
        case "closeTarget": case "activateTarget": case "getTargetInfo":
          return owned("targetId") ? forward() : refuse(NOT_THIS_CHATS_TAB);
        case "detachFromTarget":
          return typeof params.sessionId === "string" && this.sessions.has(params.sessionId) ? forward() : refuse("This session belongs to another chat.");
        default:
          return forward();
      }
    }
    if (domain === "Browser" && BROWSER_LEVEL_BROWSER_METHODS.has(name)) {
      if (name === "getWindowForTarget" && !owned("targetId")) return refuse(NOT_THIS_CHATS_TAB);
      return forward();
    }
    return refuse("This command is not available on the shared browser.");
  }

  /** Decides what happens to one frame the browser sent toward the VM. */
  fromProvider(text: unknown): ProviderFrameVerdict {
    const frame = parseFrame(text);
    if (frame === null) return this.closeWith("provider_frame_unparsable");
    if (typeof frame.id === "number") return this.response(frame);
    if (typeof frame.method !== "string") return this.closeWith("provider_frame_malformed");
    return this.event(frame, frame.method);
  }

  private response(frame: Frame): ProviderFrameVerdict {
    const id = frame.id as number;
    if (id === INTERNAL_LIST_ID || id === INTERNAL_CREATE_ID) {
      this.internalResponse(id, frame);
      return { drop: true };
    }
    const request = this.pending.get(id);
    if (request === undefined) return this.closeWith("provider_reply_unrequested");
    this.pending.delete(id);
    const result = asRecord(frame.result);
    const failed = frame.error !== undefined;
    if (!failed) {
      switch (request.method) {
        case "Target.createTarget":
          if (typeof result.targetId === "string") this.own(result.targetId);
          break;
        case "Target.attachToTarget":
          if (typeof result.sessionId === "string" && typeof request.params.targetId === "string"
              && this.targets.has(request.params.targetId)) {
            this.sessions.set(result.sessionId, request.params.targetId);
          }
          break;
        case "Target.closeTarget":
          if (typeof request.params.targetId === "string") this.release(request.params.targetId);
          break;
        case "Target.detachFromTarget":
          if (typeof request.params.sessionId === "string") this.retireSession(request.params.sessionId);
          break;
        case "Target.getTargets": {
          const infos = Array.isArray(result.targetInfos) ? result.targetInfos : [];
          const visible = infos.filter(info => typeof asRecord(info).targetId === "string" && this.targets.has(asRecord(info).targetId as string));
          return { forward: JSON.stringify({ ...frame, result: { ...result, targetInfos: visible } }) };
        }
        default:
          break;
      }
    }
    return { forward: JSON.stringify(frame) };
  }

  private internalResponse(id: number, frame: Frame): void {
    const waiting = this.bootstrapped;
    if (waiting === undefined) return;
    if (frame.error !== undefined) { waiting.reject(new Error("The browser refused the tab setup.")); return; }
    const result = asRecord(frame.result);
    if (id === INTERNAL_LIST_ID) {
      const infos = Array.isArray(result.targetInfos) ? result.targetInfos.map(asRecord) : [];
      const present = new Set(infos.filter(info => info.type === "page").map(info => info.targetId));
      for (const owned of this.targets) if (!present.has(owned)) this.release(owned);
      if (this.targets.size > 0) { this.bootstrapped = undefined; waiting.resolve(); return; }
      this.sendToProvider?.(JSON.stringify({
        id: INTERNAL_CREATE_ID, method: "Target.createTarget", params: { url: this.options.startUrl ?? "about:blank" }
      }));
      return;
    }
    if (typeof result.targetId !== "string") { waiting.reject(new Error("The browser did not open a tab.")); return; }
    this.own(result.targetId);
    this.bootstrapped = undefined;
    waiting.resolve();
  }

  private event(frame: Frame, method: string): ProviderFrameVerdict {
    const params = asRecord(frame.params);
    const sessionId = typeof frame.sessionId === "string" ? frame.sessionId : undefined;
    if (frame.sessionId !== undefined && sessionId === undefined) return this.closeWith("provider_event_session_malformed");
    const [domain] = splitMethod(method);
    if (domain === "Target") return this.targetEvent(frame, method, params, sessionId);
    if (sessionId === undefined || !this.sessions.has(sessionId)) return { drop: true };
    if (domain === "Network") {
      if (DROPPED_NETWORK_EVENTS.has(method)) return { drop: true };
      return { forward: JSON.stringify({ ...frame, params: stripCookies(params) }) };
    }
    return { forward: JSON.stringify(frame) };
  }

  private targetEvent(frame: Frame, method: string, params: Record<string, unknown>, sessionId: string | undefined): ProviderFrameVerdict {
    const info = asRecord(params.targetInfo);
    const targetId = typeof info.targetId === "string" ? info.targetId : typeof params.targetId === "string" ? params.targetId : undefined;
    const forward = (): ProviderFrameVerdict => ({ forward: JSON.stringify(frame) });
    switch (method) {
      case "Target.attachedToTarget": {
        const child = typeof params.sessionId === "string" ? params.sessionId : undefined;
        if (child === undefined || targetId === undefined) return { drop: true };
        /* A child of an owned page session (a frame in another process) belongs
           to the chat. A page the chat created arrives with no parent session. */
        const parentOwned = sessionId !== undefined && this.sessions.has(sessionId);
        if (parentOwned || (sessionId === undefined && this.targets.has(targetId))) {
          this.sessions.set(child, targetId);
          return forward();
        }
        return { drop: true };
      }
      case "Target.detachedFromTarget": {
        const gone = typeof params.sessionId === "string" ? params.sessionId : undefined;
        if (gone === undefined || !this.sessions.has(gone)) return { drop: true };
        this.retireSession(gone);
        return forward();
      }
      case "Target.targetCreated": case "Target.targetInfoChanged": case "Target.targetCrashed":
        if (method === "Target.targetCrashed" && targetId !== undefined && this.targets.has(targetId)) this.counts.crashed += 1;
        /* A page that one of this chat's own pages opened, such as a target="_blank"
           link or an OAuth popup, belongs to the chat. The browser sets openerId and a
           page cannot forge it, so a page opened by another chat's tab is never adopted. */
        if (targetId !== undefined && !this.targets.has(targetId) && info.type === "page"
            && typeof info.openerId === "string" && this.targets.has(info.openerId)) this.own(targetId);
        return targetId !== undefined && this.targets.has(targetId) ? forward() : { drop: true };
      case "Target.targetDestroyed":
        if (targetId === undefined || !this.targets.has(targetId)) return { drop: true };
        this.release(targetId);
        return forward();
      default:
        return { drop: true };
    }
  }

  private own(targetId: string): void {
    if (this.targets.has(targetId)) return;
    this.targets.add(targetId);
    this.counts.opened += 1;
    void Promise.resolve(this.options.onTargetOpened?.(targetId)).catch(cause => this.recordFailed(cause));
  }

  private release(targetId: string): void {
    if (!this.targets.delete(targetId)) return;
    for (const [session, target] of this.sessions) if (target === targetId) this.sessions.delete(session);
    for (const [session, target] of this.retiredSessions) if (target === targetId) this.retiredSessions.delete(session);
    this.counts.closed += 1;
    void Promise.resolve(this.options.onTargetClosed?.(targetId)).catch(cause => this.recordFailed(cause));
  }

  /** A tab ownership row that did not save leaves the pane unable to show that tab. */
  private recordFailed(cause: unknown): void {
    this.counts.recordFailures += 1;
    this.lastRecordError = cause instanceof Error ? `${cause.name}: ${cause.message}`.slice(0, 200) : typeof cause;
  }

  private retireSession(sessionId: string): void {
    const targetId = this.sessions.get(sessionId);
    if (targetId === undefined) return;
    this.sessions.delete(sessionId);
    if (this.targets.has(targetId)) this.retiredSessions.set(sessionId, targetId);
    while (this.retiredSessions.size > 128) this.retiredSessions.delete(this.retiredSessions.keys().next().value!);
  }
}

function splitMethod(method: string): [string | null, string | null] {
  const dot = method.indexOf(".");
  if (dot <= 0 || dot === method.length - 1 || !/^[A-Za-z0-9]+\.[A-Za-z0-9]+$/u.test(method)) return [null, null];
  return [method.slice(0, dot), method.slice(dot + 1)];
}
