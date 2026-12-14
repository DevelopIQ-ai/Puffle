import { createHash } from "node:crypto";
import { containsSensitiveMaterial, redactSensitiveText } from "@puffle/memory";
import type { SkillExecutionInput } from "./skill-run-contract.ts";
import type { SkillSetupConfiguration } from "./skill-setup-contract.ts";
import type { SkillBrokerRequest } from "./skill-broker.ts";

export interface SkillBrokerEvidence {
  id: number; kind: string; host?: string; binding?: string; status: number; code?: string;
}

/** Keep queries, bodies, credentials and response content out of request diagnostics. */
export function skillBrokerEvidence(request: SkillBrokerRequest, answer: unknown): SkillBrokerEvidence {
  const response = answer && typeof answer === "object" ? answer as Record<string, unknown> : {};
  const body = response.body && typeof response.body === "object" ? response.body as Record<string, unknown> : {};
  let host: string | undefined;
  try { host = new URL(request.url!).hostname; } catch { /* Operations have no URL. */ }
  const code = typeof body.error === "string" && /^[a-z][a-z0-9_]{0,79}$/u.test(body.error) ? body.error : undefined;
  return { id: request.id, kind: request.kind, status: Number(response.status) || 0,
    ...(host ? { host } : {}), ...(request.binding && /^[a-z][a-z0-9_-]{0,63}$/u.test(request.binding) ? { binding: request.binding } : {}),
    ...(code ? { code } : {}) };
}

export interface SkillContractMatch { commandId: string; parameters: Record<string, string>; }

/** Self-description probes of a documented entrypoint are the configure-time
 * discovery path: argv is a template's leading literals plus help/version
 * flags only, so a diagnostic can never launch an invented invocation. */
const HELP_PROBE_ELEMENTS = new Set(["--help", "-h", "help", "--version", "version"]);

function leadingLiterals(argv: readonly string[]): string[] {
  const literals: string[] = [];
  for (const element of argv) {
    if (/^<[a-z][a-z0-9_]{0,31}>$/u.test(element)) break;
    literals.push(element);
  }
  return literals;
}

function isHelpProbe(argv: readonly string[], commands: readonly { argv: string[] }[]): boolean {
  return commands.some(command => {
    const literals = leadingLiterals(command.argv);
    for (let prefix = literals.length; prefix >= 1; prefix -= 1) {
      if (argv.length <= prefix || !literals.slice(0, prefix).every((element, index) => element === argv[index])) continue;
      return argv.slice(prefix).every(element => HELP_PROBE_ELEMENTS.has(element));
    }
    return false;
  });
}

/** Before a contract exists there is no template to bind to, so a discovery
 * probe is limited to literal elements ending in a help or version flag:
 * interpreter plus entrypoint, never option flags or inline code. */
export function isBareHelpProbe(argv: readonly string[]): boolean {
  return argv.length >= 2
    && HELP_PROBE_ELEMENTS.has(argv[argv.length - 1]!)
    && argv.slice(0, -1).every(element => element.length > 0 && !element.startsWith("-"));
}

/** The saved execution contract is an allowlist: argv must fit one command
 * template (<name> slots take parameter values, every other element literal),
 * and setup argv, data files and public hosts must stay inside it. A declared
 * fileParameter slot must name a relative path the run actually supplies in
 * files[], inside the contract's allowed paths. A diagnostic may instead
 * probe a documented entrypoint's help output. */
export function matchSkillContract(input: SkillExecutionInput,
  configuration?: SkillSetupConfiguration | null):
  { ok: true; match: SkillContractMatch | null } | { ok: false; part: "command" | "setup" | "files" | "hosts"; detail: string } {
  const contract = configuration?.execution;
  if (!contract) return { ok: true, match: null };
  let match: SkillContractMatch | null = null;
  let matchedIndex = -1;
  contract.commands.forEach((command, commandIndex) => {
    if (match) return;
    if (/^<[a-z][a-z0-9_]{0,31}>$/u.test(command.argv[0]!)) return;
    if (command.argv.length !== input.command.length) return;
    const parameters: Record<string, string> = {};
    let fits = true;
    for (let index = 0; index < command.argv.length; index += 1) {
      const slot = /^<([a-z][a-z0-9_]{0,31})>$/u.exec(command.argv[index]!);
      if (slot && command.parameters.includes(slot[1]!)) parameters[slot[1]!] = input.command[index]!;
      else if (command.argv[index] !== input.command[index]) { fits = false; break; }
    }
    if (fits) { match = { commandId: command.id, parameters }; matchedIndex = commandIndex; }
  });
  const probe = !match && input.purpose === "diagnostic" && isHelpProbe(input.command, contract.commands);
  if (!match && !probe) {
    return { ok: false, part: "command", detail: input.purpose === "diagnostic"
      ? "No saved command template matches the requested argv. A diagnostic may match a template, or probe a documented entrypoint with only --help, -h, help, --version or version after its literal prefix."
      : "No saved command template in the pinned execution contract matches the requested argv. Only declared <parameter> slots may differ." };
  }
  if (match) {
    // Bind the file checks to the template the argv actually matched, so
    // setups saved with a duplicated command id cannot swap a stricter
    // template for a laxer one after the fact.
    const template = contract.commands[matchedIndex]!;
    for (const name of template.fileParameters) {
      for (const [position, element] of template.argv.entries()) {
        if (element !== `<${name}>`) continue;
        const path = input.command[position] ?? "";
        const relative = path.length > 0 && !/^(?:\/|[A-Za-z]:)/u.test(path) && path.split("/").every(part => part && part !== "." && part !== "..");
        const allowed = relative && contract.files.some(saved => saved.endsWith("/") ? path.startsWith(saved) : path === saved);
        const supplied = input.files.some(file => file.path === path);
        if (!allowed || !supplied) {
          return { ok: false, part: "files", detail: `File parameter <${name}> must name a relative path supplied in this run's files and allowed by the contract's file list${!relative || allowed ? "" : ` ("${path}" is outside the allowed paths)`}${supplied ? "" : ` ("${path}" was not supplied)`}.` };
        }
      }
    }
  }
  const savedSetup = contract.setup.map(argv => JSON.stringify(argv));
  const foreignSetup = input.setup.find(argv => !savedSetup.includes(JSON.stringify(argv)));
  if (foreignSetup) return { ok: false, part: "setup", detail: `Dependency setup step ${JSON.stringify(foreignSetup)} is not in the saved execution contract.` };
  const foreignFile = input.files.find(file => !contract.files.some(path => path.endsWith("/") ? file.path.startsWith(path) : file.path === path));
  if (foreignFile) return { ok: false, part: "files", detail: `Data file "${foreignFile.path}" is not one of the saved contract's allowed relative paths.` };
  const replacement = input.files.find(file => contract.adapters.some(adapter => adapter.path === file.path));
  if (replacement) return { ok: false, part: "files", detail: `Installed adapter "${replacement.path}" cannot be replaced by task input.` };
  const foreignHost = input.publicHosts.find(host => !contract.hosts.includes(host));
  if (foreignHost) return { ok: false, part: "hosts", detail: `Public host "${foreignHost}" is not in the saved execution contract.` };
  return { ok: true, match };
}

