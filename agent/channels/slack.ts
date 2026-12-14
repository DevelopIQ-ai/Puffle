import {
  defaultSlackAuth,
  postCompletedSlackReply,
  slackChannel,
  type SlackChannel,
  type SlackContext,
  type SlackEventContext,
  type SlackInboundMessageContext,
  type SlackAnswerContext,
  type SlackMessage
} from "eve/channels/slack";
import type { SessionAuthContext, SessionContext } from "eve/context";
import { call, callOutputSource } from "eve/events";
import { sessionTables } from "../../node_modules/eve/dist/src/protocol/session-projection/session-view.js";
import { modelMessageText } from "../lib/session-event-text.ts";
import { isCancelledTurn, settledTurnData, turnSequenceOf } from "../lib/turn-stop.ts";
import { createHmac, timingSafeEqual } from "node:crypto";
import {
  channelSecret,
  controlPlaneConfigured,
  hasChannelSecret,
  assertPreviewNativeSlackLane,
  assertPreviewSlackSlotAdmission,
  listBindings,
  requireControlPlaneConfigured,
  recordSlackMemberRegistrySync,
  tenantForBinding,
  hasAutomationDefinitionSlackFileDeliveries,
  listAutomationDefinitions,
  withActiveTenant,
  withTenant
} from "@puffle/memory";
import {
  APPROVED_MEMBER_MAPPING,
  memberAuthAttributes,
  resolveCurrentChannelMember,
  type ResolvedChannelMember
} from "../lib/channel-member.ts";
import "../lib/slack-member-adapter.ts";
import { slackMessageText } from "../lib/slack-message-text.ts";
import { handleSlackAgentEdit } from "../lib/slack-agent-edits.ts";
import { withoutOpenUiBlocks } from "../lib/openui-reply.ts";
import { validTimeZone } from "../lib/timezone.ts";
import { stripModelCitationTokens } from "../lib/model-citation-marks.ts";
import { enqueueAutomationAgentMention, type AutomationAgentMentionInput } from "../lib/automation-agent-mentions.ts";
import { agentEditConversationId } from "../lib/agent-edit-conversation.ts";
import { confirmAgentEditFromMessage } from "../lib/agent-edit-confirmation.ts";
import { loadAttentionContext } from "../lib/slack-attention.ts";
import { automationAgentMention, hasAutomationAgentMention } from "../lib/automation-agent-address.ts";
import { wakeAutomationQueue } from "../lib/automation-preview-dispatch.ts";
import { automationDefinitionVisibleTo, directAutomationAdapters } from "../lib/automation-definition-authoring.ts";
import { loadSlackChannelTurnContext, slackConversationIsChannel } from "../lib/slack-channel-context.ts";
import { loadSlackThreadTurnContext } from "../lib/slack-thread-context.ts";
import { slackMessageAttention, shouldReplyToSlackFollowUp } from "../lib/slack-attention.ts";
import { isTrustedSlackBot } from "../lib/slack-trusted-bots.ts";
import {
  answerFromSlackRealtimeSearch,
  slackSearchActionToken,
  slackSearchQuestion
} from "../lib/slack-realtime-search.ts";
import { classifySlackHistoryIntent } from "../lib/slack-history-intent.ts";
import { chatOriginAuthAttributes, consoleChatOriginFromAuth } from "../lib/chat-origin.ts";
import { recordConsoleChatCancellation, registerConsoleChatTurn, reportChatRunTransition } from "../lib/console-chat-registration.ts";
import {
  currentSlackIdentity,
  genericSlackTokenForIdentity,
  inSlackIdentity,
  type SlackChannelIdentity,
  slackIdentityAuthAttributes,
  slackPrincipalId,
  slackTokenForIdentity
} from "../lib/slack-workspace";
import { isReservedGoalDispatchUserMessage } from "../lib/goal-dispatch-marker";
import { createSlackDiagnosticFetch, logSlackTokenFailure, withSlackDeliveryDiagnostics } from "../lib/slack-diagnostics.ts";
import { slackPermalinkContext, slackPermalinksIn } from "../lib/slack-permalink.ts";

/** A workspace no tenant has claimed, which is not the same as no auth. */
const UNCLAIMED = Symbol("unclaimed slack workspace");

type PreviewSlackIdentity = Extract<SlackChannelIdentity, { kind: "preview-slot" }>;

type PreviewSlackRuntime =
  | { readonly kind: "none" }
  | { readonly kind: "incomplete" }
  | {
      readonly kind: "complete";
      readonly appId: string;
      readonly botToken: string;
      readonly identity: PreviewSlackIdentity;
      readonly signingSecret: string;
    };

const PREVIEW_SLACK_MARKER_KEYS = [
  "PUFFLE_PREVIEW_SLACK_SLOT",
  "PUFFLE_PREVIEW_SLACK_TEAM_ID",
  "PUFFLE_PREVIEW_SLACK_APP_ID",
  "PUFFLE_PREVIEW_SLACK_BOT_TOKEN"
] as const;

/** Rejects a synthetic Goal continuation before Slack can create an Eve turn. */
export function acceptsSlackUserMessage(text: unknown): boolean {
  return !isReservedGoalDispatchUserMessage(text);
}

/**
 * One puffle slack app is installed into many workspaces, so the token puffle
 * answers with belongs to the workspace and not to the deployment. Eve resolves
 * `credentials.botToken` lazily but with no argument, so the workspace travels
 * to the resolver out of band, in the async scope while the webhook is being
 * handled and in durable session state once the turn is running.
 *
 * With a control plane there is no deployment-wide slack identity to fall back
 * on, so a call puffle cannot attribute to a workspace, or one whose workspace
 * has no token installed, fails rather than answering as somebody else.
 */
async function botToken(): Promise<string> {
  try {
    requireControlPlaneConfigured();
    const identity = currentSlackIdentity();
    if (identity === undefined) throw new Error("a slack call about no particular workspace");
    return await slackTokenForIdentity(identity, {
      genericToken: generic => genericSlackTokenForIdentity(generic, { tenantForBinding, channelSecret }),
      previewToken: previewSlackTokenForIdentity
    });
  } catch (cause) {
    logSlackTokenFailure(cause);
    throw cause;
  }
}

