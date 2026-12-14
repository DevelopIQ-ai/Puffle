"use client";

/**
 * The pane's own line into a live cloud browser's screen.
 *
 * The provider's hosted live page draws the remote browser and forwards
 * pointer and key events itself, and it is a page the pane cannot reach into:
 * its key handler drops every keystroke while its viewer div is not focused,
 * and drops all of them while an IME composition is open, so typing on it
 * loses characters and Backspace does nothing. To take control without
 * inheriting those losses the pane drives the browser the same way that page
 * does: one connection to the browser's control address, kept open while the
 * browser is shown. Over it the pane reads the screen one frame at a time and
 * sends each pointer and key event once, in call order, on the same socket, so
 * nothing the pane sends can arrive out of order or twice. Events that happen
 * while the line is down are dropped whole rather than landed late into a
 * different page. The address is the owner's own credential for the browser,
 * the same one its live page carries.
 */

/** One screen frame and the page geometry needed to map clicks back onto it. */
export interface BrowserScreenFrame {
  /** JPEG bytes, base64, straight off the wire. */
  readonly data: string;
  readonly metadata: FrameMetadata;
}

export interface FrameMetadata {
  readonly deviceWidth: number;
  readonly deviceHeight: number;
  readonly pageScaleFactor: number;
  readonly offsetTop: number;
  readonly scrollOffsetX: number;
  readonly scrollOffsetY: number;
}

/**
 * A background page is healthy but not foreground; only a live frame authorizes input.
 * An unresponsive page is attached but draws nothing while the browser itself still answers on
 * the same line, so the line is neither reconnected nor lost and the last frame stays up.
 */
export type BrowserScreenStatus = "connecting" | "live" | "background" | "unresponsive" | "ownership_unverified" | "reconnecting" | "lost";

export interface BrowserScreenHandlers {
  onFrame(frame: BrowserScreenFrame): void;
  onStatus(status: BrowserScreenStatus): void;
  /** Remember only a target whose owned frame was accepted for display. */
  onTarget?(targetId: string): void;
  /** First-frame milestones, measured from opening this viewer. No URLs or page data. */
  onStartupTiming?(timing: BrowserScreenStartupTiming): void;
  /** Why the line dropped, stalled or gave up. Close codes and the pane's own error text only. */
  onDiagnostic?(diagnostic: BrowserScreenDiagnostic): void;
}

export type BrowserScreenDiagnostic =
  | { kind: "socket_open"; attempt: number }
  | { kind: "socket_closed"; attempt: number; code: number; clean: boolean }
  | { kind: "frame_stall"; attempt: number }
  | { kind: "frame_refresh"; attempt: number }
  | { kind: "setup_failed"; attempt: number; error: string }
  | { kind: "reconnecting"; attempt: number }
  | { kind: "lost"; attempt: number };

export interface BrowserScreenStartupTiming {
  socketOpenMs?: number;
  targetsFoundMs?: number;
  attachedMs?: number;
  firstFrameMs?: number;
}

/** One key event as the DOM reports it; the mapping to the wire happens here. */
export interface KeyInput {
  readonly key: string;
  readonly code: string;
  readonly windowsVirtualKeyCode: number;
  /** CDP bitmask: Alt 1, Ctrl 2, Meta 4, Shift 8. */
  readonly modifiers: number;
  readonly autoRepeat: boolean;
  /** The character the key produces; absent on keys that produce none. */
  readonly text?: string;
  readonly unmodifiedText?: string;
}

export interface MouseInput {
  readonly type: "mousePressed" | "mouseReleased" | "mouseMoved" | "mouseWheel";
  /** Page coordinates, already mapped off the drawn frame. */
  readonly x: number;
  readonly y: number;
  /** left, right or middle on press and release; none on move and wheel. */
  readonly button: "left" | "right" | "middle" | "none";
  readonly buttons: number;
  readonly clickCount: number;
  readonly deltaX: number;
  readonly deltaY: number;
  readonly modifiers: number;
}

export interface BrowserScreenSession {
  /** An explicit owner request to bring this chat's page into view. */
  takeControl(): void;
  keyDown(input: KeyInput): void;
  keyUp(input: KeyInput): void;
  /** Sends text with no key events behind it: a paste or a finished IME composition. */
  insertText(text: string): void;
  mouse(input: MouseInput): void;
  /** The box the frames should be sized for; takes effect on the next frame. */
  resize(width: number, height: number, dpr: number): void;
  disconnect(): void;
}

const CALL_TIMEOUT_MS = 10_000;
/** How long the browser gets to answer a browser-level command before the line counts as dead. */
const LINE_CHECK_MS = 5_000;
const RECONNECT_DELAYS_MS = [1_000, 2_000, 4_000, 8_000];
/** The longest wait between ownership checks that keep failing. */
const SCOPE_RETRY_MAX_MS = 8_000;
/** Check a quiet screen without treating an unchanged page as a dead socket. */
const FRAME_STALL_MS = 10_000;
/* The provider screencast is JPEG frames; the size floor is the one its own
   viewer uses so a small pane still gets a legible page. */
const FRAME_FORMAT = "jpeg";
const FRAME_QUALITY = 80;
const FRAME_MIN_SIDE = 800;
const FRAME_SCALE = 1.5;
/* A page this chat's relay just opened is recorded a moment after the browser
   announces it, so a new page is asked about a few times before it is judged
   to belong to another chat. */
