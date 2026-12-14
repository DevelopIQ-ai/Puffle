import { stripModelCitationTokens } from "./model-citation-marks.ts";
import { redactPrompt } from "./posthog-prompt-redaction.ts";

type RecordedToolResult = {
  readonly exitCode?: number;
  readonly running?: boolean;
  readonly timedOut?: boolean;
} | {
  readonly ok: true;
  readonly op: "push";
  readonly repository: string;
  readonly branch: string;
  readonly commit: string;
};

export function recordedToolResult(toolName: string | undefined, value: unknown): RecordedToolResult | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const output = value as Record<string, unknown>;
  if (toolName === "bash" || toolName === "shell") {
    const result = {
      ...(typeof output.exitCode === "number" && Number.isInteger(output.exitCode) && output.exitCode >= 0 && output.exitCode <= 255 ? { exitCode: output.exitCode } : {}),
      ...(typeof output.running === "boolean" ? { running: output.running } : {}),
      ...(typeof output.timedOut === "boolean" ? { timedOut: output.timedOut } : {})
    };
    return Object.keys(result).length > 0 ? result : undefined;
  }
  if (toolName === "run" && output.ok === true && output.failed !== true && output.parked !== true && output.op === "push"
    && typeof output.repository === "string" && /^[A-Za-z0-9._-]{1,100}\/[A-Za-z0-9._-]{1,100}$/u.test(output.repository)
    && typeof output.branch === "string" && /^[A-Za-z0-9._/-]{1,256}$/u.test(output.branch)
    && typeof output.commit === "string" && /^[a-f0-9]{40}$/u.test(output.commit)
    && redactPrompt(output.branch)?.text === output.branch
    && redactPrompt(output.repository)?.text === output.repository) {
    return { ok: true, op: "push", repository: output.repository, branch: output.branch, commit: output.commit };
  }
  return undefined;
}

export function isSubagentTool(toolName: string): boolean {
  return toolName.startsWith("eve:subagent:") || toolName === "agent" || toolName === "subagent";
}

/** The action selectors and one redacted argument the activity UI displays. */
export function toolActivityInput(toolName: string | undefined, value: unknown, output?: unknown): Record<string, string> | undefined {
  if (!toolName || ["bash", "shell", "browser"].includes(toolName)) return undefined;
  let input = typeof value === "object" && value !== null ? value as Record<string, unknown> : {};
  // OpenAI's provider-managed search has empty input and reports its work in the result.
  const action = typeof output === "object" && output !== null ? (output as Record<string, unknown>).action : undefined;
  if (toolName === "web_search" && typeof action === "object" && action !== null) {
    const search = action as Record<string, unknown>;
    if (search.type === "search") {
      const queries = [search.query, ...(Array.isArray(search.queries) ? search.queries : [])]
        .filter((query): query is string => typeof query === "string" && query.trim().length > 0);
      input = { ...input, action: "search", query: [...new Set(queries)].join("; ") || input.query };
    } else if (search.type === "openPage") {
      input = { ...input, action: "open_page", url: search.url };
    } else if (search.type === "findInPage") {
      input = { ...input, action: "find_in_page", query: [search.pattern, search.url].filter(value => typeof value === "string" && value.trim()).join(" in ") };
    }
  }
  if (toolName === "run") return runActivityInput(input);
  const display: Record<string, string> = {};
  for (const key of ["action", "mode"]) {
    const selector = input[key];
    if (typeof selector === "string" && /^[a-z][a-z0-9_]{0,79}$/u.test(selector)) display[key] = selector;
  }
  const subagent = isSubagentTool(toolName);
  const keys = subagent ? ["task", "prompt", "instructions", "message", "input", "query", "goal"]
    : toolName === "computer" ? [] : ["query", "command", "path", "file", "url", "slug", "name", "title"];
  for (const key of keys) {
    const detail = stripModelCitationTokens(redactPrompt(input[key])?.text ?? "").replace(/\s+/gu, " ").trim();
    if (!detail) continue;
    display[key] = subagent && detail.length > 96 ? `${detail.slice(0, 95).trimEnd()}\u2026` : detail;
    break;
  }
  return Object.keys(display).length === 0 ? undefined : display;
}