export async function previewSlackTokenForIdentity(
  identity: PreviewSlackIdentity,
  dependencies: {
    readonly env?: NodeJS.ProcessEnv;
    readonly assertPreviewAdmission?: (identity: PreviewSlackIdentity) => Promise<boolean>;
  } = {}
): Promise<string> {
  const env = dependencies.env ?? process.env;
  const runtime = previewSlackPublicRuntime(env);
  if (runtime === undefined || !samePreviewIdentity(runtime.identity, identity)) {
    throw new Error("preview Slack identity does not belong to this deployment");
  }
  let admitted = false;
  try {
    admitted = await (dependencies.assertPreviewAdmission ?? assertPreviewSlackSlotAdmission)(identity);
  } catch {
    admitted = false;
  }
  if (!admitted) throw new Error("preview Slack slot assignment is stale");
  const botToken = env.PUFFLE_PREVIEW_SLACK_BOT_TOKEN;
  if (!nonEmptyEnvironmentValue(botToken)) throw new Error("preview Slack bot token is not configured");
  return botToken;
}

const channel = slackChannel({
  api: { fetch: createSlackDiagnosticFetch() },
  credentials: {
    botToken,
    signingSecret: process.env.PUFFLE_PREVIEW_SLACK_SIGNING_SECRET
      ?? process.env.SLACK_SIGNING_SECRET
      ?? ""
  },
  // A Slack thread is one durable conversation. Preserve each inbound message
  // and answer them in order instead of steering and cancelling active work.
  turnPolicy: "queue",
  async onInteraction(action, ctx) {
    const identity = currentSlackIdentity();
    if (identity === undefined || identity.teamId !== ctx.slack.teamId) return;
    await withActiveTenant(identity.tenantId, tenant => withTenant(tenant, () => handleSlackAgentEdit(identity.tenantId, action, ctx)));
  },
  async onAnswers(ctx, submission) {
    // Answers use Eve's separate hook. Check the signed responder before
    // refreshing their member identity, including on preview Slack slots.
    const speaker = ctx.defaultAuth;
    const identity = currentSlackIdentity();
    if (identity === undefined || identity.teamId !== ctx.slack.teamId
      || speaker.authenticator !== "slack-webhook" || speaker.principalType !== "user"
      || !submission.user.id || !ctx.slack.teamId
      || speaker.principalId !== `slack:${ctx.slack.teamId}:${submission.user.id}`
      || speaker.attributes.team_id !== ctx.slack.teamId
      || speaker.attributes.user_id !== submission.user.id) return null;
    if (identity.kind === "generic") {
      const workspace = await tenantAuth(ctx.slack.teamId);
      if (workspace === UNCLAIMED || workspace.attributes.orgId !== identity.tenantId) return null;
    }
    return slackInputResponseAuth(ctx);
  },
  async onMessage(ctx, message) {
    if (message.author?.isBot && !isTrustedSlackBot(message)) return null;
    if (!acceptsSlackUserMessage(message.text)) return null;
    const attention = slackMessageAttention(ctx, message);
    const identity = currentSlackIdentity();
    const agentMention = !message.author?.isBot && !message.author?.isMe && hasAutomationAgentMention(message.text);
    const agentReply = identity !== undefined && !message.author?.isBot && !message.author?.isMe && message.threadTs !== message.ts && attention !== "quiet";
    if (attention === "quiet" && !agentMention) return null;
    if (attention === "reply" && ctx.isBotMentioned() && !await ctx.isSubscribed()) {
      await acknowledgeSlackMention(ctx, message);
    }
    if (attention === "infer" && !agentMention && !agentReply && !await ctx.isSubscribed()) return null;
    const workspace = identity?.kind === "preview-slot"
      ? workspaceAuth(identity)
      : await tenantAuth(ctx.slack.teamId);
    if (workspace === UNCLAIMED) return null;
    const organizationId = workspace.attributes.orgId;
    if (typeof organizationId !== "string") return null;
    if (agentMention || agentReply) {
      const teamId = ctx.slack.teamId;
      if (!message.author?.userId || !teamId || message.teamId !== teamId) return null;
      const [channelLabel, member] = await Promise.all([
        slackChannelLabel(ctx),
        channelMemberMapping(organizationId, defaultSlackAuth(message, ctx), resolveCurrentChannelMember)
      ]);
      // A Slack speaker reaches only the agents shared with their linked member.
      const invoker = typeof member.clerkUserId === "string" && typeof member.clerkOrganizationId === "string"
        ? { principalId: member.clerkUserId, clerkOrganizationId: member.clerkOrganizationId }
        : null;
      const invocation: AutomationAgentMentionInput = {
        orgId: organizationId,
        conversation: {
          type: "slack", version: 1,
          config: { workspace: teamId, target: ctx.slack.channelId, targetAliases: channelLabel ? [channelLabel.slice(1)] : [], threadTs: message.threadTs }
        },
        message: message.text,
        deliveryId: message.ts,
        speakerId: defaultSlackAuth(message, ctx)?.principalId ?? message.author.userId,
        invoker
      };
      const conversationId = agentEditConversationId(invocation.conversation);
      if (invoker !== null && conversationId !== null) {
        const confirmed = await withActiveTenant(organizationId, tenant => withTenant(tenant, () => confirmAgentEditFromMessage({
          caller: { orgId: organizationId, principalId: invocation.speakerId, clerkUserId: invoker.principalId, clerkOrganizationId: invoker.clerkOrganizationId },
          conversationId, message: invocation.message, readContext: () => loadAttentionContext(ctx, message)
        })));
        if (confirmed) {
          const body = confirmed.body;
          await ctx.thread.post(typeof body.message === "string" ? body.message
            : typeof body.detail === "string" ? body.detail : "That change could not be saved. Review the pending proposal before trying again.");
          return null;
        }
      }
      let result = await enqueueAutomationAgentMention(invocation);
      if (result.kind === "unmatched" && agentReply && !agentMention && await withActiveTenant(organizationId, tenant => withTenant(tenant, () => hasAutomationDefinitionSlackFileDeliveries({
        orgId: organizationId, workspace: teamId, target: ctx.slack.channelId, targetAliases: channelLabel ? [channelLabel.slice(1)] : []
      })))) {
        try {
          const [thread, bot] = await Promise.all([
            ctx.slack.request("conversations.history", { channel: ctx.slack.channelId, oldest: message.threadTs, latest: message.threadTs, inclusive: true, limit: 1 }),
            ctx.slack.request("auth.test", {})
          ]);
          const root = Array.isArray(thread.messages) ? thread.messages[0] : undefined;
          if (thread.ok === true && bot.ok === true && isRecord(root) && root.ts === message.threadTs && root.user === bot.user_id && Array.isArray(root.files)) {
            const fileIds = root.files.filter(isRecord).map(file => file.id).filter((id): id is string => typeof id === "string" && /^F[A-Z0-9]+$/u.test(id)).slice(0, 10);
            if (fileIds.length) result = await enqueueAutomationAgentMention({ ...invocation, conversation: {
              ...invocation.conversation, config: { ...invocation.conversation.config as object, fileIds }
            } });
          }
        } catch {}
      }
      if (result.kind === "queued") {
        await acknowledgeSlackMention(ctx, message);
        // Start the run now rather than on the minute tick (Preview has none).
        await wakeAutomationQueue(organizationId, result.runId).catch(() => {
          console.warn("slack_agent_mention_wake_failed", { runId: result.runId });
        });
        return null;
      }
      if (result.kind === "forbidden") {
        await ctx.thread.postEphemeral(message.author.userId, "You don't have access to that agent.");
        return null;
      }
      if (result.kind === "ambiguous") {
        await ctx.thread.postEphemeral(message.author.userId, "That mention matches multiple agents or delivery destinations. Use a unique agent name and destination before trying again.");
        return null;
      }
      // A leading mention that matches no agent is almost always a mistyped
      // handle, so answer it with the real handles instead of dropping it or
      // letting it run as an ordinary message. Mentions later in the text are
      // usually people, not agent invocations, and a message that also
      // mentions Puffle itself is left for the normal turn. A leading token
      // carrying a second @ is an email-style address, not a handle.
      const leadingMentionToken = message.text
        .replace(/@(?:channel|here|everyone)\b/giu, " ")
        .match(/^\s*(@[\p{L}\p{N}][^\s]*)/u)?.[1] ?? null;
      if (result.kind === "unmatched" && agentMention && !ctx.isBotMentioned()
        && leadingMentionToken !== null && !leadingMentionToken.slice(1).includes("@")) {
        const handles = await withActiveTenant(organizationId, tenant => withTenant(tenant, async () =>
          (await listAutomationDefinitions(organizationId, directAutomationAdapters))
            .filter(definition => definition.enabled
              && (invoker === null ? !definition.owner : automationDefinitionVisibleTo(definition, invoker)))
            .map(definition => automationAgentMention(definition.name))
        )) ?? [];
        if (handles.length > 0) {
          await ctx.thread.postEphemeral(message.author.userId,
            `No agent matches that mention. The agents in this workspace are: ${handles.join(", ")}.`);
          return null;
        }
      }
    }
    if (attention === "quiet") return null;
    if (attention === "infer" && !await ctx.isSubscribed()) return null;
    if (attention === "infer" && !await shouldReplyToSlackFollowUp(organizationId, ctx, message)) return null;
    const visibleText = slackMessageText(message.raw, message.text);
    // Resolve the conversation before choosing its source. A correction or a
    // short ping must not become a new, context-free history request.
    const context: string[] = [];
    let contextComplete = true;
    if (message.threadTs !== message.ts) {
      const background = await loadSlackThreadTurnContext((operation, body) => ctx.slack.request(operation, body),
        { channelId: message.channelId, threadTs: message.threadTs }, message.ts);
      context.push(background.context);
      contextComplete = background.complete;
    } else if (await slackConversationIsChannel(message, (operation, body) => ctx.slack.request(operation, body))) {
      // A channel-level mention sees the channel's recent messages. A DM's
      // channel history is already the session transcript.
      const background = await loadSlackChannelTurnContext((operation, body) => ctx.slack.request(operation, body),
        { channelId: message.channelId }, message.ts);
      context.push(background.context);
      contextComplete = background.complete;
      if (background.reason === "not_in_channel") context.push(
        "Puffle is not a member of this Slack channel, so channel history is unavailable. If answering needs channel context, ask the user to invite Puffle to the channel, then retry."
      );
    }
    const auth = await speakerAuth(message, ctx, workspace);
    // Keyword history search cannot open a specific linked message; the full
    // agent reads it natively or through the person's connected account.
    // Visible text drops a labelled link's URL; the raw text keeps `<url|label>`.
    const linked = slackPermalinksIn(`${visibleText}\n${message.text}`);
    // A partial first page can hide a later source change. Let the full agent
    // page through native history instead of guessing from stale context.
    if (contextComplete && linked.length === 0 && ctx.isBotMentioned() && !await ctx.isDMOrPrivateChannel()) {
      const intent = await classifySlackHistoryIntent(organizationId, visibleText, {
        threadContext: context[0],
        caller: { session: { auth: { current: auth } } }
      });
      if (intent === "search") {
        await replyFromSlackHistorySearch(ctx, message, organizationId, visibleText, context[0]);
        // Search results stay outside Eve's durable conversation and memory.
        return null;
      }
      // Routing or memory-read failure leaves source selection to the full
      // agent. Only a confirmed Slack-history request bypasses its memory.
    }
    if (linked.length > 0) context.push(slackPermalinkContext(linked, { channelId: message.channelId, threadTs: message.threadTs }));
    if (visibleText !== message.text) context.push(
      `Complete visible content of the current Slack message: ${JSON.stringify({ ts: message.ts, speaker: message.author?.userId, text: visibleText })}`
    );
    return {
      auth: await publicSlackConsoleAuth(auth, ctx, message),
      // Eve's notification-text heuristic can omit visible blocks. Supply the
      // complete current message as data without mutating Eve's readonly input.
      ...(context.length ? { context } : {})
    };
  },
  // Puffle owns the acknowledgement and the reply. Eve's default renderer still
  // runs for every event below that is not handled here, such as approvals and
  // the thread status, but its Thinking... receipt and task card stay off.
  renderers: [{
    received: async () => {},
    taskCard: () => null,
    events: {
      "turn.started": async (event, ctx, next) => {
        const slack = ctx.channel, turnId = event.data.turnId;
        await withSlackDeliveryDiagnostics(ctx, turnId, "turn.started", "typing", () => next());
        const sequence = ctx.session.turn.id === turnId ? ctx.session.turn.sequence : turnSequenceOf(turnId);
        if (sequence !== undefined) await registerPublicSlackConsoleTurn({ sequence }, slack, ctx);
      },
      "call.settled": async (event, ctx, next) => {
        const row = call(ctx.view, event.data.callId);
        if (row?.turnId !== undefined && row.kind === "tool" && isSuccessfulAutomationCreation({ status: event.data.outcome,
          result: { kind: "tool-result", toolName: row.name, output: event.data.output ?? callOutputSource(ctx.view, row.callId)?.output } })) {
          const state = ctx.channel.state as SlackAutomationState;
          (state.automationCreatedTurnIds ??= {})[row.turnId] = true;
        }
        await next();
      },
      "content.completed": async (event, ctx, next) => {
        const data = event.data, slack = ctx.channel;
        if (data.kind !== "text") { await next(); return; }
        const runId = data.runId ?? event.scope?.runId;
        const run = runId === undefined ? undefined : sessionTables(ctx.view).runs[runId];
        if (run === undefined || !("turnId" in run.owner)) return;
        const turnId = run.owner.turnId;
        if (data.phase === "narration") {
          const message = slackReplyText(typeof data.value === "string" ? data.value : undefined);
          await next({ ...event, data: { ...data, value: message ?? "" } });
          return;
        }
        const message = slackReplyText(modelMessageText(ctx.view, turnId, runId));
        if (message === null) {
          delete (slack.state as SlackAutomationState).completedMessages?.[turnId];
          await withSlackDeliveryDiagnostics(ctx, turnId, "content.completed", "typing", () => slack.thread.startTyping());
          return;
        }
        const state = slack.state as SlackAutomationState;
        (state.completedMessages ??= {})[turnId] = message;
      },
      // An approval or question now holds the turn open instead of ending it.
      // Post what the model wrote before the wait so the person sees why it
      // is asking, as they did when the wait ended the turn.
      "turn.paused": async (event, ctx, next) => {
        await postCompletedSlackMessage(event.data.turnId, "turn.paused", ctx.channel, ctx);
        await next();
      },
      "turn.settled": async (event, ctx, next) => {
        const data = settledTurnData(event.data, ctx.view);
        const sequence = ctx.session.turn.id === data.turnId ? ctx.session.turn.sequence : turnSequenceOf(data.turnId);
        if (isCancelledTurn(data) && sequence !== undefined) {
          await recordConsoleChatCancellation(ctx, sequence);
          reportChatRunTransition(ctx, "done", sequence);
        }
        if (data.outcome === "completed") await postCompletedSlackMessage(data.turnId, "turn.settled", ctx.channel, ctx);
        else {
          const state = ctx.channel.state as SlackAutomationState;
          delete state.completedMessages?.[data.turnId];
          delete state.automationCreatedTurnIds?.[data.turnId];
        }
        await next({ ...event, data });
      }

    }
  }]
});

