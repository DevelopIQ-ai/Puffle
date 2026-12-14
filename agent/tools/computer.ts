import { connectionTurnIntent } from "../lib/connection-turn-intent.ts";
import { connectionBrowserGate, connectionBrowserRouteGate } from "../lib/connection-recovery-store.ts";
import { memberId, withOrgScope } from "../lib/org.ts";
import { defineTool, toolOutput, toolOutputPart, type ToolContext } from "eve/tools";
import { z } from "zod";
import { claimBrowserOperation, recordSessionOwner, sessionComputerOwner, type BrowserLoginPhase } from "@puffle/memory";
import { cloudBrowserEnabled } from "../lib/browser-cloud.ts";
import { browserLoginOwnerMatches } from "../lib/browser-login-owner.ts";
import { inCallOrder } from "../lib/call-order.ts";
import { assertSavedBrowserLease, BrowserGenerationFenced, BrowserOperationUnavailable, withSavedBrowserLease, type SavedBrowserScope } from "../lib/browser-saved-logins.ts";
import { browserOutputRedactor, redactBrowserResult } from "../lib/browser-secrets.ts";
import {
  computerConfigured,
  computerEnabled,
  recordSessionComputerEvent,
  sessionComputerAdmissionEnabled
} from "../lib/computer";
import {
  MAX_RECORDING_SECONDS,
  MIN_RECORDING_SECONDS,
  finishCapture,
  markCapture,
  recordDesktop,
  startCapture,
  type RecordableComputer
} from "../lib/computer-recording";
import { requireOrgCaller } from "../lib/org";
import { authorizeAutomationBrowser, isAutomationPrincipal } from "../lib/automation-run-auth";
import {
  automationComputerSessionId,
  directAutomationComputerSessionId,
  sessionComputerIdentity
} from "../lib/sandbox-scope";
import { COMPUTER_ACTIONS } from "../lib/system-catalog";
import { withBilledComputer } from "../lib/direct-computer-billing";
import { withTenantBillingScope } from "../lib/tenant-billing";

/** JPEG quality for screenshots sent to the model. Lower means smaller payloads. */
const SCREENSHOT_JPEG_QUALITY = 85;

/**
 * The desktop of the current session's computer, driven the way a person would.
 *
 * This is the same machine the shell runs on and the same one the console shows
 * in its computer pane, so what this tool clicks is what the user watches. The
 * screen only exists while the computer is awake; asking for it wakes it, which
 * is the point of a turn that needs the desktop.
 *
 * A screenshot and a recording are both put in front of the user in the chat, so
 * they are the evidence of desktop work rather than a private look at it.
 */
/** Long enough to show motion, short enough that the chat can carry the video. */
const DEFAULT_RECORDING_SECONDS = 6;
/** Several computer actions sent together run one after another, not as "busy". */
const COMPUTER_LEASE_WAIT_MS = 45_000;

const inputSchema = z.object({
  action: z.enum(COMPUTER_ACTIONS),
  x: z.number().int().optional().describe("Target x, for pointer actions."),
  y: z.number().int().optional().describe("Target y, for pointer actions."),
  toX: z.number().int().optional().describe("Drag destination x."),
  toY: z.number().int().optional().describe("Drag destination y."),
  text: z.string().max(4000).optional().describe("Text to type, required for `type`."),
  key: z
    .string()
    .max(64)
    .optional()
    .describe("Key for `key`, e.g. Return, Escape, Tab, or a chord like ctrl+l."),
  direction: z.enum(["up", "down"]).optional().describe("Scroll direction."),
  amount: z.number().int().min(1).max(20).optional().describe("Scroll clicks, default 3."),
  seconds: z
    .number()
    .int()
    .min(MIN_RECORDING_SECONDS)
    .max(MAX_RECORDING_SECONDS)
    .optional()
    .describe(`Seconds to record, for \`record\` mode clip (the default), default ${DEFAULT_RECORDING_SECONDS}.`),
  mode: z
    .enum(["clip", "start", "mark", "stop"])
    .optional()
    .describe(
      "For `record`: clip records a fixed few seconds now (the default). " +
        "start begins a continuous capture that runs until stop. mark timestamps a moment of a running " +
        "capture with `label`. stop ends the capture and returns an edited video that plays each marked " +
        "moment at full speed and fast-forwards the rest."
    ),
  label: z
    .string()
    .max(120)
    .optional()
    .describe("Short caption naming a marked moment, for `record` mode mark.")
});

