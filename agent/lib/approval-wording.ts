/**
 * One sentence for a call that is waiting on a person, in words they did not
 * have to learn.
 *
 * This lives away from any channel on purpose. The console renders it in a card,
 * and slack will render the same sentence in a message: what a person is asked
 * has to be the same question wherever they happen to be reading it, or two
 * channels drift into two different products.
 */
import { approvalDetail, type ApprovalDetail, type ApprovalIntent } from "./approval-intent.ts";

const GITHUB_REPOSITORY = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/u;
const GITHUB_BRANCH = /^[A-Za-z0-9._/-]{1,255}$/u;

/** A card's short heading: the service or area on a quiet line, the action as the title, and what it acts on. */
export interface ApprovalCardHeading {
  eyebrow: string | null;
  title: string;
  details?: readonly ApprovalDetail[];
  /** A caveat shown under the details, such as what the action does not do. */
  note?: string;
}

function gitPush(toolName: string, input: unknown): { repository: string; branch: string } | null {
  if (toolName !== "run" || input === null || typeof input !== "object" || Array.isArray(input)) return null;
  const git = (input as { git?: unknown }).git;
  if (git === null || typeof git !== "object" || Array.isArray(git)) return null;
  const { op, repository, branch } = git as Record<string, unknown>;
  if (op !== "push" || typeof repository !== "string" || !GITHUB_REPOSITORY.test(repository)
    || typeof branch !== "string" || !GITHUB_BRANCH.test(branch)) return null;
  return { repository, branch };
}

/** What a `run` git push card asks, from the push's own repository and branch. */
export function gitPushApprovalWording(toolName: string, input: unknown): string | null {
  const push = gitPush(toolName, input);
  return push === null ? null
    : `Allow Puffle to push its current commit to branch ${push.branch} of the GitHub repository ${push.repository}?`;
}

export function gitPushApprovalCard(toolName: string, input: unknown): ApprovalCardHeading | null {
  const push = gitPush(toolName, input);
  return push === null ? null : {
    eyebrow: "GitHub",
    title: "Push the current commit?",
    details: rows(["Repository", push.repository], ["Branch", push.branch])
  };
}

type NativeAction =
  | { type: "chat_stop"; chat: string }
  | { type: "chat_delete"; chat: string }
  | { type: "connection_remove"; integration: string; name: string; owner: "user" | "org" }
  | { type: "member_invite"; email: string; admin: boolean }
  | { type: "member_remove"; member: string }
  | { type: "invitation_revoke"; invitation: string }
  | { type: "billing_checkout"; amount: string; plan: boolean };

function nativeAction(toolName: string, input: unknown): NativeAction | null {
  if (input === null || typeof input !== "object" || Array.isArray(input)) return null;
  const values = input as Record<string, unknown>;
  const text = (key: string): string | null => {
    const value = values[key];
    return typeof value === "string" && value.trim().length > 0 && value.length <= 1000 ? value : null;
  };
  if (toolName === "chats") {
    const chat = text("chat");
    if (chat === null) return null;
    return values.mode === "stop" ? { type: "chat_stop", chat } : values.mode === "delete" ? { type: "chat_delete", chat } : null;
  }
  if (toolName !== "workspace") return null;
  switch (values.action) {
    case "connection_remove": {
      const integration = text("integration"), name = text("name");
      return integration !== null && name !== null && (values.owner === "user" || values.owner === "org")
        ? { type: "connection_remove", integration, name, owner: values.owner } : null;
    }
    case "member_invite": {
      const email = text("email");
      return email !== null && (values.role === undefined || values.role === "org:admin" || values.role === "org:member")
        ? { type: "member_invite", email, admin: values.role === "org:admin" } : null;
    }
    case "member_remove": {
      const member = text("memberId");
      return member !== null ? { type: "member_remove", member } : null;
    }
    case "invitation_revoke": {
      const invitation = text("invitationId");
      return invitation !== null ? { type: "invitation_revoke", invitation } : null;
    }
    case "billing_checkout": {
      const amount = text("amount");
      return amount !== null && /^\d+(?:\.\d{1,2})?$/u.test(amount) && (values.kind === "plan" || values.kind === "top_up")
        ? { type: "billing_checkout", amount, plan: values.kind === "plan" } : null;
    }
    default: return null;
  }
}