async function postCompletedSlackMessage(
  turnId: string,
  phase: "turn.paused" | "turn.settled",
  slack: SlackEventContext,
  ctx: SessionContext
): Promise<void> {
  const state = slack.state as SlackAutomationState;
  const message = state.completedMessages?.[turnId];
  const automationCreated = state.automationCreatedTurnIds?.[turnId] === true;
  if (ctx.session.auth.current?.authenticator?.startsWith("slack") && message !== undefined) {
    await withSlackDeliveryDiagnostics(ctx, turnId, phase, "reply", () =>
      postCompletedSlackReply(slack, automationCreated ? appendSessionLink(message, ctx.session.id) : message));
  }
  delete state.completedMessages?.[turnId];
  if (phase === "turn.settled") delete state.automationCreatedTurnIds?.[turnId];
}

async function replyFromSlackHistorySearch(ctx: SlackInboundMessageContext, message: SlackMessage, orgId: string, visibleText: string, threadContext?: string): Promise<void> {
  if (await ctx.isDMOrPrivateChannel()) {
    await ctx.thread.post("Slack history search is available when you mention Puffle in a public channel. It searches public Slack conversations only.");
    return;
  }
  try {
    const answer = await answerFromSlackRealtimeSearch(
      orgId,
      slackSearchQuestion(visibleText, await slackSelfUserId(ctx)),
      slackSearchActionToken(message.raw),
      { request: (operation, body) => ctx.slack.request(operation, body), threadContext, channelId: message.channelId }
    );
    await ctx.thread.post(answer);
  } catch {
    // Do not include API responses or search content in logs: Slack permits
    // these results only for this immediate response.
    await ctx.thread.post("I could not search Slack right now. Please try again shortly.");
  }
}

