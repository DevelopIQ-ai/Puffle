/**
 * A tool call, said in the words a reader of the chat would use.
 *
 * The transcript shows what Puffle is doing, not the call it is doing it with:
 * prose per call with a shell command or a short detail, never raw results.
 * The names here are the tools in `agent/tools/`, and anything else, including a tool eve or a
 * connection contributed, still gets a line rather than nothing.
 */

import { browserActivityText } from "../../../agent/lib/browser-activity.ts";
import { BROWSER_SIGN_IN_REQUIRED_MESSAGE } from "../../../agent/lib/browser-auth.ts";
import { connectionDiscoveryStep } from "../../../agent/lib/connection-card-display.ts";
import { redactPrompt } from "../../../agent/lib/posthog-prompt-redaction.ts";
import { executorActivity, isSubagentTool, toolActivityInput } from "../../../agent/lib/tool-activity.ts";
import { stripModelCitationTokens } from "./channel-message";

export { isSubagentTool } from "../../../agent/lib/tool-activity.ts";

const PHRASES: Record<string, string> = {
  web_search: "Searching the web",
  web_fetch: "Reading a web page",
  outbound: "Sending a message",
  run: "Using its connected services",
  skill: "Reading one of this workspace's skills",
  eve__skill: "Reading a skill",
  eve__task_wait: "Waiting for its sub-agents",
  eve__task_cancel: "Stopping a sub-agent",
  // Names from chats recorded before eve 0.76.
  load_skill: "Reading a skill",
  "eve:load-skill": "Reading a skill",
  read_file: "Reading a file",
  write_file: "Writing a file",
  edit_file: "Editing a file",
  list_files: "Looking through files",
  glob: "Looking for files",
  grep: "Searching through files",
  todo: "Updating its to-do list",
  workflow: "Running a workflow",
  ask_question: "Asking a question",
  show_image: "Showing an image",
  sleep: "Waiting a moment",
  drives: "Looking through its files",
  restore_file: "Restoring a file it delivered earlier",
  inbox: "Checking its inbox",
  // legacy names, kept for older transcripts
  workspace_skill: "Reading one of this workspace's skills",
  model_account_status: "Checking the Codex connection",
  model_account_connect: "Connecting a Codex account",
  save_memory: "Writing to its memory",
  search_memory: "Searching its memory",
  read_memory: "Reading its memory",
  update_working_memory: "Updating its working list",
  settings: "Reading its settings",
  system_info: "Reading its system information",
  deliver_message: "Sending a message",
  slack_post: "Sending a message",
  email_send: "Sending a message",
  memory_get: "Reading its memory",
  memory_note: "Writing to its memory",
  memory_search: "Searching its memory"
};

const MEMORY_PHRASES: Record<string, string> = {
  tree: "Looking through its memory",
  read: "Reading its memory",
  write: "Writing to its memory",
  search: "Searching its memory"
};

const WORKSPACE_PHRASES: Record<string, string> = {
  info: "Reading its system information",
  settings: "Reading its settings",
  connection_permission: "Changing a plugin permission",
  slack_members: "Looking up Slack members",
  destination_resources: "Listing delivery destinations",
  secret_request: "Asking for a private value"
};

/** Connection steps name the service when the call or its result says which. */
const CONNECTION_PHRASES: Record<string, [string, string]> = {
  connection_connect: ["Connecting", "Connecting a service"],
  connection_verify: ["Checking the connection to", "Checking a connection"],
  "connection_recovery:status": ["Checking the connection to", "Checking a connection"],
  "connection_recovery:discover": ["Looking for a way to connect", "Looking for a way to connect"],
  "connection_recovery:route_check": ["Checking a way to connect", "Checking a way to connect"],
  "connection_recovery:browser": ["Opening the website for", "Opening a website to connect"],
  "connection_recovery:browser_wait": ["Waiting for sign-in to", "Waiting for website sign-in"]
};

function workspacePhrase(input: unknown, output: unknown): string {
  const action = text(input, "action") ?? "";
  const connection = CONNECTION_PHRASES[action === "connection_recovery" ? `${action}:${text(input, "mode") ?? ""}` : action];
  if (connection === undefined) return WORKSPACE_PHRASES[action] ?? "Reading its workspace";
  const service = [text(output, "service"), text(input, "integration")].find(slug => slug !== undefined && /^[a-z0-9][a-z0-9_-]{0,63}$/u.test(slug));
  return service === undefined ? connection[1] : `${connection[0]} ${service}`;
}