const SCOPE_RETRY_MS = 250;
const SCOPE_ATTEMPTS = 4;

interface TargetInfo {
  targetId: string;
  type: string;
  openerId?: string;
}

type Answer = Record<string, unknown>;

/** A command nobody answered. A refusal is an answer, so it is not one of these. */
class CallTimeout extends Error {}

/** Which of these page targets belong to this chat. `scoped: false` means the browser has no tab ownership and every page is shown. */
export type BrowserTabScope = (targetIds: readonly string[], signal?: AbortSignal, popupCandidates?: readonly string[]) => Promise<{ scoped: boolean; owned: readonly string[]; preferredTarget?: string }>;

interface BrowserScreenOptions {
  /** A previous displayed target, still subject to the current ownership check. */
  initialTarget?: string;
  /**
   * The browser is shared by all of a person's chats, so the pane shows only
   * the pages the server says belong to this chat. A page that is not this
   * chat's is never attached to, shown or typed into. Without it, every page
   * is shown as before. When the check fails, no page is shown.
   */
  scope?: BrowserTabScope;
  /** How long a new page may take to appear as this chat's before it is judged to be another chat's. */
  scopeRetryMs?: number;
  connect?: (url: string) => WebSocket;
  /** Reconnect delays in ms; tests pass their own to skip the wait. */
  retryDelays?: readonly number[];
  /** How long to wait for an initial frame, or before refreshing a quiet screen. */
  frameStallMs?: number;
}

/**
 * Opens the pane's control channel to a live cloud browser and keeps it open:
 * attaches to the browser's active page, starts its screencast, and owns every
 * event the pane sends. On a dropped line it retries a few times, reattaching
 * to the visible tab when the browser is still there, and only after those tries
 * runs out does it report the line lost.
 */