/** Puffle's own Slack user, so its mention is not read as a search filter. Search proceeds without it. */
async function slackSelfUserId(ctx: SlackInboundMessageContext): Promise<string | undefined> {
  try {
    const self = await ctx.slack.request("auth.test", {});
    return self.ok === true && typeof self.user_id === "string" ? self.user_id : undefined;
  } catch {
    return undefined;
  }
}

async function acknowledgeSlackMention(ctx: SlackContext, message: SlackMessage): Promise<void> {
  try {
    const response = await ctx.slack.request("reactions.add", {
      channel: message.channelId,
      name: "white_check_mark",
      timestamp: message.ts
    });
    if (response.ok !== true && response.error !== "already_reacted") {
      console.warn(`[slack-channel] could not acknowledge mention: ${String(response.error ?? "unknown Slack error")}`);
    }
  } catch (cause) {
    console.warn(`[slack-channel] could not acknowledge mention: ${cause instanceof Error ? cause.message : String(cause)}`);
  }
}

/**
 * Model-emitted grounding tokens (e.g. `citeturn0search3`) are provider
 * plumbing, not answer text: a reply that strips down to nothing stays unposted.
 * Console-only OpenUI blocks are dropped too.
 */
export function slackReplyText(message: string | null | undefined): string | null {
  if (typeof message !== "string") return null;
  const clean = stripModelCitationTokens(withoutOpenUiBlocks(message));
  return clean.trim().length > 0 ? clean : null;
}

interface SlackAutomationState {
  automationCreatedTurnIds?: Record<string, true>;
  completedMessages?: Record<string, string>;
}

function isSuccessfulAutomationCreation(data: { readonly status: string; readonly result: unknown }): boolean {
  if (data.status !== "completed" || !isRecord(data.result)) return false;
  if (data.result.kind !== "tool-result" || (data.result.toolName !== "agents" && data.result.toolName !== "automation")) return false;
  const output = data.result.output;
  return isRecord(output) && output.saved === true && isRecord(output.agent ?? output.automation);
}

function appendSessionLink(message: string, sessionId: string, env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.PUFFLE_PUBLIC_URL?.trim();
  const vercelHost = env.VERCEL_BRANCH_URL?.trim() || env.VERCEL_URL?.trim();
  const candidate = configured || (vercelHost ? `https://${vercelHost}` : "");
  if (!candidate) return message;
  try {
    const url = new URL(candidate);
    if (url.protocol !== "http:" && url.protocol !== "https:") return message;
    return `${message}\n\n<${url.origin}/chats/${encodeURIComponent(sessionId)}|View session>`;
  } catch {
    return message;
  }
}

interface SlackTurnRegistrationState {
  readonly state: { readonly audience?: string };
}