const CODEX_PHRASES: Record<string, string> = {
  connect: "Connecting a Codex account",
  status: "Checking the Codex connection"
};

const AUTOMATION_PHRASES: Record<string, string> = {
  activate: "Turning on an agent",
  delete: "Deleting an agent",
  draft: "Drafting an agent",
  get: "Reading an agent",
  list: "Looking through its agents",
  pause: "Pausing an agent",
  resume: "Resuming an agent",
  rotate_webhook: "Rotating an agent's webhook",
  run: "Running an agent",
  run_get: "Reading an agent run",
  runs: "Looking through agent runs"
};

const COMPUTER_PHRASES: Record<string, string> = {
  click: "Clicking",
  double_click: "Double clicking",
  drag: "Dragging",
  key: "Pressing a key",
  move: "Moving the pointer",
  record: "Recording the screen",
  right_click: "Right clicking",
  screenshot: "Looking at the screen",
  scroll: "Scrolling",
  type: "Typing",
  windows: "Looking at the open windows"
};

/**
 * What a call is doing. The action a call was given often matters more than the
 * tool it went through, so `memory`, `workspace`, `automation`, `codex` and
 * `computer` read from their input. A sub-agent call is a hand-off whatever the
 * child is called, and a tool this console has never heard of is named in plain
 * words rather than by its internal identifier.
 */
export function activityLabel(toolName: string, input: unknown, output?: unknown): string {
  const phrase = activityPhrase(toolName, input, output);
  if (toolName === "run" || toolName === "bash" || toolName === "shell" || isSubagentTool(toolName)) return phrase;
  const detail = activityDetail(toolName, input, output);
  return detail ? `${phrase}: ${detail.slice(0, 60)}${detail.length > 60 ? "\u2026" : ""}` : phrase;
}

function activityPhrase(toolName: string, input: unknown, output?: unknown): string {
  if (toolName === "web_search") {
    const action = toolActivityInput(toolName, input, output)?.action;
    return action === "open_page" ? "Reading a web page" : action === "find_in_page" ? "Finding text on a web page" : "Searching the web";
  }
  if (toolName === "bash" || toolName === "shell") {
    const command = activityDetail(toolName, input)?.replace(/\s+/gu, " ");
    const job = text(input, "job");
    if (!command && job) return `Waiting for job ${job.slice(0, 16)}`;
    if (!command) return `Running ${toolName}`;
    return `Running ${toolName}: ${command.slice(0, 60)}${command.length > 60 ? "\u2026" : ""}`;
  }
  if (toolName === "run_skill") return "Executing a skill";
  if (isSubagentTool(toolName)) return "Calling subagent";
  if (toolName === "skill" || toolName === "workspace_skill") {
    return ({ inspect: "Inspecting a skill repository", install: "Installing a workspace skill",
      propose: "Drafting skill setup", configure: "Drafting skill setup", run_repo: "Running an isolated repository", setup_status: "Checking skill setup", prepare: "Preparing a skill runtime",
      execute: "Executing a skill", status: "Checking a skill run", finalize: "Processing skill results",
      create: "Creating a workspace skill" } as Record<string, string>)[text(input, "action") ?? ""]
      ?? "Reading one of this workspace's skills";
  }

  if (toolName === "browser") {
    if (text(input, "action") === "close") return "Closing browser";
    if (text(input, "action") === "sign_in") return text(output, "code") === "browser_unavailable" ? "Sign-in page unavailable"
      : browserActivityText(text(output, "activity")) ?? "Opening the sign-in page";
    if (text(output, "phase") === "preparing") return "Preparing browser";
    return browserActivityText(text(output, "activity")) ?? browserActivityText(text(input, "activity")) ?? "Working in the browser";
  }

  if (toolName === "run") {
    const display = toolActivityInput("run", input);
    if (display?.operation && (display.operation !== "Connected-service code" || executorActivity(output) === undefined)) {
      const command = display.command?.replace(/\s+/gu, " ");
      return `${humanize(display.operation)}${display.service ? ` · ${display.service}` : ""}${command ? `: ${command.slice(0, 80)}${command.length > 80 ? "…" : ""}` : ""}`;
    }
    if (display?.query) return `Finding tools${display.service ? ` in ${display.service}` : ""}: ${display.query.slice(0, 80)}`;
    const activity = executorActivity(output);
    if (activity !== undefined) {
      return activity.action === undefined
        ? `Using ${activity.service}`
        : `Using ${activity.action} in ${activity.service}`;
    }
  }

  const phrase = PHRASES[toolName];
  if (phrase !== undefined) return phrase;

  if (toolName === "computer") {
    return COMPUTER_PHRASES[text(input, "action") ?? ""] ?? "Using its computer";
  }

  if (toolName === "memory") {
    return MEMORY_PHRASES[text(input, "action") ?? ""] ?? "Using its memory";
  }

  if (toolName === "workspace") {
    return workspacePhrase(input, output);
  }

  if (toolName === "codex") {
    return CODEX_PHRASES[text(input, "action") ?? ""] ?? "Checking the Codex connection";
  }

  if (toolName === "agents" || toolName === "automation") {
    return AUTOMATION_PHRASES[text(input, "mode") ?? ""] ?? "Working on an agent";
  }

  // legacy per-action automation tools, kept for older transcripts
  if (toolName.startsWith("automation_")) {
    return AUTOMATION_PHRASES[toolName.slice("automation_".length)] ?? "Working on an agent";
  }

  return `Using ${humanize(toolName)}`;
}