/**
 * What this action did, for the computer's changelog: the action and where it
 * landed, never what was typed. The text of a `type` is the one field that can
 * hold a password, so it is summarised by length alone.
 */
function describeAction(input: z.infer<typeof inputSchema>): string {
  const at = input.x !== undefined && input.y !== undefined ? ` ${input.x},${input.y}` : "";
  switch (input.action) {
    case "record": {
      const mode = input.mode ?? "clip";
      if (mode === "mark") return `record mark ${(input.label ?? "").slice(0, 40)}`;
      if (mode === "clip") return `record ${String(input.seconds ?? DEFAULT_RECORDING_SECONDS)}s`;
      return `record ${mode}`;
    }
    case "drag":
      return `drag${at} to ${String(input.toX)},${String(input.toY)}`;
    case "scroll":
      return `scroll ${input.direction ?? "down"}${at}`;
    case "type":
      return `type ${String(input.text?.length ?? 0)} characters`;
    case "key":
      return `key ${input.key ?? ""}`;
    default:
      return `${input.action}${at}`;
  }
}

function requireCoordinates(x: number | undefined, y: number | undefined): { x: number; y: number } {
  if (x === undefined || y === undefined) throw new Error("this action needs x and y");
  return { x, y };
}

function inputError(input: z.infer<typeof inputSchema>): string | undefined {
  if (input.action === "type" && input.text === undefined) return "`type` needs text";
  if (input.action === "key" && !input.key) return "`key` needs a key";
  if (["click", "double_click", "right_click", "move", "drag", "scroll"].includes(input.action)
      && (input.x === undefined || input.y === undefined)) return "this action needs x and y";
  if (input.action === "drag" && (input.toX === undefined || input.toY === undefined)) return "`drag` needs toX and toY";
  if (input.action === "record" && input.mode === "mark" && !input.label?.trim()) return "`record` mode mark needs a label naming the moment";
  return undefined;
}

function signInBlock(action: Action, phase?: BrowserLoginPhase) {
  if (!phase || ["available", "ready", "not_saved"].includes(phase)) return null;
  return {
    action, ok: false as const, code: phase === "cancelled" ? "sign_in_cancelled" : "waiting_for_sign_in",
    message: "Computer interaction is blocked until private sign-in finishes through the owner controls."
  };
}

type Desktop = NonNullable<Awaited<ReturnType<typeof import("../lib/computer").attachSessionComputer>>["desktop"]>;

type Action = (typeof COMPUTER_ACTIONS)[number];

type ActionResult =
  | { action: Action; screenshotBase64: string; mediaType: string }
  | { action: Action; videoBase64: string; mediaType: string; seconds: number; marks?: number }
  | { action: Action; windows: (string | undefined)[] }
  | { action: Action; ok: false; reason: string }
  | { action: Action; ok: true; atSeconds?: number };