/** Keeps console projection failures outside Slack's reply path. */
export async function registerPublicSlackConsoleTurn(
  data: { sequence: number },
  slack: SlackTurnRegistrationState,
  ctx: Parameters<typeof registerConsoleChatTurn>[0],
  register: typeof registerConsoleChatTurn = registerConsoleChatTurn,
  warn: (message: string) => void = console.warn
): Promise<void> {
  const origin = consoleChatOriginFromAuth(ctx.session.auth.current);
  if (slack.state.audience !== "public" || origin === null) return;
  try {
    await register(ctx, data.sequence, origin);
  } catch (cause) {
    warn(`[slack-channel] could not register console chat: ${cause instanceof Error ? cause.message : String(cause)}`);
  }
}

type WorkspaceAuth = SessionAuthContext;

interface SlackPrivacyContext extends SlackContext {
  isDMOrPrivateChannel(): Promise<boolean>;
}

/**
 * Admits only mapped members speaking in a public Slack channel to the console
 * index. Unknown visibility fails closed inside Eve's privacy classifier.
 */
export async function publicSlackConsoleAuth(
  auth: WorkspaceAuth,
  ctx: SlackPrivacyContext,
  message?: SlackMessage
): Promise<WorkspaceAuth> {
  const attributes: Readonly<Record<string, unknown>> = auth.attributes;
  if (
    attributes.memberMapping !== APPROVED_MEMBER_MAPPING
    || attributes.memberProvider !== "slack"
    || typeof attributes.clerkUserId !== "string"
    || await ctx.isDMOrPrivateChannel()
  ) return auth;

  const label = await slackChannelLabel(ctx);
  // Standard Slack events do not include a human display name. Prefer a live
  // profile when scopes allow it, then use the approved directory snapshot
  // already used to verify this member's Clerk mapping.
  const author = firstString(attributes.full_name, attributes.memberDisplayName, attributes.user_name);
  const participants = await slackConversationParticipants(ctx, message, author);
  return {
    ...auth,
    attributes: {
      ...auth.attributes,
      ...chatOriginAuthAttributes({
        channel: "slack",
        label,
        author,
        ...(typeof attributes.user_id === "string" ? { authorId: attributes.user_id } : {}),
        participants,
        title: slackConversationTitle(message?.text)
      })
    }
  };
}

/** Keeps a verified public Slack HITL continuation eligible for its existing console chat. */
export async function slackInputResponseAuth(
  ctx: SlackAnswerContext,
  dependencies: {
    resolveChannelMember?: (orgId: string, auth: Parameters<typeof resolveCurrentChannelMember>[1]) => Promise<ResolvedChannelMember | null>;
  } = {}
): Promise<{ readonly auth: WorkspaceAuth } | null> {
  const identity = currentSlackIdentity();
  if (identity === undefined) return null;
  const auth = {
    ...ctx.defaultAuth,
    attributes: {
      ...ctx.defaultAuth.attributes,
      ...slackIdentityAuthAttributes(identity),
      ...await slackSpeakerProfile(ctx, typeof ctx.defaultAuth.attributes.user_id === "string" ? ctx.defaultAuth.attributes.user_id : undefined),
      ...await channelMemberMapping(identity.tenantId, ctx.defaultAuth, dependencies.resolveChannelMember ?? resolveCurrentChannelMember)
    }
  };
  return {
    auth: await publicSlackConsoleAuth(auth, {
      ...ctx,
      isDMOrPrivateChannel: () => slackInputResponseIsPrivate(ctx)
    })
  };
}

async function slackInputResponseIsPrivate(ctx: SlackAnswerContext): Promise<boolean> {
  try {
    const response = await ctx.slack.request("conversations.info", { channel: ctx.slack.channelId });
    const channel = isRecord(response.channel) ? response.channel : undefined;
    return response.ok !== true || channel === undefined
      || channel.is_private !== false || channel.is_im === true || channel.is_mpim === true;
  } catch {
    return true;
  }
}

/**
 * A channel origin is portable across providers, so persist people as display
 * names rather than provider ids. Slack only exposes an exact target through
 * its `<@USER>` mention markup, which is sufficient for the chat opener and
 * avoids making a thread-members request on every inbound message.
 */
async function slackConversationParticipants(
  ctx: SlackContext,
  message: SlackMessage | undefined,
  author: string | undefined
): Promise<string[] | undefined> {
  const ids = [...new Set([...((message?.text ?? "").matchAll(/<@([A-Z0-9]+)>/gu))].map((match) => match[1]!))]
    .filter((id) => id !== message?.author?.userId)
    .slice(0, 7);
  const mentioned = await Promise.all(ids.map((id) => slackUserDisplayName(ctx, id)));
  const names = [...new Set([author, ...mentioned].filter((name): name is string => name !== undefined))];
  return names.length === 0 ? undefined : names;
}

function slackConversationTitle(text: unknown): string | null {
  if (typeof text !== "string") return null;
  const title = text.replace(/<@[A-Z0-9]+>/gu, "").replace(/\s+/gu, " ").trim();
  return title.length === 0 ? null : title;
}

async function slackUserDisplayName(ctx: SlackContext, expectedUserId: string): Promise<string | undefined> {
  try {
    const response = await ctx.slack.request("users.info", { user: expectedUserId });
    if (!isRecord(response) || response.ok !== true || !isRecord(response.user) || response.user.id !== expectedUserId) return undefined;
    const profile = isRecord(response.user.profile) ? response.user.profile : {};
    return firstString(response.user.real_name, profile.real_name, profile.display_name, response.user.name);
  } catch {
    return undefined;
  }
}

async function slackChannelLabel(ctx: SlackContext): Promise<string | null> {
  try {
    const response = await ctx.slack.request("conversations.info", { channel: ctx.slack.channelId });
    if (!isRecord(response) || response.ok !== true || !isRecord(response.channel)) return null;
    const name = firstString(response.channel.name);
    return name === undefined ? null : `#${name}`;
  } catch {
    return null;
  }
}

/**
 * Who is talking, not only where. A slack channel is a group conversation, so
 * the workspace alone cannot say which of several people sent this message. Eve
 * derives a per-sender principal from the signed payload, and the tenant is
 * pinned onto it, so `auth.current` names the active speaker and `auth.initiator`
 * stays whoever opened the thread while every state access is still keyed by the
 * org that claimed this workspace.
 *
 * A message eve cannot attribute to a sender in this workspace answers as the
 * workspace's own service principal, rather than as a person nobody verified.
 */