export function skillExecutionRequest(input: SkillExecutionInput, configuration?: SkillSetupConfiguration | null,
  contract?: SkillContractMatch | null) {
  return {
    name: input.name, runtime: input.runtime, purpose: input.purpose,
    command: input.command, setup: input.setup, publicHosts: input.publicHosts,
    hostCapabilities: configuration?.execution?.hostCapabilities ?? [],
    adapters: configuration?.execution?.adapters.map(adapter => ({ path: adapter.path, sha256: createHash("sha256").update(adapter.text).digest("hex") })) ?? [],
    ...(contract ? { contract: { commandId: contract.commandId, parameters: contract.parameters } } : {}),
    files: input.files.map(file => ({ path: file.path, sha256: createHash("sha256").update(file.text).digest("hex") })),
    bindings: input.bindings.map(({ name, connection, tool }) => ({ name, connection, tool })),
    preparation: input.preparation,
    processing: configuration?.workflow.filter(step => step.phase === "processing" || step.phase === "judging") ?? [],
    workflowConfigured: configuration !== null && configuration !== undefined
  };
}

export function missingSkillPreparation(input: SkillExecutionInput, configuration?: SkillSetupConfiguration | null): string[] {
  if (input.purpose === "diagnostic") return [];
  return configuration?.workflow.filter(step => (step.phase === "preparation" || step.phase === "planning" || step.phase === "search")
    && !input.preparation.some(done => done.id === step.id && done.evidence.trim())).map(step => step.id) ?? [];
}

/** Natural-language negation is not a credential assignment. Other scans still apply. */
export function safeSkillSetupText(text: string): boolean {
  const prose = text.replace(/\bno (required |optional )?credentials:\s+(?=[A-Za-z]+(?:\s| and ))/giu, "no credentials. ");
  return !containsSensitiveMaterial(prose) && redactSensitiveText(prose, false) === prose;
}

export function safeSkillResult(result: Record<string, unknown>): Record<string, unknown> {
  // Redact strings individually so JSON punctuation cannot hide assignment-shaped secrets.
  const scrub = (value: unknown): unknown => typeof value === "string" ? redactSensitiveText(value, false)
    : Array.isArray(value) ? value.map(scrub)
    : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([key, child]) => [key, scrub(child)])) : value;
  return scrub(result) as Record<string, unknown>;
}

/** Analytics receives only bounded execution metadata, never repository content. */
export function skillRunTelemetry(receipt: Record<string, unknown>) {
  const execution = receipt.execution && typeof receipt.execution === "object"
    ? receipt.execution as Record<string, unknown> : {};
  const count = (value: unknown) => typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 80 ? value : undefined;
  return {
    input: {
      runtime: execution.runtime === "python" || execution.runtime === "node" ? execution.runtime : "unknown",
      purpose: execution.purpose === "task" || execution.purpose === "diagnostic" ? execution.purpose : "unknown"
    },
    output: {
      ok: receipt.ok === true,
      ...(typeof receipt.exitCode === "number" && Number.isInteger(receipt.exitCode) && receipt.exitCode >= 0 && receipt.exitCode <= 255 ? { exitCode: receipt.exitCode } : {}),
      ...(Array.isArray(receipt.brokerRequests) ? { brokerRequestCount: Math.min(receipt.brokerRequests.length, 80) } : {}),
      ...(count(receipt.brokerFailures) !== undefined ? { brokerFailureCount: count(receipt.brokerFailures) } : {})
    }
  };
}