export function nativeManagementApprovalWording(toolName: string, input: unknown): string | null {
  const action = nativeAction(toolName, input);
  switch (action?.type) {
    case undefined: return null;
    case "chat_stop": return `Request that chat ${action.chat} stop and pause its active task? This does not approve or answer its pending card.`;
    case "chat_delete": return `Remove chat ${action.chat} from your chat list and search? Its durable runtime audit will remain.`;
    case "connection_remove": return `Remove the saved ${action.owner === "org" ? "workspace" : "personal"} ${action.integration} account ${action.name} from Puffle? This does not delete the provider account.`;
    case "member_invite": return `Invite ${action.email} to this Puffle workspace as ${action.admin ? "an admin" : "a member"}?`;
    case "member_remove": return `Remove member ${action.member} from this Puffle workspace? This removes their workspace access, not their account.`;
    case "invitation_revoke": return `Revoke pending workspace invitation ${action.invitation}?`;
    case "billing_checkout": return `Prepare checkout for exactly ${action.amount} USD as a ${action.plan ? "plan" : "top-up"}? You must still complete payment yourself.`;
  }
}

/** Who a member or invitation id belongs to, from the workspace directory the console already loads. */
export interface ApprovalDirectory {
  readonly members: readonly { readonly userId: string; readonly name: string; readonly email: string | null }[];
  readonly invitations: readonly { readonly id: string; readonly email: string }[];
}

/** A member removal or invitation revocation card names an id; this is the id to look up. */
export function nativeApprovalTarget(toolName: string, input: unknown): string | null {
  const action = nativeAction(toolName, input);
  return action?.type === "member_remove" ? action.member : action?.type === "invitation_revoke" ? action.invitation : null;
}

function memberLabel(id: string, directory: ApprovalDirectory | undefined): string {
  const member = directory?.members.find((candidate) => candidate.userId === id);
  if (member === undefined) return id;
  const name = member.name.trim();
  if (member.email === null || member.email === name) return name || id;
  return name === "" ? member.email : `${name} (${member.email})`;
}

function invitationLabel(id: string, directory: ApprovalDirectory | undefined): string {
  return directory?.invitations.find((candidate) => candidate.id === id)?.email ?? id;
}

/**
 * The console card for a workspace or chat change, from the same checked input as its sentence.
 * A removal or revocation names who it affects from `directory`; without a match it shows the id,
 * because the target is the one thing a person must check before allowing it.
 */
export function nativeManagementApprovalCard(toolName: string, input: unknown, directory?: ApprovalDirectory): ApprovalCardHeading | null {
  const action = nativeAction(toolName, input);
  switch (action?.type) {
    case undefined: return null;
    case "chat_stop": return { eyebrow: "Chats", title: "Stop this chat's task?", details: rows(["Chat", action.chat]), note: "This does not approve or answer its pending card." };
    case "chat_delete": return { eyebrow: "Chats", title: "Remove this chat?", details: rows(["Chat", action.chat]), note: "It leaves your chat list and search. Its runtime audit remains." };
    case "connection_remove": return {
      eyebrow: "Workspace",
      title: `Remove a saved ${visibleService(action.integration)} account?`,
      details: rows(["Account", action.name], ["Saved for", action.owner === "org" ? "Everyone in the workspace" : "You"]),
      note: `This does not delete the ${visibleService(action.integration)} account itself.`
    };
    case "member_invite": return { eyebrow: "Workspace", title: "Invite someone?", details: rows(["Email", action.email], ["Role", action.admin ? "Admin" : "Member"]) };
    case "member_remove": return {
      eyebrow: "Workspace",
      title: "Remove a member?",
      details: target(["Member", memberLabel(action.member, directory)]),
      note: "This removes their workspace access, not their account."
    };
    case "invitation_revoke": return { eyebrow: "Workspace", title: "Revoke an invitation?", details: target(["Invitation", invitationLabel(action.invitation, directory)]) };
    case "billing_checkout": return {
      eyebrow: "Billing",
      title: "Prepare a checkout?",
      details: rows(["Amount", `${action.amount} USD`], ["For", action.plan ? "Plan" : "Top-up"]),
      note: "You still complete the payment yourself."
    };
  }
}