export function openBrowserScreen(
  controlUrl: string,
  handlers: BrowserScreenHandlers,
  options: BrowserScreenOptions = {}
): BrowserScreenSession {
  const connect = options.connect ?? ((url) => new WebSocket(url));
  const retryDelays = options.retryDelays ?? RECONNECT_DELAYS_MS;
  const frameStallMs = options.frameStallMs ?? FRAME_STALL_MS;
  const scope = options.scope;
  const scopeRetryMs = options.scopeRetryMs ?? SCOPE_RETRY_MS;
  const judging = new Set<string>();
  // Hints only: the server independently verifies every popup's ancestry.
  const popupCandidates = new Set<string>();
  const startedAt = performance.now();
  const startupTiming: BrowserScreenStartupTiming = {};
  const markStartup = (stage: keyof BrowserScreenStartupTiming) => {
    if (startupTiming.firstFrameMs !== undefined || startupTiming[stage] !== undefined) return;
    startupTiming[stage] = performance.now() - startedAt;
    handlers.onStartupTiming?.({ ...startupTiming });
  };

  let socket: WebSocket | null = null;
  let scopeAbort = new AbortController();
  let scopeChecks = new Map<string, Promise<Awaited<ReturnType<BrowserTabScope>> | null>>();
  let closed = false;
  let attempts = 0;
  let next = 0;
  let status: BrowserScreenStatus = "connecting";
  /* The page targets the browser knows about and the one the pane is attached
     to and driving. */
  let pages: string[] = [];
  let attachedTarget: string | null = null;
  let lastTarget = options.initialTarget;
  let attachedSession: string | null = null;
  let attachedVisible = true;
  let announcedTarget: string | null = null;
  let targetVersion = 0;
  let showing: Promise<void> = Promise.resolve();
  /* The session the frame on display belongs to. Input follows what the
     person sees: until a frame from the page the pane is attached to is
     actually drawn, nothing may be typed into it. */
  let shownSession: string | null = null;
  let frameSequence = 0;
  let receivedFrame = false;
  let controlRequested = false;
  let box = { width: FRAME_MIN_SIDE, height: FRAME_MIN_SIDE, dpr: 1 };
  let stallTimer: ReturnType<typeof setTimeout> | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let tabRetryTimer: ReturnType<typeof setTimeout> | null = null;
  /* The server has not yet said which pages are this chat's: the last ownership
     check timed out or failed. Nothing is shown or typed into while it is true.
     It is no evidence about the line, so it spends no reconnect budget, and the
     check is asked again until it answers. */
  let ownershipUnverified = false;
  /* Ownership checks that failed in a row. Each one doubles the wait before the next, so a server that keeps failing is not asked twice a second. */
  let scopeFailures = 0;
  /* A browser-level check is in flight, and a second stall waits for its answer. */
  let checking = false;
  let pageChecking = false;
  let pageUnresponsive = false;
  let pageCheckTimer: ReturnType<typeof setTimeout> | null = null;
  const pending = new Map<number, { resolve: (answer: Answer) => void; reject: (error: Error) => void }>();
  type Probe = { targetId: string; sessionId: string | null; socket: WebSocket; version: number; valid: boolean };
  const probes = new Set<Probe>();
  const destroyedTargets = new Set<string>();
  const detachedSessions = new Set<string>();

  const report = (nextStatus: BrowserScreenStatus) => {
    if (status === nextStatus) return;
    status = nextStatus;
    handlers.onStatus(status);
  };
  const diagnose = (diagnostic: BrowserScreenDiagnostic) => {
    try { handlers.onDiagnostic?.(diagnostic); } catch { /* Diagnostics never affect the line. */ }
  };

  const failAll = (error: Error) => {
    for (const waiter of pending.values()) waiter.reject(error);
    pending.clear();
  };

  const clearStall = () => {
    if (stallTimer !== null) clearTimeout(stallTimer);
    stallTimer = null;
  };

  const clearTabRetry = () => {
    if (tabRetryTimer !== null) clearTimeout(tabRetryTimer);
    tabRetryTimer = null;
  };

  const clearPageCheck = () => {
    if (pageCheckTimer !== null) clearTimeout(pageCheckTimer);
    pageCheckTimer = null;
  };

  const armStall = () => {
    clearStall();
    if (closed || status === "background" || !Number.isFinite(frameStallMs)) return;
    stallTimer = setTimeout(() => {
      stallTimer = null;
      const live = socket;
      if (live === null) return;
      /* No owned page is on display while ownership is unverified, so a missing frame is no stall. */
      if (ownershipUnverified) return;
      // The page is already known not to draw, so only the browser's own answer matters now.
      if (status === "unresponsive") {
        void checkLine(live);
        return;
      }
      if (!receivedFrame) {
        diagnose({ kind: "frame_stall", attempt: attempts });
        void checkLine(live);
        return;
      }
      // A still page sends no frames. Recheck its owned tabs and restart only
      // its screencast. A page that stops answering asks the browser whether
      // the line is alive, and a refused protocol request still drops the line.
      const seen = frameSequence;
      const previous = attachedSession;
      const deadline = setTimeout(() => {
        if (socket === live && frameSequence === seen && !ownershipUnverified) {
          diagnose({ kind: "frame_stall", attempt: attempts });
          void checkLine(live);
        }
      }, CALL_TIMEOUT_MS);
      void show().then(async () => {
        if (socket !== live || frameSequence !== seen) return;
        if (attachedTarget === null || !pages.includes(attachedTarget)) {
          shownSession = null;
          return;
        }
        if (attachedSession !== previous || !attachedVisible) return;
        const sessionId = attachedSession;
        const version = targetVersion;
        if (sessionId === null) return;
        diagnose({ kind: "frame_refresh", attempt: attempts });
        await call("Page.stopScreencast", {}, sessionId);
        if (socket !== live || attachedSession !== sessionId || targetVersion !== version) return;
        await call("Page.startScreencast", screencastParams(), sessionId);
      }).catch((cause: unknown) => {
        if (socket === live && frameSequence === seen && !ownershipUnverified) {
          diagnose({ kind: "frame_stall", attempt: attempts });
          settle(live, cause);
        }
      }).finally(() => {
        clearTimeout(deadline);
        if (socket === live && frameSequence === seen) armStall();
      });
    }, frameStallMs);
  };

  /** A command that needs its answer. Answers resolve by id, in or out of order, while the wire itself stays ordered. */
  const call = (method: string, params: Record<string, unknown> = {}, sessionId?: string, timeoutMs = CALL_TIMEOUT_MS): Promise<Answer> =>
    new Promise((resolve, reject) => {
      if (socket === null || socket.readyState !== 1) {
        reject(new Error("browser line is down"));
        return;
      }
      next += 1;
      const id = next;
      const timer = setTimeout(() => {
        if (pending.delete(id)) reject(new CallTimeout(`${method} timed out`));
      }, timeoutMs);
      pending.set(id, {
        resolve: (answer) => { clearTimeout(timer); resolve(answer); },
        reject: (error) => { clearTimeout(timer); reject(error); }
      });
      try {
        socket.send(JSON.stringify({ id, method, params, ...(sessionId === undefined ? {} : { sessionId }) }));
      } catch (cause) {
        pending.delete(id);
        clearTimeout(timer);
        reject(cause instanceof Error ? cause : new Error(String(cause)));
      }
    });

  /* An input event that needs no answer. It still carries an id because the
     protocol requires one; its response is ignored by the message path. A
     send that cannot go out is dropped whole, never queued to land late. */
  const send = (method: string, params: Record<string, unknown>, sessionId?: string, connection = socket) => {
    if (connection === null || connection.readyState !== 1) return;
    next += 1;
    try {
      connection.send(JSON.stringify({ id: next, method, params, ...(sessionId === undefined ? {} : { sessionId }) }));
    } catch {}
  };

  /** The screencast as the pane is sized to show it. */
  const screencastParams = () => ({
    format: FRAME_FORMAT,
    quality: FRAME_QUALITY,
    maxWidth: Math.max(FRAME_MIN_SIDE, Math.round(box.width * box.dpr * FRAME_SCALE)),
    maxHeight: Math.max(FRAME_MIN_SIDE, Math.round(box.height * box.dpr * FRAME_SCALE)),
    everyNthFrame: 1
  });

  /** Lets go of the page the pane was attached to, if it still is. */
  const release = async () => {
    const live = socket;
    const session = attachedSession;
    const frozen = status === "unresponsive";
    attachedSession = null;
    pageUnresponsive = false;
    clearPageCheck();
    shownSession = null;
    if (frozen) {
      // No page is attached any more, so nothing is left that is not responding.
      receivedFrame = false;
      report("connecting");
    }
    if (session === null) return;
    // A frozen page cannot answer the stop, and detaching ends its stream anyway.
    if (!frozen) await call("Page.stopScreencast", {}, session).catch(() => undefined);
    if (socket !== live) return;
    await call("Target.detachFromTarget", { sessionId: session }).catch(() => undefined);
  };

  const detach = async (connection: WebSocket, sessionId: string) => {
    if (socket === connection) await call("Target.detachFromTarget", { sessionId }).catch(() => undefined);
    else send("Target.detachFromTarget", { sessionId }, undefined, connection);
  };

  const discardProbe = async (probe: Probe) => {
    if (!probes.delete(probe)) return;
    probe.valid = false;
    if (probe.sessionId !== null) await detach(probe.socket, probe.sessionId);
  };

  const usableProbe = (probe: Probe, current: () => boolean) => current() && probes.has(probe) && probe.valid
    && socket === probe.socket && targetVersion === probe.version && !destroyedTargets.has(probe.targetId)
    && (probe.sessionId === null || !detachedSessions.has(probe.sessionId));

  /* A line that cannot serve is as dead as a closed one: dropping it runs
     the same reconnect a dropped line does, instead of leaving the pane live
     on an attach that never drew. When the line already closed, its own close
     handler owns the retry, and a second one would only race it with another
     socket. */
  const dropLine = () => {
    const failed = socket;
    if (failed === null) return;
    try { failed.close(); } catch {}
    if (socket === failed) {
      socket = null;
      scopeAbort.abort();
      clearStall();
      clearPageCheck();
      clearTabRetry();
      failAll(new Error("browser line closed"));
      retry();
    }
  };

  /* A page that does not answer is not a dead line. A browser-level command on this same
     socket tells them apart. An answer keeps the line and the reconnect budget, and the pane
     shows the page as not responding. Silence drops the line the way a closed socket does.
     The answer takes up to 5 s. Frames may end an ordinary stall, but cannot refute
     a timed-out JavaScript check. The state is read before the request, and an answer
     that finds the frame sequence, the attached target or its session changed describes a page that
     is no longer the one on display, so it is discarded. */
  const checkLine = async (live: WebSocket) => {
    if (checking) return;
    checking = true;
    const seen = frameSequence;
    const session = attachedSession;
    const target = attachedTarget;
    let alive = true;
    try {
      await call("Target.getTargets", {}, undefined, LINE_CHECK_MS);
    } catch {
      alive = false;
    } finally {
      checking = false;
    }
    if (socket !== live) return;
    if ((!pageUnresponsive && frameSequence !== seen) || attachedSession !== session || attachedTarget !== target) {
      armStall();
      return;
    }
    if (!alive) {
      dropLine();
      return;
    }
    if (status !== "background" && (attachedSession !== null || pages.length > 0)) {
      shownSession = null;
      // A page that cannot answer cannot say it is hidden. Its own frames say it is back.
      if (attachedSession !== null) attachedVisible = true;
      report("unresponsive");
    } else {
      // This chat has no page yet. Ask for the tabs again.
      void show().catch(() => undefined);
    }
    armStall();
  };

  // A compositor can send cached images while its page's JavaScript is hung.
  // This clock is independent of frame arrivals, and checks only the attached
  // owned page. A late answer from a previous target cannot change its successor.
  const armPageCheck = () => {
    if (closed || pageCheckTimer !== null || pageChecking || !Number.isFinite(frameStallMs)
      || ownershipUnverified || !attachedVisible || attachedSession === null || status === "background") return;
    pageCheckTimer = setTimeout(async () => {
      pageCheckTimer = null;
      const live = socket;
      const sessionId = attachedSession;
      const version = targetVersion;
      if (closed || live === null || sessionId === null || ownershipUnverified || !attachedVisible) return;
      pageChecking = true;
      const current = () => !closed && socket === live && attachedSession === sessionId && targetVersion === version;
      try {
        await call("Runtime.evaluate", { expression: "1", returnByValue: true }, sessionId, LINE_CHECK_MS);
        if (current()) {
          pageUnresponsive = false;
          // A still page that recovered draws nothing new by itself. Restarting its
          // screencast makes Chrome send a frame, and that frame returns it to live.
          if (status === "unresponsive") {
            await call("Page.stopScreencast", {}, sessionId).catch(() => undefined);
            if (current()) await call("Page.startScreencast", screencastParams(), sessionId).catch(() => undefined);
          }
        }
      } catch (cause) {
        if (current() && cause instanceof CallTimeout) {
          pageUnresponsive = true;
          shownSession = null;
          await checkLine(live);
        }
      } finally {
        pageChecking = false;
        armPageCheck();
      }
    }, frameStallMs);
  };

  /* A refused command is an answer, so the line is dropped as before. A command nobody
     answered leaves the verdict to the browser. */
  const settle = (live: WebSocket | null, cause: unknown) => {
    if (live === null || socket !== live) return;
    if (cause instanceof CallTimeout) void checkLine(live);
    else dropLine();
  };

  // A healthy background tab has no frame watchdog. Bound ownership reads
  // separately so an unanswered request cannot strand a later Take control.
  const checkScope = (ids: readonly string[], signal: AbortSignal, popups: readonly string[]) => {
    if (scope === undefined || signal.aborted) return Promise.resolve(null);
    const checks = scopeChecks;
    const key = JSON.stringify([[...new Set(ids)].sort(), [...new Set(popups)].sort()]);
    const pending = checks.get(key);
    if (pending !== undefined) return pending;
    const checking = readScope(ids, signal, popups).finally(() => {
      if (checks.get(key) === checking) checks.delete(key);
    });
    checks.set(key, checking);
    return checking;
  };

  const readScope = async (ids: readonly string[], signal: AbortSignal, popups: readonly string[]) => {
    if (scope === undefined) return null;
    const live = socket;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let abort = () => {};
    try {
      return await Promise.race([scope(ids, signal, popups), new Promise<never>((_resolve, reject) => {
        abort = () => reject(new Error("browser ownership check cancelled"));
        if (signal.aborted) { abort(); return; }
        signal.addEventListener("abort", abort, { once: true });
        timer = setTimeout(() => {
          reject(new Error("browser ownership check timed out"));
          /* A slow answer from the server says nothing about the line to the browser,
             so the line stays open and the check is asked again. */
          if (socket === live) diagnose({ kind: "setup_failed", attempt: attempts, error: "browser ownership check timed out" });
        }, CALL_TIMEOUT_MS);
      })]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      signal.removeEventListener("abort", abort);
    }
  };

  /** Attaches to one page target and starts its screen frames. */
  const attach = async (targetId: string, activate: boolean, current: () => boolean, probe?: Probe) => {
    const live = socket;
    if (!current() || destroyedTargets.has(targetId) || probe !== undefined && !usableProbe(probe, current)) return;
    // Send activation first, but do not make attachment wait for its reply.
    // Once attached, pipeline page setup on the same ordered connection.
    await Promise.all([
      activate ? call("Target.activateTarget", { targetId }) : Promise.resolve(),
      (async () => {
        const answer = probe === undefined ? await call("Target.attachToTarget", { targetId, flatten: true }) : { sessionId: probe.sessionId };
        if (typeof answer.sessionId !== "string") throw new Error("browser refused the attach");
        if (!current() || destroyedTargets.has(targetId) || detachedSessions.has(answer.sessionId)
          || probe !== undefined && !usableProbe(probe, current)) {
          if (probe === undefined && live !== null) await detach(live, answer.sessionId);
          return;
        }
        // Ownership transfers from the probe to the viewing session exactly once.
        if (probe !== undefined) probes.delete(probe);
        attachedTarget = targetId;
        attachedSession = answer.sessionId;
        receivedFrame = false;
        attachedVisible = true;
        markStartup("attachedMs");
        await Promise.all([
          call("Page.enable", {}, answer.sessionId),
          call("Page.startScreencast", screencastParams(), answer.sessionId)
        ]);
        if (socket === live && !current() && attachedSession === answer.sessionId) await release();
      })()
    ]);
    if (current()) armStall();
  };

  /** `skip` is a page that does not answer, which cannot be asked whether it is visible. */
  const pick = async (current: () => boolean, preferredTarget?: string, skip: string | null = null): Promise<{ target: string | null; hidden: boolean; probe?: Probe }> => {
    const live = socket;
    const candidates = (preferredTarget === undefined ? pages : [preferredTarget]).filter((id) => id !== skip);
    if (controlRequested && candidates.length > 0) return {
      target: preferredTarget ?? (skip === null && attachedTarget !== null && pages.includes(attachedTarget) ? attachedTarget
        : lastTarget !== undefined && candidates.includes(lastTarget) ? lastTarget : candidates[0]!), hidden: false
    };
    if (scope === undefined && candidates.length === 1 && attachedVisible) return { target: candidates[0]!, hidden: false };
    let hidden = 0;
    for (const targetId of candidates) {
      if (!current()) return { target: null, hidden: false };
      if (destroyedTargets.has(targetId)) continue;
      let session = targetId === attachedTarget ? attachedSession : null;
      const probe: Probe | undefined = session === null && live !== null
        ? { targetId, sessionId: null, socket: live, version: targetVersion, valid: true } : undefined;
      if (probe !== undefined) probes.add(probe);
      let retained = false;
      try {
        if (session === null) {
          const answer = await call("Target.attachToTarget", { targetId, flatten: true });
          if (typeof answer.sessionId !== "string") throw new Error("browser refused the attach");
          session = answer.sessionId;
          if (probe !== undefined) probe.sessionId = session;
          if (!current() || probe !== undefined && !usableProbe(probe, current)) return { target: null, hidden: false };
        }
        const answer = await call("Runtime.evaluate", {
          expression: "document.visibilityState === 'visible'",
          returnByValue: true
        }, session);
        if (!current() || probe !== undefined && !usableProbe(probe, current)) return { target: null, hidden: false };
        const visible = (answer.result as { value?: unknown } | undefined)?.value;
        if (visible === true) {
          retained = true;
          return { target: targetId, hidden: false, ...(probe === undefined ? {} : { probe }) };
        }
        if (visible === false) hidden += 1;
      } catch {
        if (socket !== live) return { target: null, hidden: false };
      } finally {
        if (probe !== undefined && !retained) await discardProbe(probe);
      }
    }
    return { target: null, hidden: candidates.length > 0 && hidden === candidates.length };
  };

  /** Re-reads the browser's tabs and attaches to the one to show. */
  const show = (requestedTarget?: string) => {
    const live = socket;
    const signal = scopeAbort.signal;
    const version = targetVersion;
    const current = () => !closed && socket === live && version === targetVersion;
    let probe: Probe | undefined;
    if (requestedTarget !== undefined && requestedTarget !== attachedTarget) {
      attachedVisible = false;
      shownSession = null;
    }
    showing = showing.catch(() => undefined).then(async () => {
      if (!current()) return;
      clearTabRetry();
      let target = requestedTarget;
      if (target === undefined) {
        const answer = await call("Target.getTargets");
        if (!current()) return;
        markStartup("targetsFoundMs");
        const infos = (Array.isArray(answer.targetInfos) ? answer.targetInfos as TargetInfo[] : []).filter((info) => info.type === "page");
        for (const info of infos) if (typeof info.openerId === "string") popupCandidates.add(info.targetId);
        let ids = infos.map((info) => info.targetId);
        let preferredTarget: string | undefined;
        if (scope !== undefined) {
          /* Fail closed: a scope check that cannot answer shows no page. */
          ownershipUnverified = true;
          const owned = await checkScope(ids, signal, ids.filter(id => popupCandidates.has(id))).catch(() => null);
          if (!current()) return;
          ownershipUnverified = owned === null;
          scopeFailures = ownershipUnverified ? scopeFailures + 1 : 0;
          if (ownershipUnverified) report("ownership_unverified");
          ids = owned === null ? [] : owned.scoped ? ids.filter((id) => owned.owned.includes(id)) : ids;
          if (owned?.preferredTarget !== undefined && ids.includes(owned.preferredTarget)) preferredTarget = owned.preferredTarget;
        }
        pages = [...pages.filter((id) => ids.includes(id)), ...ids.filter((id) => !pages.includes(id))];
        if (attachedTarget !== null && !pages.includes(attachedTarget)) {
          await release();
          if (!current()) return;
          attachedTarget = null;
        }
        /* A page that does not answer cannot be asked anything. While it is still the only page
           this chat owns there is nothing to switch to, and the pane stays as it is. */
        const frozen = status === "unresponsive" ? attachedTarget : null;
        if (frozen !== null && (preferredTarget === frozen || !pages.some((id) => id !== frozen))) return;
        const picked = await pick(current, preferredTarget, frozen);
        probe = picked.probe;
        if (!current()) return;
        if (picked.target === null) {
          shownSession = null;
          const frozenStill = status === "unresponsive" && (attachedSession !== null || pages.length > 0);
          if (!frozenStill) attachedVisible = false;
          // Hidden alternatives do not prove the frozen page recovered or
          // moved away. Keep its verdict so automatic recovery is not cancelled.
          if (picked.hidden && !frozenStill) {
            clearStall();
            report("background");
          } else if (status !== "connecting" && !frozenStill && !ownershipUnverified) {
            // Unknown visibility must still fail closed and time out. Unknown ownership waits for its answer instead.
            receivedFrame = false;
            report("connecting");
            if (ownershipUnverified) clearStall(); else armStall();
          }
          tabRetryTimer = setTimeout(() => {
            tabRetryTimer = null;
            if (closed || socket !== live) return;
            void show().catch((cause: unknown) => settle(live, cause));
          }, scope === undefined ? 100 : Math.min(SCOPE_RETRY_MAX_MS, 500 * 2 ** Math.max(0, scopeFailures - 1)));
          return;
        }
        target = picked.target;
      }
      if (target === attachedTarget && attachedSession !== null) {
        const wasBackground = status === "background";
        if (controlRequested) await call("Target.activateTarget", { targetId: target });
        if (!current()) return;
        attachedVisible = true;
        if (wasBackground) {
          receivedFrame = false;
          await call("Page.stopScreencast", {}, attachedSession);
          if (!current()) return;
          await call("Page.startScreencast", screencastParams(), attachedSession);
          if (!current()) return;
        }
        // The page that does not answer is still the one on display.
        if (status !== "unresponsive") report("live");
        if (wasBackground) armStall();
        return;
      }
      await release();
      // Following a provider event observes its choice; reactivation would create a competing choice.
      // Shared scoped viewers only change foreground focus on an explicit owner request.
      if (current()) {
        if (probe !== undefined && !usableProbe(probe, current)) return;
        await attach(target, controlRequested || scope === undefined && requestedTarget === undefined && pages.length === 1 && announcedTarget === null, current, probe);
        if (current()) { report("live"); armStall(); }
      }
    }).finally(async () => {
      if (probe !== undefined) await discardProbe(probe);
    }).catch(cause => {
      if (current()) throw cause;
    });
    return showing;
  };

  /** A page appeared. It joins the pane only when the server says it is this chat's. */
  const adopt = async (targetId: string, failed: (cause: unknown) => void) => {
    if (scope === undefined || judging.has(targetId)) return;
    judging.add(targetId);
    const live = socket;
    const signal = scopeAbort.signal;
    const startedWithPopupMetadata = popupCandidates.has(targetId);
    try {
      for (let attempt = 0; attempt < SCOPE_ATTEMPTS; attempt += 1) {
        const answer = await checkScope([targetId], signal, popupCandidates.has(targetId) ? [targetId] : []).catch(() => null);
        if (closed || socket !== live) return;
        if (answer !== null && (!answer.scoped || answer.owned.includes(targetId))) {
          if (!pages.includes(targetId)) pages = [...pages, targetId];
          if (announcedTarget === targetId) {
            targetVersion += 1;
            void show(targetId).catch(failed);
          } else if (!attachedVisible || status === "unresponsive") void show().catch(failed);
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, scopeRetryMs));
      }
    } finally {
      judging.delete(targetId);
      // Metadata can arrive while the final check still owns this target.
      // Its hint needs a server check even when that earlier check denied it.
      if (!startedWithPopupMetadata && popupCandidates.has(targetId)
        && !closed && socket === live && !pages.includes(targetId)) {
        void adopt(targetId, failed);
      }
    }
  };

  const onEvent = (method: string, params: Record<string, unknown>, eventSession?: string) => {
    const live = socket;
    const failed = (cause: unknown) => settle(live, cause);
    if (method === "Page.screencastFrame") {
      if (eventSession !== attachedSession || !attachedVisible) return;
      const metadata = params.metadata as FrameMetadata | undefined;
      if (typeof params.data !== "string" || metadata === undefined) return;
      markStartup("firstFrameMs");
      shownSession = pageUnresponsive ? null : attachedSession;
      frameSequence += 1;
      receivedFrame = true;
      controlRequested = false;
      // The page drew again by itself, so it is no longer unresponsive.
      if (status === "unresponsive" && !pageUnresponsive) report("live");
      if (attachedTarget !== null && attachedTarget !== lastTarget) {
        lastTarget = attachedTarget;
        handlers.onTarget?.(attachedTarget);
      }
      /* Frames flowing are the proof the whole line works, so this is where
         the reconnect budget refills: a socket that only ever opens still
         counts down, and one that draws again earns a full one. */
      attempts = 0;
      ownershipUnverified = false;
      handlers.onFrame({ data: params.data, metadata });
      armStall();
      armPageCheck();
      /* The screencast stalls until each frame is acknowledged. */
      send("Page.screencastFrameAck", { sessionId: params.sessionId }, attachedSession ?? undefined);
    } else if (method === "Page.screencastVisibilityChanged") {
      if (eventSession !== attachedSession || typeof params.visible !== "boolean") return;
      attachedVisible = params.visible;
      if (!attachedVisible) {
        shownSession = null;
        void show().catch(failed);
      }
    } else if (method === "Target.targetCreated" || method === "Target.targetInfoChanged") {
      const info = params.targetInfo as TargetInfo | undefined;
      if (info?.type === "page" && typeof info.openerId === "string") popupCandidates.add(info.targetId);
      if (info?.type === "page" && !pages.includes(info.targetId)) {
        if (scope === undefined) {
          pages = [...pages, info.targetId];
          if (!attachedVisible || status === "unresponsive") void show().catch(failed);
        } else {
          void adopt(info.targetId, failed);
        }
      }
    } else if (method === "Target.targetDestroyed") {
      const targetId = params.targetId;
      if (typeof targetId !== "string") return;
      destroyedTargets.add(targetId);
      let probing = false;
      for (const probe of probes) {
        if (probe.targetId === targetId) { probe.valid = false; probing = true; }
      }
      popupCandidates.delete(targetId);
      pages = pages.filter((id) => id !== targetId);
      if (attachedTarget === targetId || probing) {
        if (attachedTarget === targetId) {
          shownSession = null;
          attachedTarget = null;
          attachedSession = null;
          targetVersion += 1;
          if (status === "unresponsive") {
            receivedFrame = false;
            report("connecting");
          }
        }
        void show().catch(failed);
      }
    } else if (method === "Target.detachedFromTarget") {
      const sessionId = params.sessionId;
      if (typeof sessionId !== "string") return;
      detachedSessions.add(sessionId);
      let probing = false;
      for (const probe of probes) {
        if (probe.sessionId === sessionId) { probe.valid = false; probing = true; }
      }
      if (attachedSession === sessionId || probing) {
        if (attachedSession === sessionId) {
          shownSession = null;
          attachedTarget = null;
          attachedSession = null;
          targetVersion += 1;
          if (status === "unresponsive") {
            receivedFrame = false;
            report("connecting");
          }
        }
        void show().catch(failed);
      }
    } else if (method === "BrowserUse.activeTargetChanged" || method === "BrowserUse.onactiveTargetChanged") {
      /* The provider's signal that the agent switched tabs; the pane follows
         it so what is drawn and typed into is the tab the agent is on. */
      const targetId = params.targetId;
      if (typeof targetId !== "string") return;
      const changed = targetId !== announcedTarget;
      announcedTarget = targetId;
      /* Another chat's tab is never followed, even when the provider says the agent is on it. */
      if (scope !== undefined && !pages.includes(targetId)) {
        void adopt(targetId, failed);
        return;
      }
      if (changed) targetVersion += 1;
      if (!pages.includes(targetId)) pages = [...pages, targetId];
      void show(targetId).catch(failed);
    }
  };

  const open = () => {
    if (closed) return;
    let live: WebSocket;
    try {
      live = connect(controlUrl);
    } catch {
      retry();
      return;
    }
    socket = live;
    destroyedTargets.clear();
    detachedSessions.clear();
    scopeAbort = new AbortController();
    scopeChecks = new Map();
    receivedFrame = false;
    live.addEventListener("open", () => {
      if (socket !== live) return;
      armStall();
      markStartup("socketOpenMs");
      diagnose({ kind: "socket_open", attempt: attempts });
      // Watching future targets does not need to delay discovering and
      // attaching to the page that is already there.
      void Promise.all([call("Target.setDiscoverTargets", { discover: true }), show()])
        .catch((cause: unknown) => {
          if (socket !== live) return;
          diagnose({ kind: "setup_failed", attempt: attempts, error: cause instanceof Error ? cause.message : "setup failed" });
          settle(live, cause);
        });
    });
    live.addEventListener("message", (event) => {
      if (socket !== live) return;
      try {
        const message = JSON.parse(String((event as MessageEvent).data)) as { id?: unknown; result?: unknown; error?: unknown; method?: unknown; params?: unknown; sessionId?: unknown };
        if (typeof message.id === "number") {
          const waiter = pending.get(message.id);
          if (waiter === undefined) return;
          pending.delete(message.id);
          if (message.error !== undefined) waiter.reject(new Error("browser refused the request"));
          else waiter.resolve(typeof message.result === "object" && message.result !== null ? message.result as Answer : {});
        } else if (typeof message.method === "string") {
          onEvent(message.method, typeof message.params === "object" && message.params !== null ? message.params as Record<string, unknown> : {}, typeof message.sessionId === "string" ? message.sessionId : undefined);
        }
      } catch {}
    });
    live.addEventListener("close", (event) => {
      if (socket !== live) return;
      const closing = event as CloseEvent;
      diagnose({ kind: "socket_closed", attempt: attempts, code: typeof closing.code === "number" ? closing.code : 0, clean: closing.wasClean === true });
      socket = null;
      scopeAbort.abort();
      clearStall();
      clearPageCheck();
      clearTabRetry();
      failAll(new Error("browser line closed"));
      retry();
    });
    live.addEventListener("error", () => {
      /* The close that follows does the work. */
    });
  };

  /* A line that drops is retried with a backoff, since the browser is usually
     still there; one that stays down means the browser is gone, and the pane
     is told so it can re-read the chat's computer into its ended states. */
  const retry = () => {
    if (closed) return;
    shownSession = null;
    announcedTarget = null;
    attachedVisible = true;
    clearTabRetry();
    const delay = retryDelays[attempts];
    if (delay === undefined) {
      diagnose({ kind: "lost", attempt: attempts });
      report("lost");
      return;
    }
    diagnose({ kind: "reconnecting", attempt: attempts + 1 });
    report("reconnecting");
    attempts += 1;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      attachedSession = null;
      open();
    }, delay);
  };

  /* Dispatches one input event on the attached page's session, in call order,
     and only once that page's own frames are what the person is looking at. */
  const dispatch = (method: string, params: Record<string, unknown>) => {
    if (status !== "live" || attachedSession === null || attachedSession !== shownSession) return;
    send(method, params, attachedSession);
  };

  const session: BrowserScreenSession = {
    takeControl() {
      if (closed) return;
      controlRequested = true;
      shownSession = null;
      const live = socket;
      const previous = attachedSession;
      void show().then(async () => {
        if (socket !== live || attachedSession === null || attachedSession !== previous || status === "unresponsive") return;
        const sessionId = attachedSession;
        const version = targetVersion;
        await call("Page.stopScreencast", {}, sessionId);
        if (socket !== live || attachedSession !== sessionId || targetVersion !== version) return;
        await call("Page.startScreencast", screencastParams(), sessionId);
        armStall();
      }).catch((cause: unknown) => settle(live, cause));
    },
    keyDown(input) {
      dispatch("Input.dispatchKeyEvent", {
        type: "keyDown",
        key: input.key,
        code: input.code,
        windowsVirtualKeyCode: input.windowsVirtualKeyCode,
        nativeVirtualKeyCode: input.windowsVirtualKeyCode,
        modifiers: input.modifiers,
        autoRepeat: input.autoRepeat,
        ...(input.text === undefined ? {} : { text: input.text }),
        ...(input.unmodifiedText === undefined ? {} : { unmodifiedText: input.unmodifiedText })
      });
    },
    keyUp(input) {
      dispatch("Input.dispatchKeyEvent", {
        type: "keyUp",
        key: input.key,
        code: input.code,
        windowsVirtualKeyCode: input.windowsVirtualKeyCode,
        nativeVirtualKeyCode: input.windowsVirtualKeyCode,
        modifiers: input.modifiers
      });
    },
    insertText(text) {
      if (text === "") return;
      dispatch("Input.insertText", { text });
    },
    mouse(input) {
      dispatch("Input.dispatchMouseEvent", {
        type: input.type,
        x: input.x,
        y: input.y,
        button: input.button,
        buttons: input.buttons,
        clickCount: input.clickCount,
        deltaX: input.deltaX,
        deltaY: input.deltaY,
        modifiers: input.modifiers
      });
    },
    resize(width, height, dpr) {
      if (!(width > 0) || !(height > 0)) return;
      box = { width, height, dpr: dpr > 0 ? dpr : 1 };
      if (status !== "live" || attachedSession === null) return;
      void call("Page.stopScreencast", {}, attachedSession)
        .then(() => attachedSession === null ? undefined : call("Page.startScreencast", screencastParams(), attachedSession))
        .catch(() => undefined);
    },
    disconnect() {
      closed = true;
      scopeAbort.abort();
      clearStall();
      clearPageCheck();
      clearTabRetry();
      if (retryTimer !== null) clearTimeout(retryTimer);
      retryTimer = null;
      const live = socket;
      socket = null;
      attachedSession = null;
      failAll(new Error("browser line closed"));
      try { live?.close(); } catch {}
    }
  };

  open();
  return session;
}