/** The executor-owned, bounded description the run tool may safely project. */
export function executorActivity(output: unknown): { service: string; action?: string } | undefined {
  if (typeof output !== "object" || output === null) return undefined;
  const activity = (output as Record<string, unknown>).activity;
  if (typeof activity !== "object" || activity === null) return undefined;
  const service = activityText((activity as Record<string, unknown>).service);
  if (service === undefined) return undefined;
  const action = activityText((activity as Record<string, unknown>).action);
  return action === undefined ? { service } : { service, action };
}

function activityText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.replace(/\s+/gu, " ").trim();
  return text.length > 0 && text.length <= 80 && /^[A-Za-z0-9][A-Za-z0-9 .'-]*$/u.test(text) ? text : undefined;
}

/** Connector-independent display projection. Never include arbitrary arguments or results. */
function runActivityInput(input: Record<string, unknown>): Record<string, string> | undefined {
  const display: Record<string, string> = {};
  const safe = (value: unknown, limit = 12_000) => {
    if (typeof value !== "string") return undefined;
    const text = stripModelCitationTokens(redactPrompt(value.replace(/(--?(?:api[-_]?key|token|password|secret|authorization|cookie))\s+("[^"\n]*"|'[^'\n]*'|[^\s]+)/giu, "$1 [REDACTED]"))?.text ?? "").trim();
    return text ? text.slice(0, limit) + (text.length > limit ? "\n… (truncated)" : "") : undefined;
  };
  const identifier = (value: unknown) => typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_. -]{0,255}$/u.test(value) ? value : undefined;
  const used: string[] = [];
  const operation = (value: Record<string, unknown>) => {
    const service = identifier(value.connection)?.split(".")[0] ?? identifier(value.integration);
    const tool = identifier(value.tool);
    if (service) display.service = service;
    if (tool) display.operation = tool;
    // A call with arguments reached the provider; a schema lookup does not.
    const connection = identifier(value.connection);
    if (connection?.includes(".") && typeof value.arguments === "object" && value.arguments !== null) used.push(connection);
    const args = typeof value.arguments === "object" && value.arguments !== null ? value.arguments as Record<string, unknown> : {};
    // Only command/query fields are displayable. Headers, bodies, context and other
    // free-form arguments stay private. Redact before bounding to avoid cut secrets.
    for (const key of ["query", "sql", "command"]) {
      const detail = safe(args[key]);
      if (detail) { display[key] = detail; break; }
    }
  };
  operation(input);
  const git = typeof input.git === "object" && input.git !== null ? input.git as Record<string, unknown> : undefined;
  if (git && (git.op === "clone" || git.op === "push") && typeof git.repository === "string" && /^[A-Za-z0-9._-]{1,100}\/[A-Za-z0-9._-]{1,100}$/u.test(git.repository)) {
    display.service = "github";
    display.operation = `git ${git.op}`;
    const repository = safe(git.repository);
    if (repository) display.command = repository;
  }
  if (typeof input.code === "string") display.operation = "Connected-service code";
  // Preserve this allowlisted projection when compact history projects it again.
  for (const key of ["service", "operation"]) {
    const value = identifier(input[key]);
    if (value) display[key] = value;
  }
  for (const key of ["query", "sql", "command"]) {
    const value = safe(input[key]);
    if (value) display[key] = value;
  }
  if (Array.isArray(input.operations)) {
    display.operation = `Batch of ${input.operations.length} reads`;
    const lines = input.operations.slice(0, 20).map(value => {
      if (typeof value !== "object" || value === null) return "Operation";
      const item = value as Record<string, unknown>;
      const op = runActivityInput({ connection: item.connection, tool: item.tool, arguments: item.arguments });
      if (op?.connections) used.push(op.connections);
      return [op?.service, op?.operation, op?.query ?? op?.sql ?? op?.command].filter(Boolean).join(" · ");
    });
    display.command = lines.join("\n").slice(0, 12_000);
  }
  if (typeof input.connections === "string" && /^[a-zA-Z0-9_.:-]{1,256}(?:,[a-zA-Z0-9_.:-]{1,256}){0,19}$/u.test(input.connections)) display.connections = input.connections;
  else if (used.length > 0 && typeof input.code !== "string") display.connections = [...new Set(used)].join(",");
  return Object.keys(display).length ? display : undefined;
}