/**
 * An internal tool identifier said as words: `eve:web_fetch` reads as
 * `web fetch`, `codeInterpreter` as `code interpreter`.
 */
export function humanize(toolName: string): string {
  const words = toolName
    .replace(/^eve:/u, "")
    .replace(/([a-z0-9])([A-Z])/gu, "$1 $2")
    .replace(/[_:./-]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim()
    .toLowerCase();
  return words.length === 0 ? "a tool" : words;
}

/**
 * The one thing about a call worth putting beside its label: the query it
 * searched for, the command it ran, the file it opened. Arguments are otherwise
 * left out. Shell commands keep their formatting; other details normalize
 * whitespace and retain their text even when the label only shows a preview.
 */
export function activityDetail(toolName: string, input: unknown, output?: unknown): string | undefined {
  if (toolName === "run") {
    const display = toolActivityInput("run", input);
    return display?.query ?? display?.sql ?? display?.command;
  }
  if (toolName === "bash" || toolName === "shell") return redactPrompt(text(input, "command"))?.text.trim() || undefined;
  return Object.entries(toolActivityInput(toolName, input, output) ?? {}).find(([key]) => key !== "action" && key !== "mode")?.[1];
}

/** A long-running tool's latest safe, human-readable progress snapshot. */
export function activityProgress(toolName: string, output: unknown): string | undefined {
  if (toolName !== "browser" || typeof output !== "object" || output === null) return undefined;
  const value = (output as Record<string, unknown>).lastStepSummary;
  if (typeof value !== "string") return undefined;
  const normalized = stripModelCitationTokens(value).replace(/\s+/gu, " ").trim();
  return normalized.length > 0 && normalized.length <= 240 ? normalized : undefined;
}

/** Browser refusals and uncertain outcomes are ordinary tool results, not thrown errors. */
export function browserActivityStatus(toolName: string, output: unknown, errorText?: string): { label: string; failed: boolean } | undefined {
  if (toolName !== "browser") return undefined;
  // Compact Eve history retains only the message for a failed tool result.
  if (errorText === BROWSER_SIGN_IN_REQUIRED_MESSAGE
    || errorText === "Use the private sign-in card in chat. It asks for the fields this website needs."
    || errorText === "Use the private sign-in card in chat. It asks for email, password or verification code as the website needs them. Do not ask for login details in chat messages or question tools.") {
    return { label: "Waiting for sign-in", failed: false };
  }
  if (typeof output !== "object" || output === null || (output as Record<string, unknown>).ok !== false) return undefined;
  switch (text(output, "code")) {
    case "sign_in_form_not_found": return { label: "Page opened", failed: false };
    case "browser_observation_unavailable": return { label: "Page check unavailable", failed: false };
    case "browser_control_unavailable": return (output as Record<string, unknown>).browserOutcomeUnknown === false
      ? { label: "Input not sent", failed: false } : { label: "Browser operation failed", failed: true };
    case "browser_sign_in_required":
    case "browser_login_removed":
    case "waiting_for_sign_in": return { label: "Waiting for sign-in", failed: false };
    case "connection_discovery_required": return { label: "Browser access needs connection setup", failed: false };
    case "outcome_unknown": return { label: text(output, "reason") === "cancelled" ? "Interrupted; outcome unknown" : "Outcome unknown", failed: true };
    /* Input validation rejected the call before it ran; the tool's
       modelInstruction tells the model how to retry, so this is a
       self-correcting hiccup, not a failed operation. */
    case "invalid_screenshot_target":
    case "sign_in_first":
    case "script_too_large": return { label: "Correcting the browser call", failed: false };
    default: return { label: "Browser operation failed", failed: true };
  }
}

export function skillExecutionActivityStatus(toolName: string, output: unknown): { label: string; failed: boolean } | undefined {
  if (!["skill", "run_skill", "workspace_skill"].includes(toolName) || !output || typeof output !== "object") return undefined;
  const result = output as Record<string, unknown>;
  if (typeof result.runId !== "string" || !/^[a-f0-9]{64}$/u.test(result.runId) || !result.execution) return undefined;
  return result.ok === false ? { label: "Engine failed", failed: true } : undefined;
}

/**
 * How long the turn worked, said in one phrase. Minutes are worth reading as
 * minutes, and a turn whose boundaries carry no usable timestamps says that it
 * worked without inventing a number for how long.
 */
export function workingLabel(seconds: number | undefined): string {
  if (seconds === undefined) return "Working";
  if (seconds < 60) return `Working for ${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return `Working for ${minutes}m ${seconds % 60}s`;
}

export function workedLabel(seconds: number | undefined): string {
  if (seconds === undefined) return "Worked on this";
  if (seconds < 60) return `Worked for ${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return rest === 0 ? `Worked for ${minutes}m` : `Worked for ${minutes}m ${rest}s`;
}

/** A string field of a call's input, if the input is an object that has one. */
function text(input: unknown, key: string): string | undefined {
  if (typeof input !== "object" || input === null) return undefined;
  const value = (input as Record<string, unknown>)[key];
  return typeof value === "string" ? value : undefined;
}

/** A connection step Puffle continues from on its own, shown settled rather than failed. */
export function connectionActivityStatus(toolName: string, output: unknown): { label: string; failed: boolean } | undefined {
  if (toolName !== "workspace") return undefined;
  const step = connectionDiscoveryStep(output);
  return step === undefined ? undefined : { label: step.label, failed: false };
}

/** Display statuses only, never a provider's raw error or response body. */
const RUN_FAILURE_OUTCOME: Readonly<Record<string, string>> = {
  not_started: "nothing was sent",
  side_effect_free: "nothing was changed",
  outcome_unknown: "outcome unknown"
};

/**
 * Why a run call failed, from the live result (`actionFailure`) or the stored
 * display (`failure`): the owner-fixable code in words, then whether anything
 * reached the service. Only fixed runtime vocabulary is read.
 */
function runFailureReason(value: Record<string, unknown>): string | undefined {
  const live = typeof value.actionFailure === "object" && value.actionFailure !== null ? value.actionFailure as Record<string, unknown> : undefined;
  const stored = typeof value.failure === "object" && value.failure !== null ? value.failure as Record<string, unknown> : undefined;
  const runtime = typeof value.failure === "object" && value.failure !== null ? (value.failure as Record<string, unknown>).code : undefined;
  const rawCode = live?.dependencyFailureCode ?? stored?.code ?? (runtime === "outcome_unknown" ? undefined : runtime);
  const code = typeof rawCode === "string" && /^[a-z][a-z0-9_]{0,63}$/u.test(rawCode) ? rawCode.replace(/_/gu, " ") : undefined;
  const rawOutcome = live?.outcome ?? stored?.outcome;
  const outcome = typeof rawOutcome === "string" ? RUN_FAILURE_OUTCOME[rawOutcome] : undefined;
  const reason = [code, outcome].filter(Boolean).join("; ");
  return reason === "" ? undefined : reason;
}

export function pluginActivityStatus(toolName: string, output: unknown): { label: string; failed: boolean } | undefined {
  if (toolName !== "run" || typeof output !== "object" || output === null) return undefined;
  const value = output as Record<string, unknown>;
  const result = typeof value.result === "object" && value.result !== null
    ? value.result as Record<string, unknown> : undefined;
  if (value.failed === true || value.ok === false || result?.ok === false) {
    const reason = runFailureReason(value);
    return { label: reason === undefined ? "Operation failed" : `Operation failed: ${reason}`, failed: true };
  }
  if (value.parked === true) return { label: "Needs approval", failed: false };
  return undefined;
}