/** Saves the screenshot under its chat call so the transcript can still draw it after a reload. */
async function persistComputerScreenshot(ctx: ToolContext, orgId: string, screenshot: { screenshotBase64: string; mediaType: string }): Promise<void> {
  const turnId = ctx.session.turn?.id;
  let failure: (cause: unknown) => { code: string; status?: number } = () => ({ code: "storage_unavailable" });
  try {
    const { chatImageFailure, chatImageStorageConfigured, saveChatImage } = await import("../lib/chat-images");
    failure = chatImageFailure;
    if (!chatImageStorageConfigured()) return;
    const { consoleEnvironment } = await import("../lib/console-store");
    if (!turnId || !ctx.callId) throw new Error("computer screenshot call identity is missing");
    await withOrgScope(ctx, async caller => {
      if (caller.orgId !== orgId) throw new Error("computer screenshot organization changed");
      await saveChatImage({
        orgId: caller.orgId,
        environment: consoleEnvironment(),
        sourceSessionId: ctx.session.id,
        turnId,
        callId: ctx.callId!
      }, { bytes: Buffer.from(screenshot.screenshotBase64, "base64"), mediaType: screenshot.mediaType });
    });
  } catch (cause) {
    // The bytes are still in the durable stream, so the media route can recover them.
    console.warn("computer screenshot persistence deferred", { sessionId: ctx.session.id, turnId, callId: ctx.callId, ...failure(cause) });
  }
}

async function perform(
  input: z.infer<typeof inputSchema>,
  desktop: Desktop,
  machine: RecordableComputer
): Promise<ActionResult> {
  if (["click", "double_click", "right_click", "move", "drag", "scroll"].includes(input.action)) {
    const points = [requireCoordinates(input.x, input.y)];
    if (input.action === "drag") points.push(requireCoordinates(input.toX, input.toY));
    let bounds: Awaited<ReturnType<Desktop["displayBounds"]>>;
    try {
      bounds = await desktop.displayBounds();
    } catch {
      return { action: input.action, ok: false, reason: "Could not read the current display bounds. No pointer input was sent. Take a new screenshot before trying again." };
    }
    if (bounds.length === 0) return {
      action: input.action, ok: false,
      reason: "No active display bounds are available. No pointer input was sent. Take a new screenshot before trying again."
    };
    const outside = points.find(({ x, y }) => !Number.isSafeInteger(x) || !Number.isSafeInteger(y)
      || !bounds.some(display => x >= display.x && y >= display.y
        && x - display.x < display.width && y - display.y < display.height));
    if (outside) return {
      action: input.action, ok: false,
      reason: `Coordinates (${outside.x}, ${outside.y}) are outside the active displays: ${JSON.stringify(bounds)}. No pointer input was sent. Take a new screenshot and use coordinates from it.`
    };
  }
  switch (input.action) {
    case "record": {
      const mode = input.mode ?? "clip";
      // machine failures are the outside world: a failed result the model can
      // read, not an exception that costs the turn
      if (mode === "start") {
        try {
          await startCapture(machine);
        } catch (error) {
          return { action: input.action, ok: false, reason: String(error instanceof Error ? error.message : error) };
        }
        return { action: input.action, ok: true };
      }
      if (mode === "mark") {
        if (input.label === undefined || input.label.trim() === "") {
          return { action: input.action, ok: false, reason: "`record` mode mark needs a label naming the moment" };
        }
        try {
          const atSeconds = await markCapture(machine, input.label);
          return { action: input.action, ok: true, atSeconds };
        } catch (error) {
          return { action: input.action, ok: false, reason: String(error instanceof Error ? error.message : error) };
        }
      }
      if (mode === "stop") {
        try {
          const edited = await finishCapture(machine);
          return { action: input.action, ...edited };
        } catch (error) {
          return { action: input.action, ok: false, reason: String(error instanceof Error ? error.message : error) };
        }
      }
      const recording = await recordDesktop(machine, input.seconds ?? DEFAULT_RECORDING_SECONDS);
      return { action: input.action, ...recording };
    }
    case "screenshot": {
      const screenshotBase64 = await desktop.screenshotJpeg(SCREENSHOT_JPEG_QUALITY);
      return { action: input.action, screenshotBase64, mediaType: "image/jpeg" };
    }
    case "click":
    case "double_click":
    case "right_click": {
      const { x, y } = requireCoordinates(input.x, input.y);
      const button = input.action === "right_click" ? "right" : "left";
      await desktop.click(x, y, button, input.action === "double_click");
      break;
    }
    case "move": {
      const { x, y } = requireCoordinates(input.x, input.y);
      await desktop.move(x, y);
      break;
    }
    case "drag": {
      const from = requireCoordinates(input.x, input.y);
      const to = requireCoordinates(input.toX, input.toY);
      await desktop.drag(from.x, from.y, to.x, to.y);
      break;
    }
    case "scroll": {
      const { x, y } = requireCoordinates(input.x, input.y);
      await desktop.scroll(x, y, input.direction ?? "down", input.amount ?? 3);
      break;
    }
    case "type": {
      if (input.text === undefined) throw new Error("`type` needs text");
      await desktop.typeText(input.text);
      break;
    }
    case "key": {
      if (input.key === undefined) throw new Error("`key` needs a key");
      if (input.key.includes("+")) await desktop.pressHotkey(input.key);
      else await desktop.pressKey(input.key);
      break;
    }
    case "windows": {
      return { action: input.action, windows: [...(await desktop.windowTitles())] };
    }
  }
  return { action: input.action, ok: true };
}

