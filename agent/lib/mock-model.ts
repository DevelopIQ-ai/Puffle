import { mockModel } from "eve/evals";
import type { LanguageModel } from "ai";
import { stripAutomationRunPreamble } from "./automation-message.ts";

/**
 * Deterministic scripted model for harness tests (PUFFLE_MOCK_MODEL=1).
 * A user message of the form `script:{"nonce":"n1","steps":[{"tool":...,
 * "input":{...}}, ...]}` makes the model call each step's tool in order, one
 * per model step, then reply `done <nonce> <count>`. Call ids are prefixed
 * with the nonce so a multi-turn session can tell its own results apart.
 * `requiresSystemText` makes a script refuse to run without that instruction.
 * Any other message echoes.
 * JSON prompts wrapping a task script can return its explicit structuredOutput
 * fixture. Prose never silently becomes a successful readiness response.
 */
interface Script {
  nonce: string;
  requiresSystemText?: string;
  structuredOutput?: unknown;
  steps: ({ tool: string; input: unknown } | { tools: { tool: string; input: unknown }[] })[];
}

function scriptFromUserMessage(message: string): string {
  message = stripAutomationRunPreamble(message);
  if (message.startsWith("<tenant_action>\n")) {
    const end = message.indexOf("\n</tenant_action>");
    if (end !== -1) message = message.slice("<tenant_action>\n".length, end);
  }
  const marker = message.indexOf("\n\n<puffle-image ");
  return marker === -1 ? message : message.slice(0, marker);
}

export function harnessMockModel(): LanguageModel {
  return mockModel((request) => {
    let message = scriptFromUserMessage(request.lastUserMessage ?? "");
    let structuredOutput: unknown;
    try {
      const task = (JSON.parse(message) as { task?: unknown }).task;
      if (typeof task === "string" && task.startsWith("script:")) {
        const fixture = JSON.parse(scriptFromUserMessage(task).slice("script:".length)) as Script;
        if (fixture.structuredOutput !== undefined) {
          structuredOutput = fixture.structuredOutput;
          message = task;
        }
      }
    } catch { /* Non-JSON messages retain the scripted chat behavior. */ }
    if (!message.startsWith("script:")) return `echo: ${message}`;
    let script: Script;
    try {
      script = JSON.parse(scriptFromUserMessage(message).slice("script:".length)) as Script;
    } catch {
      return "bad script";
    }
    const requiredSystemText = script.requiresSystemText;
    if (requiredSystemText !== undefined && !request.messages.some(
      ({ role, text }) => role === "system" && text.includes(requiredSystemText)
    )) return `missing system text ${script.nonce}`;
    if (structuredOutput !== undefined) return JSON.stringify(structuredOutput);
    const results = new Set(request.toolResults.map((result) => result.id));
    let completed = 0;
    let next: {
      readonly index: number;
      readonly tools: readonly { readonly index: number; readonly tool: { tool: string; input: unknown } }[];
    } | undefined;
    for (const [index, step] of script.steps.entries()) {
      const tools = "tools" in step ? step.tools : [step];
      const ids = tools.map((_, toolIndex) => tools.length === 1
        ? `${script.nonce}-${index}`
        : `${script.nonce}-${index}-${toolIndex}`);
      const missing = tools.flatMap((tool, toolIndex) =>
        results.has(ids[toolIndex]!) ? [] : [{ index: toolIndex, tool }]
      );
      completed += tools.length - missing.length;
      if (missing.length > 0) {
        next = { index, tools: missing };
        break;
      }
    }
    if (next === undefined) return `done ${script.nonce} ${completed}`;
    const batched = "tools" in script.steps[next.index]!;
    return {
      toolCalls: next.tools.map(({ index, tool }) => ({
        name: tool.tool,
        input: tool.input ?? {},
        id: batched ? `${script.nonce}-${next.index}-${index}` : `${script.nonce}-${next.index}`
      }))
    };
  });
}