export async function speakerAuth(
  message: SlackMessage,
  ctx: SlackContext,
  workspace: WorkspaceAuth,
  dependencies: {
    resolveChannelMember?: (orgId: string, auth: Parameters<typeof resolveCurrentChannelMember>[1]) => Promise<ResolvedChannelMember | null>;
  } = {}
): Promise<WorkspaceAuth> {
  if (message.teamId === undefined || message.teamId !== ctx.slack.teamId) return workspace;
  const speaker = defaultSlackAuth(message, ctx);
  if (speaker === null) return workspace;
  const [profile, mapping] = await Promise.all([
    slackSpeakerProfile(ctx, message.author?.userId),
    channelMemberMapping(workspace.attributes.orgId, speaker, dependencies.resolveChannelMember ?? resolveCurrentChannelMember)
  ]);
  return {
    ...speaker,
    attributes: { ...speaker.attributes, ...workspace.attributes, ...profile, ...mapping }
  };
}

async function channelMemberMapping(
  tenantId: unknown,
  speaker: Awaited<ReturnType<typeof defaultSlackAuth>>,
  resolve: (orgId: string, auth: Parameters<typeof resolveCurrentChannelMember>[1]) => Promise<ResolvedChannelMember | null>
): Promise<Record<string, string | string[]>> {
  if (!controlPlaneConfigured() && resolve === resolveCurrentChannelMember) return {};
  if (typeof tenantId !== "string" || speaker === null) return {};
  try {
    const member = await resolve(tenantId, speaker);
    return member === null ? {} : memberAuthAttributes(member);
  } catch {
    // A failed lookup never grants a partial identity. The automation guard
    // responds with its normal verified-member requirement.
    return {};
  }
}

