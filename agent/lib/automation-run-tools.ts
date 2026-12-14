import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";

/*
 * An unattended agent run resends every tool definition on every model step,
 * and the largest ones describe work only a person in the conversation can
 * do: creating or changing agents, connecting accounts, requesting secrets,
 * changing tool rules. Those modes already refuse an unattended caller, so
 * the run is shown only the modes it may use. The tools' own input schemas
 * still validate every call, so this changes what the model reads, never
 * what the runtime accepts.
 */

/** Tools that act only on a person's chat: its goal, their Codex account, or media they uploaded. */
const CONVERSATION_ONLY_TOOLS = new Set(["goal", "codex", "chat_image", "chat_video"]);

const UNATTENDED_MODES: Readonly<Record<string, { key: "mode" | "action"; keep: ReadonlySet<string>; description: string }>> = {
  agents: {
    key: "mode",
    keep: new Set(["refine_instructions"]),
    description: "During this run, `refine_instructions` replaces this agent's own future standing instructions after it learns a durable improvement; it cannot change triggers, destinations, ownership, model or enabled state. An unattended run cannot create, change, inspect, recover or delete agents; those need a person in the conversation, so report what should change instead."
  },
  skill: {
    key: "action",
    keep: new Set(["load", "inspect", "status", "finalize", "prepare"]),
    description: "Load one of this workspace's skills by the name the Workspace skills block lists: intent execute when this run uses an executable skill for its task (then run it with `run_skill`), intent inspect to read it. When a loaded skill points to its full procedure at a pinned source, read the sections you need with `inspect`, its url, path and offset, following nextOffset. `status` with a full runId reads a skill run's receipt; when that run's saved workflow declares result-processing steps, complete them and call `finalize` with evidence and retained output excerpts. `prepare` readies a supported built-in executable skill on this run's computer. Each loaded body counts toward the session's loaded-skill budget, so load only what the task needs. An unattended run cannot install, propose, configure, create or delete skills; those need a person in the conversation."
  },
  drives: {
    key: "action",
    keep: new Set(["list", "files", "read", "link", "write", "delete_file", "members"]),
    description: "Drives: files that belong to a person or a group, with permissions; memory is what you have learnt, a drive is where files live. `list` shows the drives this run can reach, `files`, `read` (text up to a megabyte), `link` (a fifteen-minute download url to fetch in the sandbox), `write` and `delete_file` work inside one drive by id, and writing needs edit access; `members` shows who a drive reaches. An unattended run cannot create a drive or change who can reach one."
  },
  workspace: {
    key: "action",
    keep: new Set(["info", "settings", "connection_recovery", "slack_members"]),
    description: "Read this workspace: `info` with a section (tools, agents, channels, integrations, models, skills, instructions, computer, limits, billing, organization, or overview) for facts the capabilities block marks unknown or does not cover; `settings` for the model, saved instructions, skills, connection accounts and computer this run uses; `connection_recovery` with mode status to read live connected accounts before declaring a service unavailable, or discover and route_check for one focused discovery pass; `slack_members` to search Slack users and roles. An unattended run cannot connect an account, request a secret, verify a connection or change a tool rule. When one is needed, fail the run with the missing connection or input as its blocker."
  }
};

type CallTool = NonNullable<LanguageModelV4CallOptions["tools"]>[number];
type FunctionTool = Extract<CallTool, { type: "function" }>;

function narrowedSchema(schema: FunctionTool["inputSchema"], key: string, keep: ReadonlySet<string>): FunctionTool["inputSchema"] | null {
  const union = schema as { oneOf?: unknown[]; anyOf?: unknown[] };
  const field = Array.isArray(union.oneOf) ? "oneOf" : Array.isArray(union.anyOf) ? "anyOf" : null;
  if (field === null) return null;
  const branches = union[field]!;
  const kept = branches.filter(branch => {
    const value = (branch as { properties?: Record<string, { const?: unknown }> })?.properties?.[key]?.const;
    return typeof value === "string" && keep.has(value);
  });
  // An unrecognised shape keeps the whole tool rather than guessing.
  if (kept.length === 0 || kept.length === branches.length) return null;
  return { ...schema, [field]: kept } as FunctionTool["inputSchema"];
}

/*
 * Heavy tools most agents never call, resent on every model step (measured on
 * Preview: about 47K of a quiet check's 90K characters of tool definitions).
 * An agent whose last three or more runs in its history never called one, and
 * whose standing instructions do not name what it is for, is not shown it.
 * Quiet runs do not prove a later one will not need it, so the run is told
 * which tools are not loaded, and asking `workspace` for its tools loads
 * every tool for the rest of the run. A new agent, or one whose history no
 * longer shows three runs, sees them all. Skill tools stay while the workspace
 * has skills installed, since the prompt points the run at them.
 */