/** Rows for a card, leaving out internal ids such as `user_2abc` that mean nothing to a person. */
function rows(...pairs: readonly (readonly [string, string])[]): ApprovalDetail[] {
  return pairs.flatMap(([label, value]) => INTERNAL_ID.test(value) ? [] : approvalDetail(label, value) ?? []);
}

/** Rows that name what the action acts on, kept even when the only name is an id. */
function target(...pairs: readonly (readonly [string, string])[]): ApprovalDetail[] {
  return pairs.flatMap(([label, value]) => approvalDetail(label, value) ?? []);
}

const INTERNAL_ID = /^[a-z]{2,12}_[A-Za-z0-9]{16,}$/u;

function visibleAccount(account: string | null): string {
  if (account === null || /^(?:account|member|org|team|user|workspace)_[A-Za-z0-9]+$/u.test(account)) return "";
  return ` as ${account}`;
}

function visibleAction(intent: ApprovalIntent): string {
  // Generic execution wrappers do not describe a concrete provider action.
  // Show their exact tool name instead of turning "exec_mutations" into prose.
  if (intent.tool && /^(?:exec|execute|run)\b/iu.test(intent.action)) {
    return `run the ${intent.tool} tool`;
  }
  const action = intent.action
    .replace(/^query\b/iu, "read")
    .replace(/^list\b/iu, "view");
  const service = intent.service.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  return action.replace(new RegExp(`^(read|view|search)\\s+${service}\\s+`, "iu"), "$1 ");
}

function visibleService(service: string): string {
  return service === service.toLocaleLowerCase()
    ? `${service.slice(0, 1).toLocaleUpperCase()}${service.slice(1)}`
    : service;
}

/**
 * The card's short title. The card names the service and account on the line
 * above, so the title is only the action. Slack and other text channels keep
 * using the full sentence from approvalWording.
 */
export function approvalTitle(intent: ApprovalIntent): ApprovalCardHeading {
  if (intent.kind === "connection") return { eyebrow: visibleService(intent.service), title: "Add to your workspace?" };
  if (intent.kind === "variable_request") {
    return { eyebrow: intent.service, title: `${intent.action.slice(0, 1).toLocaleUpperCase()}${intent.action.slice(1)}?` };
  }
  const action = visibleAction(intent);
  const account = visibleAccount(intent.account).replace(/^ as /u, "");
  return {
    eyebrow: [visibleService(intent.service), account].filter((part) => part !== "").join(" \u00b7 "),
    title: `${action.slice(0, 1).toLocaleUpperCase()}${action.slice(1)}?`
  };
}

export function approvalWording(intent: ApprovalIntent): string {
  const service = visibleService(intent.service);
  if (intent.kind === "connection") return `Add ${service} to your workspace?`;
  if (intent.kind === "variable_request") return `Allow Puffle to ${intent.action}?`;
  return `Allow Puffle to ${visibleAction(intent)} in ${service}${visibleAccount(intent.account)}?`;
}

/** A compact record of the answer after the person has acted on the card. */
export function approvalOutcomeWording(intent: ApprovalIntent, approved: boolean): string {
  const service = visibleService(intent.service);
  if (intent.kind === "connection") {
    return approved
      ? `Approved: add ${service} to your workspace.`
      : `Not approved: add ${service} to your workspace.`;
  }
  if (intent.kind === "variable_request") return `${approved ? "Approved" : "Not approved"}: ${intent.action}.`;
  const account = visibleAccount(intent.account);
  const outcome = approved ? "Approved" : "Not approved";
  return `${outcome}: ${visibleAction(intent)} in ${service}${account}.`;
}

/**
 * What is asked when the pause is real but which call it is on did not come
 * back. It still has to be a question a person can answer, and it still must
 * not name the machinery: the alternative is the tool's own name, which tells
 * the reader about a thing they were never meant to see.
 */
export const APPROVAL_WORDING_UNKNOWN = "Let Puffle go ahead with this in one of your connected services?";