async function slackSpeakerProfile(
  ctx: SlackContext,
  expectedUserId: string | undefined
): Promise<Record<string, string>> {
  if (expectedUserId === undefined) return {};
  try {
    const response = await ctx.slack.request("users.info", { user: expectedUserId });
    if (!isRecord(response) || response.ok !== true || !isRecord(response.user)) return {};
    if (response.user.id !== expectedUserId) return {};
    const profile = isRecord(response.user.profile) ? response.user.profile : {};
    const fullName = firstString(response.user.real_name, profile.real_name, profile.display_name);
    const userName = firstString(response.user.name);
    const personEmail = firstString(profile.email);
    const timezone = validTimeZone(response.user.tz);
    return {
      ...(fullName === undefined ? {} : { full_name: fullName }),
      ...(userName === undefined ? {} : { user_name: userName }),
      ...(personEmail === undefined ? {} : { personEmail }),
      ...(timezone === undefined ? {} : { timezone })
    };
  } catch {
    return {};
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function firstString(...values: unknown[]): string | undefined {
  return values.find((value): value is string => typeof value === "string" && value.trim().length > 0)?.trim();
}

/**
 * The same channel, with every route handled inside its payload's workspace, so
 * the slack calls the webhook itself makes, thread history and its first typing
 * indicator and interaction edits, resolve the workspace's own token. The turn
 * the webhook starts outlives this scope and finds the workspace on the session
 * instead, via `agent/hooks/slack-workspace.ts`.
 */
export default {
  ...channel,
  routes: channel.routes.map((route) =>
    route.transport === "websocket" ? route : { ...route, handler: scopedSlackHttpHandler(route.handler) }
  )
} satisfies SlackChannel;

type HttpRoute = Extract<SlackChannel["routes"][number], { transport?: "http" }>;

interface SlackHttpDependencies {
  readonly env?: NodeJS.ProcessEnv;
  readonly assertPreviewAdmission?: (identity: PreviewSlackIdentity) => Promise<boolean>;
  readonly resolveGeneric?: (teamId: string) => Promise<WorkspaceAuth | null>;
  readonly nativePermitted?: (env: NodeJS.ProcessEnv) => Promise<boolean>;
  readonly recordSync?: typeof recordSlackMemberRegistrySync;
}

/** Pins each Slack HTTP route to one verified generic or Preview identity. */
export function scopedSlackHttpHandler(
  handler: HttpRoute["handler"],
  dependencies: SlackHttpDependencies = {}
): HttpRoute["handler"] {
  return async (request, args) => {
    const env = dependencies.env ?? process.env;
    const preview = previewSlackRuntime(env);
    if (preview.kind === "incomplete") {
      return new Response("workspace is not configured", { status: 404 });
    }
    const isInteraction = (request.headers.get("content-type") ?? "").includes(
      "application/x-www-form-urlencoded"
    );
    const forwardedRequest = request.clone();
    const rawBody = await request.text();
    const payload = slackRequestIdentity(rawBody, request.headers.get("content-type"));

    if (preview.kind === "complete" && payload.isUrlVerification) {
      return previewSlackVerificationResponse(request, rawBody, preview);
    }

    let identity: SlackChannelIdentity;
    if (preview.kind === "complete") {
      if (!verifiedSlackSignatureBody(request, rawBody, preview.signingSecret)
        || payload.teamId !== preview.identity.teamId
        || payload.appId !== preview.appId) {
        return new Response("workspace is not configured", { status: 404 });
      }
      let admitted = false;
      try {
        admitted = await (dependencies.assertPreviewAdmission ?? assertPreviewSlackSlotAdmission)(preview.identity);
      } catch {
        admitted = false;
      }
      if (!admitted) return new Response("workspace is not configured", { status: 404 });
      identity = preview.identity;
    } else {
      const permitted = dependencies.nativePermitted === undefined
        ? await nativeSlackPermittedForDeployment(env)
        : await dependencies.nativePermitted(env);
      if (!permitted) return new Response("workspace is not configured", { status: 404 });
      const teamId = payload.teamId;
      if (teamId === undefined) {
        // A form interaction without a workspace cannot be safely routed.
        return isInteraction ? new Response("ok", { status: 200 }) : handler(forwardedRequest, args);
      }
      const resolved = dependencies.resolveGeneric === undefined
        ? await tenantAuth(teamId)
        : await dependencies.resolveGeneric(teamId);
      if (resolved === UNCLAIMED || resolved === null) {
        // Slack needs an acknowledgement, but an unclaimed or inactive
        // workspace must not resume a session or make an outbound API call.
        return isInteraction
          ? new Response("ok", { status: 200 })
          : new Response("workspace is not configured", { status: 404 });
      }
      const tenantId = resolved.attributes.orgId;
      if (typeof tenantId !== "string") {
        return new Response("workspace is not configured", { status: 404 });
      }
      identity = { kind: "generic", teamId, tenantId };
    }

    if (await scheduleSlackUserChange(forwardedRequest.clone(), identity, {
      ...(dependencies.recordSync === undefined ? {} : { recordSync: dependencies.recordSync }),
      ...(preview.kind === "complete" ? { signingSecret: preview.signingSecret } : {})
    })) {
      return new Response("ok", { status: 200 });
    }
    return inSlackIdentity(identity, async () => {
      return handler(forwardedRequest, scopedRouteArgs(identity, args));
    });
  };
}

/** Handles the selected slot's signed Slack challenge without opening a session. */
export async function handlePreviewSlackVerification(
  request: Request,
  env: NodeJS.ProcessEnv = process.env
): Promise<Response> {
  const preview = previewSlackRuntime(env);
  if (preview.kind !== "complete") {
    return new Response("workspace is not configured", { status: 404 });
  }
  const rawBody = await request.text();
  return previewSlackVerificationResponse(request, rawBody, preview);
}

function previewSlackVerificationResponse(
  request: Request,
  rawBody: string,
  preview: Extract<PreviewSlackRuntime, { kind: "complete" }>
): Response {
  if (!verifiedSlackSignatureBody(request, rawBody, preview.signingSecret)) {
    return new Response("workspace is not configured", { status: 404 });
  }
  try {
    const payload: unknown = JSON.parse(rawBody);
    if (!isRecord(payload)
      || payload.type !== "url_verification"
      || typeof payload.challenge !== "string") {
      return new Response("workspace is not configured", { status: 404 });
    }
    return new Response(payload.challenge, {
      status: 200,
      headers: { "content-type": "text/plain; charset=utf-8" }
    });
  } catch {
    return new Response("workspace is not configured", { status: 404 });
  }
}

export function previewSlackRuntime(env: NodeJS.ProcessEnv): PreviewSlackRuntime {
  const hasSlotMarker = PREVIEW_SLACK_MARKER_KEYS.some(key =>
    Object.prototype.hasOwnProperty.call(env, key)
  );
  if (!hasSlotMarker) return { kind: "none" };
  const publicRuntime = previewSlackPublicRuntime(env);
  const botToken = env.PUFFLE_PREVIEW_SLACK_BOT_TOKEN;
  const signingSecret = env.PUFFLE_PREVIEW_SLACK_SIGNING_SECRET;
  if (publicRuntime === undefined
    || !nonEmptyEnvironmentValue(botToken)
    || !nonEmptyEnvironmentValue(signingSecret)
  ) {
    return { kind: "incomplete" };
  }
  return {
    kind: "complete",
    appId: publicRuntime.appId,
    botToken,
    signingSecret,
    identity: publicRuntime.identity
  };
}

function previewSlackPublicRuntime(env: NodeJS.ProcessEnv): {
  readonly appId: string;
  readonly identity: PreviewSlackIdentity;
} | undefined {
  if (env.VERCEL_ENV !== "preview") return undefined;
  const slotId = env.PUFFLE_PREVIEW_SLACK_SLOT;
  const environmentId = env.PUFFLE_PREVIEW_ENVIRONMENT_ID;
  const tenantId = env.PUFFLE_PREVIEW_TENANT_ID;
  const generation = Number(env.PUFFLE_PREVIEW_GENERATION);
  const teamId = env.PUFFLE_PREVIEW_SLACK_TEAM_ID;
  const appId = env.PUFFLE_PREVIEW_SLACK_APP_ID;
  const deploymentId = env.VERCEL_DEPLOYMENT_ID;
  if (!isPreviewSlotId(slotId)
    || !nonEmptyEnvironmentValue(environmentId)
    || !nonEmptyEnvironmentValue(tenantId)
    || !Number.isSafeInteger(generation)
    || generation < 1
    || !nonEmptyEnvironmentValue(teamId)
    || !nonEmptyEnvironmentValue(appId)
    || !nonEmptyEnvironmentValue(deploymentId)) {
    return undefined;
  }
  return {
    appId,
    identity: {
      kind: "preview-slot",
      slotId,
      teamId,
      tenantId,
      environmentId,
      generation,
      deploymentId
    }
  };
}

function nonEmptyEnvironmentValue(value: string | undefined): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isPreviewSlotId(value: string | undefined): value is PreviewSlackIdentity["slotId"] {
  return value === "slot-1" || value === "slot-2" || value === "slot-3" || value === "slot-4";
}

function samePreviewIdentity(left: PreviewSlackIdentity, right: PreviewSlackIdentity): boolean {
  return left.slotId === right.slotId
    && left.teamId === right.teamId
    && left.tenantId === right.tenantId
    && left.environmentId === right.environmentId
    && left.generation === right.generation
    && left.deploymentId === right.deploymentId;
}

function workspaceAuth(identity: SlackChannelIdentity): WorkspaceAuth {
  return {
    attributes: slackIdentityAuthAttributes(identity),
    authenticator: "slack-workspace",
    principalId: slackPrincipalId(identity),
    principalType: "service"
  };
}

/** Preview deployments are disabled by default. Only the deployment behind the
 * durable single Preview Slack lane may resolve a workspace or its token. */
export async function nativeSlackPermittedForDeployment(
  env: NodeJS.ProcessEnv = process.env,
  assertLane: typeof assertPreviewNativeSlackLane = assertPreviewNativeSlackLane
): Promise<boolean> {
  if (env.VERCEL_ENV !== "preview") return true;
  if (env.PUFFLE_PREVIEW_NATIVE_SLACK_ENABLED !== "1") return false;
  const environmentId = env.PUFFLE_PREVIEW_ENVIRONMENT_ID;
  const tenantId = env.PUFFLE_PREVIEW_TENANT_ID;
  const generation = Number(env.PUFFLE_PREVIEW_GENERATION);
  const deploymentId = env.VERCEL_DEPLOYMENT_ID;
  if (!environmentId || !tenantId || !deploymentId || !Number.isSafeInteger(generation) || generation < 1) return false;
  try {
    return await assertLane({ environmentId, tenantId, generation, deploymentId });
  } catch {
    return false;
  }
}

/** Slack lifecycle events change registry input, never start a model turn. */
export async function scheduleSlackUserChange(
  request: Request,
  identity: SlackChannelIdentity,
  dependencies: {
    recordSync?: typeof recordSlackMemberRegistrySync;
    signingSecret?: string;
  } = {}
): Promise<boolean> {
  if (!await verifiedSlackSignature(request.clone(), dependencies.signingSecret)) return false;
  try {
    const payload = JSON.parse(await request.text()) as { type?: unknown; event?: { type?: unknown } };
    if (payload.type !== "event_callback" || payload.event?.type !== "user_change") return false;
    await (dependencies.recordSync ?? recordSlackMemberRegistrySync)({
      tenantId: identity.tenantId,
      teamId: identity.teamId,
      state: "pending",
      sourceVersion: Date.now(),
      ...(identity.kind === "preview-slot" ? {
        previewSlotId: identity.slotId,
        previewEnvironmentId: identity.environmentId,
        previewGeneration: identity.generation,
        previewDeploymentId: identity.deploymentId
      } : {})
    });
    return true;
  } catch {
    return false;
  }
}

async function verifiedSlackSignature(
  request: Request,
  secret: string | undefined = process.env.SLACK_SIGNING_SECRET
): Promise<boolean> {
  return verifiedSlackSignatureBody(request, await request.text(), secret);
}

function verifiedSlackSignatureBody(
  request: Request,
  body: string,
  secret: string | undefined = process.env.SLACK_SIGNING_SECRET
): boolean {
  const timestamp = request.headers.get("x-slack-request-timestamp");
  const signature = request.headers.get("x-slack-signature");
  if (!secret || !timestamp || !signature || !/^v0=[0-9a-f]{64}$/.test(signature)) return false;
  const seconds = Number(timestamp);
  if (!Number.isSafeInteger(seconds) || Math.abs(Date.now() - seconds * 1000) > 5 * 60_000) return false;
  const expected = `v0=${createHmac("sha256", secret).update(`v0:${timestamp}:${body}`).digest("hex")}`;
  return timingSafeEqual(Buffer.from(expected), Buffer.from(signature));
}

/**
 * Eve's Slack adapter addresses a session by channel and thread. Those ids are
 * only unique inside one workspace, and a workspace can be rebound to another
 * tenant. Preview slots can also be reused across generations, so include each
 * identity fence in the address puffle hands to Eve.
 */
export function scopedSlackSessionAddress(identity: SlackChannelIdentity, address: string): string {
  return identity.kind === "generic"
    ? `${identity.teamId}:${identity.tenantId}:${address}`
    : `preview:${identity.slotId}:${identity.teamId}:${identity.tenantId}:${identity.environmentId}:${identity.generation}:${identity.deploymentId}:${address}`;
}

type RouteArgs = Parameters<HttpRoute["handler"]>[1];
type ChannelSource = ReturnType<RouteArgs["from"]>;
type DeliveryAuth = Parameters<ChannelSource["send"]>[1]["auth"];

/**
 * Every operation Eve offers on an address is reached through `from`, so
 * scoping the address once covers send, respond, cancel, clear, compact and
 * reset, and the tenant is pinned onto the auth of anything that starts a turn.
 */
function scopedRouteArgs(identity: SlackChannelIdentity, args: RouteArgs) {
  const identityAttributes = slackIdentityAuthAttributes(identity);
  const scopedAuth = (auth: DeliveryAuth): DeliveryAuth =>
    auth === null || auth === undefined
      ? {
          attributes: identityAttributes,
          authenticator: "slack-workspace",
          principalId: slackPrincipalId(identity),
          principalType: "service"
        }
      : { ...auth, attributes: { ...auth.attributes, ...identityAttributes } };

  return {
    ...args,
    from: (address: string): ChannelSource => {
      const source = args.from(scopedSlackSessionAddress(identity, address));
      return {
        ...source,
        send: (message, options) => source.send(message, { ...options, auth: scopedAuth(options.auth) }),
        respond: (responses, options) => source.respond(responses, { ...options, auth: scopedAuth(options.auth) })
      };
    },
    resolveSession: (address: string) => args.resolveSession(scopedSlackSessionAddress(identity, address))
  };
}

/**
 * The workspace a slack request is about. Events carry `team_id` at the top
 * level, interactions arrive form-encoded with the team inside `payload`, and
 * anything puffle cannot read is left unscoped rather than guessed at.
 */
function slackRequestIdentity(rawBody: string, contentType: string | null): {
  readonly appId: string | undefined;
  readonly isUrlVerification: boolean;
  readonly teamId: string | undefined;
} {
  try {
    const isForm = (contentType ?? "").includes("application/x-www-form-urlencoded");
    const form = isForm ? new URLSearchParams(rawBody) : null;
    const encodedPayload = form?.get("payload");
    const parsed: unknown = form === null
      ? JSON.parse(rawBody)
      : encodedPayload == null
        ? Object.fromEntries(form)
        : JSON.parse(encodedPayload);
    if (typeof parsed !== "object" || parsed === null) {
      return { appId: undefined, isUrlVerification: false, teamId: undefined };
    }
    const {
      api_app_id: apiAppId,
      team_id: topLevel,
      team,
      event,
      user,
      view,
      container,
      app_installed_team_id: installedTeam,
      type
    } = parsed as {
      api_app_id?: unknown;
      team_id?: unknown;
      team?: { id?: unknown } | null;
      event?: {
        team?: unknown;
        team_id?: unknown;
        user?: { team_id?: unknown } | null;
      };
      user?: { team_id?: unknown } | null;
      view?: { team_id?: unknown } | null;
      container?: { team_id?: unknown } | null;
      app_installed_team_id?: unknown;
      type?: unknown;
    };
    let teamId: string | undefined;
    for (const candidate of [
      topLevel,
      team?.id,
      event?.team,
      event?.team_id,
      event?.user?.team_id,
      user?.team_id,
      view?.team_id,
      container?.team_id,
      installedTeam
    ]) {
      if (typeof candidate === "string" && candidate.length > 0) {
        teamId = candidate;
        break;
      }
    }
    const payloadAppId = typeof apiAppId === "string" && apiAppId.length > 0
      ? apiAppId
      : undefined;
    return { appId: payloadAppId, isUrlVerification: type === "url_verification", teamId };
  } catch {
    return { appId: undefined, isUrlVerification: false, teamId: undefined };
  }
}

async function tenantAuth(teamId: string | undefined) {
  requireControlPlaneConfigured();
  if (!teamId) return UNCLAIMED;
  const tenant = await tenantForBinding("slack", teamId);
  if (tenant === null) return UNCLAIMED;
  // A workspace puffle no longer holds a token for cannot be answered, so the
  // turn is refused rather than run into a reply nobody receives and a memory
  // row nobody asked for, once per slack retry.
  const [installed, bindings] = await Promise.all([
    hasChannelSecret("slack", teamId),
    listBindings(tenant.tenantId)
  ]);
  if (!installed) return UNCLAIMED;
  const displayName = bindings.find((binding) =>
    binding.channel === "slack" && binding.externalId.toLowerCase() === teamId.toLowerCase()
  )?.displayName;
  return {
    attributes: {
      orgId: tenant.tenantId,
      ...(displayName ? { organizationName: displayName } : {})
    },
    authenticator: "slack-workspace",
    principalId: slackPrincipalId(teamId),
    principalType: "service"
  };
}