export const computerTool = defineTool({
  description:
    "See and control the desktop for this chat session or authorized agent: screenshot it, record it, move and click the mouse, drag, scroll, type text, or press a key. WHEN TO USE THIS TOOL: for the desktop itself - recording or screenshotting the screen, running or operating an installed desktop application, work on a local file, or opening and testing an app or dev server running on this session's computer. For local apps (localhost, 127.0.0.1, [::1], or an app you just started with bash), use the browser on this VM through computer first, even without an explicit VM request. Do not publish, tunnel, or expose local ports to reach them from the cloud browser, and start them on 127.0.0.1 rather than 0.0.0.0 unless the person asks for them to be reachable from elsewhere. WHEN NOT TO USE IT: external websites belong to the Browser tool, unless the person explicitly asks for the work to happen on the Virtual computer, desktop, or VM; Computer is never the fallback when an external website's Browser call fails, report the failure instead of driving the page through clicks. Direct agent runs use a retained computer for that one run and never inherit an interactive chat's machine. Coordinates are screen pixels from the top left, as shown in the screenshot. Take a screenshot before acting and after anything that should have changed the screen. When asked about the current page, visible text, or whether a site is signed in, take a new screenshot in this turn and do not infer the answer from an earlier screenshot or conversation. Every screenshot and recording is shown to the user in the chat, so `record` is how anything that moves, an animation, a page loading, a simulation running, is actually shown rather than described. `record` mode clip (the default) captures a fixed few seconds. For a stretch of work whose interesting moments are not known in advance, mode start captures continuously, mode mark flags each moment that matters with a label, and mode stop returns one edited video that plays every marked moment at full speed and fast-forwards the rest.",
  inputSchema,
  execute(input, ctx) {
    return inCallOrder(ctx.session.id, async () => {
      if (!computerConfigured()) throw new Error("this deployment has no computer: set DAYTONA_API_KEY and PUFFLE_SANDBOX_BACKEND=daytona");
      const caller = requireOrgCaller(ctx);
      const invalid = inputError(input);
      if (invalid) return { action: input.action, ok: false, code: "invalid_input", message: invalid };
      const { orgId } = caller;
      const principal = ctx.session.auth.current;
      if (principal?.principalType === "user") {
        ctx.abortSignal.throwIfAborted();
        const turn = await connectionTurnIntent(ctx.messages, ctx.abortSignal);
        ctx.abortSignal.throwIfAborted();
        const gate = await withOrgScope(ctx, caller => connectionBrowserRouteGate({
          orgId: caller.orgId, memberId: memberId(caller), sessionId: ctx.session.id
        }, { connectionRequested: turn.setup, websiteRequested: turn.website }));
        if (!gate.allowed) return { action: input.action, ok: false, code: "connection_discovery_required", message: gate.reason };
        const allowed = await withOrgScope(ctx, caller => connectionBrowserGate({
          orgId: caller.orgId, memberId: memberId(caller), sessionId: ctx.session.id
        }, ctx.session.turn?.id ?? "", false));
        if (!allowed) return { action: input.action, ok: false, code: "waiting_for_sign_in",
          message: "Computer interaction is paused while the person signs in. Wait for their confirmation in chat." };
      }
      const automationId = principal?.attributes?.automationId;
      const automation = isAutomationPrincipal(principal) && typeof automationId === "string";
      let automationAuthorization;
      if (automation) {
        try {
          automationAuthorization = await authorizeAutomationBrowser(orgId, principal);
        } catch (error) {
          return { action: input.action, ok: false, code: "authorization_unavailable", message: error instanceof Error ? error.message : "Computer authorization is unavailable." };
        }
      }
      let sessionId = automation
        ? principal!.attributes?.automationRevisionId === "direct"
          ? directAutomationComputerSessionId(orgId, principal!.attributes.runId as string)
          : automationComputerSessionId(orgId, automationId, automationAuthorization!.clerkUserId)
        : ctx.session.id;
      if (automation) await recordSessionOwner(sessionId, orgId, principal!.principalId);
      let privateScope: SavedBrowserScope | null = null;
      if (cloudBrowserEnabled()) {
        const { sessionOwnerIdentity, browserLoginSession } = await import("@puffle/memory");
        const loginSessionId = automation ? sessionId : ctx.session.parent?.rootSessionId ?? sessionId;
        const loginOwner = await sessionOwnerIdentity(loginSessionId);
        if (automation) {
          // The verified automation owner supplies the saved login identity.
          // The automation keeps its own computer session and service caller.
          if (loginOwner?.tenantId !== orgId || loginOwner.principalId !== principal!.principalId) return {
            action: input.action, ok: false, code: "authorization_unavailable", message: "Private browser ownership could not be verified."
          };
          privateScope = { orgId, sessionId, principalId: `clerk:${automationAuthorization!.clerkUserId}`, automationPrincipal: principal };
        } else {
          if (caller.principalType !== "user" || !browserLoginOwnerMatches(loginOwner, caller)) return {
            action: input.action, ok: false, code: "authorization_unavailable", message: "Private browser ownership could not be verified."
          };
          sessionId = loginSessionId;
          privateScope = { orgId, sessionId, principalId: caller.principalId };
        }
        const state = await browserLoginSession(orgId, sessionId, privateScope.principalId);
        const blocked = signInBlock(input.action, state?.phase);
        if (blocked) return blocked;
      }
      if (automation) {
        if (!ctx.callId) {
          return { action: input.action, ok: false, code: "unavailable", message: "Computer call identity is missing." };
        }
        const receipt = await claimBrowserOperation(orgId, sessionId, ctx.callId);
        if (!receipt.claimed) {
          return {
            action: input.action,
            ok: false,
            code: "outcome_unknown",
            message: "This computer call was already claimed and was not run again. Use a new screenshot or observation call."
          };
        }
      }
      const owner = await sessionComputerOwner(sessionId);
      if (owner === null || owner.tenantId !== orgId) {
        throw new Error("this computer action has no verified owner for the current session");
      }
      if (!sessionComputerAdmissionEnabled()) {
        throw new Error("session computers are not activated until keyed billing is migrated");
      }
      if (!computerEnabled(orgId)) throw new Error("this org has no computer, so use the sandbox shell instead");
      const identity = sessionComputerIdentity(orgId, sessionId, owner.generation);
      const billed = (token?: string) => withBilledComputer(identity, async (sandbox) => {
        if (privateScope && token) await assertSavedBrowserLease(privateScope, token);
        // a provider with no managed desktop has no screen for this tool to touch,
        // and the browser tool is the way to drive that machine instead
        if (sandbox.desktop === null) throw new Error("this computer has no desktop, so use Browser instead");
        if (!privateScope || !token) return perform(input, sandbox.desktop, sandbox);
        const scope = privateScope;
        const fenced = <T extends object>(service: T): T => new Proxy(service, {
          get(target, property) {
            const value = Reflect.get(target, property);
            if (typeof value !== "function") return value;
            return async (...args: unknown[]) => {
              await assertSavedBrowserLease(scope, token);
              return Reflect.apply(value, target, args);
            };
          }
        });
        return perform(input, fenced(sandbox.desktop), { shell: fenced(sandbox.shell), files: fenced(sandbox.files) });
      });
      let result;
      try {
        result = privateScope ? await withSavedBrowserLease(privateScope, billed, false, undefined, { ms: COMPUTER_LEASE_WAIT_MS, signal: ctx.abortSignal }) : await billed();
      } catch (error) {
        if (privateScope && error instanceof BrowserOperationUnavailable) {
          const { browserLoginSession } = await import("@puffle/memory");
          const state = await browserLoginSession(orgId, sessionId, privateScope.principalId).catch(() => null);
          const blocked = signInBlock(input.action, state?.phase);
          if (blocked) return blocked;
          return {
            action: input.action, ok: false, code: "computer_busy",
            message: "The browser is busy with another operation or is changing. Wait for it to finish before taking another action."
          };
        }
        if (error instanceof BrowserGenerationFenced) return {
          action: input.action, ok: false, code: "computer_fenced",
          message: "The browser changed during the computer action. Its outcome may be unknown. Inspect the current screen before taking another action."
        };
        return {
          action: input.action, ok: false, code: "computer_unavailable",
          message: "The computer action failed or its backend is unavailable. Its outcome may be unknown. Inspect the current screen before taking another action."
        };
      }
      /* A script on the browser VM can leave a value it read in a file or a window
         title. What the model reads back from the desktop is scrubbed of the
         values the runtime holds for this chat. */
      if (privateScope) {
        const redactor = await withTenantBillingScope(orgId, () => browserOutputRedactor({ orgId, sessionId, principalId: privateScope.principalId,
          memberId: automation ? null : privateScope.principalId.replace(/^clerk:/u, "") }));
        result = redactBrowserResult(result, redactor);
      }
      if ("ok" in result && !result.ok) return result;
      if ("screenshotBase64" in result) await persistComputerScreenshot(ctx, orgId, result);
      // after the action, so a rejected or failed one leaves no entry claiming it happened
      await recordSessionComputerEvent(orgId, sessionId, { kind: "action", detail: describeAction(input) });
      return result;
    });
  },
  /**
   * A screenshot is only useful to the model as an image, and the base64 payload
   * would otherwise be read as text. A recording is worse than useless as text:
   * the model cannot watch it, and the user can, so the model is told what was
   * recorded and the video goes to the chat instead of into the prompt.
   */
  toModelOutput(output) {
    if ("reason" in output) {
      return toolOutput.text(`The computer could not do that: ${output.reason}`);
    }
    if ("videoBase64" in output) {
      const edited = typeof output.marks === "number"
        ? ` Edited around your ${String(output.marks)} mark(s): marked moments play at full speed with their label on screen; the rest is fast-forwarded.`
        : "";
      return toolOutput.text(
        `Recorded ${String(output.seconds)}s of this chat session's screen. The user can play it in the chat, ` +
          `so say what it shows rather than describing it as unavailable. You cannot watch it: ` +
          `take a screenshot to see the desktop yourself.` + edited
      );
    }
    if ("atSeconds" in output && typeof output.atSeconds === "number") {
      return toolOutput.text(
        `Marked the running capture at ${String(output.atSeconds)}s. That moment will play at full speed ` +
          `with its label in the edited video that mode stop produces.`
      );
    }
    if ("screenshotBase64" in output) {
      return toolOutput.content([
        toolOutputPart.text(
          "Fresh screen capture from this tool call. It is the current evidence for this chat session's computer and supersedes earlier screenshots for claims about the page or login state. Base those claims only on what is visible here; if the needed evidence is absent, say you cannot verify it. Name the visible cue supporting a login answer, such as an account name or Sign Out. A missing login cue does not override a visible sign-in cue. The user can also see this screen in the chat:"
        ),
        toolOutputPart.file(output.screenshotBase64, { mediaType: output.mediaType })
      ]);
    }
    return toolOutput.json(output);
  }
});

export default computerTool;