const OPTIONAL_TOOLS: ReadonlyArray<{ tools: readonly string[]; named: RegExp; keptBy?: "workspaceSkills" }> = [
  { tools: ["browser", "computer"], named: /\b(browser|website|web\s?site|web page|log\s?in|sign\s?in|click|portal|screenshot|desktop|computer|form)s?\b/iu },
  { tools: ["drives"], named: /\bdrives?\b/iu },
  { tools: ["skill", "run_skill"], named: /\b(skills?|procedures?|playbooks?|runbooks?)\b/iu, keptBy: "workspaceSkills" },
  { tools: ["outbound"], named: /\b(dm|direct message|outbound|also (post|send|message))\b/iu },
  { tools: ["agent", "eve__task_wait", "eve__task_cancel"], named: /\b(sub-?agents?|delegate|in parallel)\b/iu },
  { tools: ["workflow"], named: /\bworkflows?\b/iu },
  { tools: ["todo"], named: /\b(todo|to-do|checklist)\b/iu }
];
const RUNS_BEFORE_TRIMMING = 3;

/** The optional tools this run leaves out, given its agent's earlier runs, standing instructions and workspace. */
export function unusedOptionalTools(earlier: { runs: number; tools: ReadonlySet<string> }, instructions: string,
  workspace: { skills: boolean; toolsRequested: boolean } = { skills: false, toolsRequested: false }): Set<string> {
  const hidden = new Set<string>();
  if (earlier.runs < RUNS_BEFORE_TRIMMING || workspace.toolsRequested) return hidden;
  for (const group of OPTIONAL_TOOLS) {
    if (group.keptBy === "workspaceSkills" && workspace.skills) continue;
    if (group.named.test(instructions) || group.tools.some(name => earlier.tools.has(name))) continue;
    for (const name of group.tools) hidden.add(name);
  }
  return hidden;
}

/** How the run is told what was left out and how to get it back. */
export function hiddenToolsNote(hidden: ReadonlySet<string>, present: ReadonlySet<string>): string {
  const names = [...hidden].filter(name => present.has(name));
  return names.length === 0 ? "" : ` Not loaded for this run because this agent's recent runs never used them: ${names.join(", ")}. If the task needs one, call this tool with action info and section tools first; every tool is then available for the rest of the run.`;
}

/** The tool list an unattended agent run is shown. Chats and named invocations keep the full list. */
export function unattendedRunTools(params: LanguageModelV4CallOptions, hidden: ReadonlySet<string> = new Set()): LanguageModelV4CallOptions {
  if (!params.tools?.length) return params;
  const present = new Set(params.tools.map(tool => tool.name));
  const tools = params.tools.flatMap((tool): CallTool[] => {
    if (tool.type !== "function") return [tool];
    if (CONVERSATION_ONLY_TOOLS.has(tool.name) || hidden.has(tool.name)) return [];
    const modes = UNATTENDED_MODES[tool.name];
    const note = tool.name === "workspace" ? hiddenToolsNote(hidden, present) : "";
    if (modes === undefined) return [note ? { ...tool, description: `${tool.description ?? ""}${note}` } : tool];
    const inputSchema = narrowedSchema(tool.inputSchema, modes.key, modes.keep);
    return inputSchema === null ? [note ? { ...tool, description: `${tool.description ?? ""}${note}` } : tool]
      : [{ ...tool, description: `${modes.description}${note}`, inputSchema }];
  });
  return { ...params, tools };
}

/*
 * identity.md marks the guidance that only applies with a person in the
 * conversation (authoring agents, connecting accounts, registering
 * connectors) between these comments. An unattended run cannot do any of it,
 * and the text is resent on every model step, so the run's system prompt
 * omits those spans. The run contract in instructions/automation.ts governs
 * what the run does instead.
 */
const PERSON_ONLY_SPAN = /<!-- unattended-run:omit -->[\s\S]*?<!-- \/unattended-run:omit -->\n?/gu;

/** The system prompt an unattended agent run is shown. */
export function unattendedRunPrompt(params: LanguageModelV4CallOptions): LanguageModelV4CallOptions {
  let changed = false;
  const prompt = params.prompt.map(message => {
    if (message.role !== "system" || !message.content.includes("<!-- unattended-run:omit -->")) return message;
    changed = true;
    return { ...message, content: message.content.replace(PERSON_ONLY_SPAN, "") };
  });
  return changed ? { ...params, prompt } : params;
}
