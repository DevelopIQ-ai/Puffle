import { z } from "zod";

export const PROVIDER_PREPARATION_STALE_MINUTES = 15;

const providerSlug = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/u);
export const skillReadOperationSchema = z.object({
  name: z.string().regex(/^[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*$/u).max(128),
  method: z.enum(["GET", "POST"]),
  path: z.string().min(1).max(500).regex(/^\/[a-zA-Z0-9_./~-]*$/u)
    .refine(path => !path.includes("//") && !path.split("/").some(part => part === "." || part === "..")),
  description: z.string().min(1).max(300)
}).strict();
export type SkillReadOperation = z.infer<typeof skillReadOperationSchema>;
// The structured definition is a literal registration object for
// openapi.addSpec ({slug, name, baseUrl, spec, authenticationTemplate}),
// mcp.addServer ({slug, name, transport:"remote", endpoint, authenticationTemplate})
// or graphql.addIntegration ({slug, name, endpoint, authenticationTemplate}).
// The runtime rejects anything else at parse time; model-authored JavaScript is
// never accepted here.
export const skillProviderDefinitionsSchema = z.array(z.object({
  integration: providerSlug,
  readOperations: z.array(skillReadOperationSchema).max(80).optional()
    .describe("Documented read-only HTTP operations, including POST searches. Paths are exact request paths, not prefixes or wildcards. A manager must approve each operation in the secure key form before it can use the key."),
  definition: z.record(z.string(), z.unknown())
    .refine(value => JSON.stringify(value).length <= 24000, "Provider definition exceeds its size limit.")
    .describe("One literal connector registration definition object. Credentials must be secure template variables, never key values.")
    .optional(),
  docs: z.array(z.string().url().max(1000)).max(3).default([])
    .describe("Official provider-owned documentation URLs whose content must publish this endpoint and authentication. The runtime fetches and verifies them during preparation."),
  unsupported: z.string().min(1).max(300)
    .describe("The specific documented reason this provider cannot get a secure form.")
    .optional()
}).strict().refine(item =>
  (item.definition === undefined) !== (item.unsupported === undefined),
"Each provider needs exactly one of a registration definition or an unsupported explanation.")).max(40).default([]).refine(items =>
  new Set(items.map(item => item.integration)).size === items.length,
"Each provider definition must appear once.").refine(items =>
  items.reduce((sum, item) => sum + (item.definition ? JSON.stringify(item.definition).length : 0), 0) <= 128000,
"Provider definitions exceed their size limit.");

export const skillSetupConfigurationSchema = z.object({
  contractVersion: z.literal(1).optional(),
  runtime: z.enum(["python", "node", "instructions", "unsupported"]),
  notes: z.string().max(1000).default("").describe("Public setup notes. Mentioning optional credentials here does not create their provider forms; list each external provider in requirements."),
  // Host-agent steps come from the pinned procedure, never a provider-specific recipe.
  // preparation, planning and search steps need evidence before a task run;
  // judging and processing steps attest against the retained output afterwards.
  workflow: z.array(z.object({
    id: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/u),
    phase: z.enum(["preparation", "planning", "search", "judging", "processing"]),
    description: z.string().min(1).max(300)
  }).strict()).max(12).default([]),
  // The pinned executable recipe. Command argv is a template: a "<name>"
  // element takes a declared parameter value and every other element is
  // literal, so a task run provably launches the documented engine rather
  // than an invented command. setup, files and hosts are allowlists.
  execution: z.object({
    adapters: z.array(z.object({
      path: z.string().min(1).max(200).refine(value => !/^(?:\/|[A-Za-z]:)/u.test(value) && !value.includes("\\")
        && !value.endsWith("/") && value.split("/").every(part => part && part !== "." && part !== ".."), "Use a relative file path without traversal."),
      text: z.string().min(1).max(12000)
    }).strict()).max(4).default([])
      .describe("Credential-free compatibility wrappers saved once during installation and supplied unchanged on every run. Use new paths, never overwrite repository source. A wrapper may call the Puffle SDK and invoke the pinned engine with its documented public flags."),
    hostCapabilities: z.array(z.enum(["web_search"])).max(1).default([])
      .describe("Host runtime capabilities required by a documented SDK adapter. web_search grants up to four tenant-billed searches per run without exposing credentials. This does not automatically adapt an upstream client."),
    commands: z.array(z.object({
      id: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/u),
      description: z.string().min(1).max(300),
      argv: z.array(z.string().min(1).max(2000)).min(1).max(40),
      parameters: z.array(z.string().regex(/^[a-z][a-z0-9_]{0,31}$/u)).max(30).default([]),
      fileParameters: z.array(z.string().regex(/^[a-z][a-z0-9_]{0,31}$/u)).max(30).default([])
        .describe("Subset of parameters whose value is a relative path the run supplies through files[]. Declare one when a flag takes a generated input file (for example --plan <file>), never for engine-produced output paths.")
    }).strict()).max(12).default([]).describe("Every documented invocation. A <name> argv element is a slot for the named parameter; all other elements are literal."),
    setup: z.array(z.array(z.string().min(1).max(2000)).min(1).max(30)).max(8).default([])
      .describe("Dependency setup argv arrays from the pinned docs."),
    files: z.array(z.string().min(1).max(200)
      .refine(value => !value.startsWith("/") && !value.includes("\\")
        && value.split("/").every((part, index, parts) => part !== "." && part !== ".." && (part !== "" || index === parts.length - 1)),
        "Use a relative path without traversal.")).max(20).default([])
      .describe("Relative paths the recipe may read or write. A trailing / names an allowed directory prefix."),
    hosts: z.array(z.string().min(3).max(253).regex(/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/u)).max(30).default([])
      .describe("Public hosts the recipe may contact at run time.")
  }).strict().optional().describe("The saved execution contract for python and node runtimes; omit for instructions-only skills."),
  requirements: z.array(z.object({
    integration: providerSlug,
    label: z.string().min(1).max(80),
    reason: z.string().min(1).max(300),
    required: z.boolean(),
    environment: z.array(z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/u)).max(12).default([]).describe("Public credential variable names from the pinned setup docs, including aliases. No values."),
    tools: z.array(z.string().regex(/^[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*$/u)).max(256).default([])
  }).strict()).max(40).describe("Every required and optional external provider from the pinned setup docs, even when the skill has a keyless mode. Optional means required:false, never omit its row or form. Use [] only when there are no external providers. Native Puffle tools are not external accounts.")
}).strict().refine(value => new Set(value.workflow.map(item => item.id)).size === value.workflow.length,
  "Workflow step ids must be unique.").refine(value => new Set(value.requirements.map(item => item.integration)).size === value.requirements.length,
  "Each provider must appear only once.").refine(value => JSON.stringify(value).length <= 24000, "Setup metadata exceeds its size limit.")
  .superRefine((value, ctx) => {
    const adapters = value.execution?.adapters ?? [];
    if (new Set(adapters.map(adapter => adapter.path)).size !== adapters.length) {
      ctx.addIssue({ code: "custom", message: "Execution adapter paths must be unique." });
    }
    value.execution?.commands.forEach((command, index) => {
      const slots = new Set<string>();
      command.argv.forEach((element, position) => {
        const slot = /^<([a-z][a-z0-9_]{0,31})>$/u.exec(element);
        if (!slot) return;
        if (!command.parameters.includes(slot[1]!)) {
          ctx.addIssue({ code: "custom", message: `execution.commands[${index}].argv[${position}] uses undeclared parameter <${slot[1]}>.` });
        }
        slots.add(slot[1]!);
      });
      command.fileParameters.forEach((name) => {
        if (!command.parameters.includes(name)) {
          ctx.addIssue({ code: "custom", message: `execution.commands[${index}].fileParameters names undeclared parameter "${name}".` });
        } else if (!slots.has(name)) {
          ctx.addIssue({ code: "custom", message: `execution.commands[${index}].fileParameters "${name}" never appears as a <${name}> argv slot, so no run can supply its file.` });
        }
      });
    });
  });
export type SkillSetupConfiguration = z.infer<typeof skillSetupConfigurationSchema>;
export type SkillRequirementState = "connected" | "needs_connection" | "needs_connector" | "needs_operation" | "unknown";
/** Durable form preparation state, independent of the live connection state. */
export interface SkillProviderForm {
  status: "unprepared" | "preparing" | "ready" | "failed" | "unsupported";
  /** A fresh preparation attempt may still succeed (budget and cause permitting). */
  retryable: boolean;
  attempts: number;
  /** A validated registration definition is saved: the job can prepare this
   * provider. Without it, classification (or an unsupported note) is owed. */
  definition?: boolean;
  /** The recorded outcome code of the latest attempt (for example needs_docs, docs_unverified). */
  code?: string;
  message?: string;
  /** 'key' when the verified definition is a plain documented API key: the
   * secure form takes the key directly, no connector or account attach. */
  kind?: "key";
  /** Secure field names the key form collects (the definition's variables). */
  fields?: string[];
  /** A key is already stored for this skill revision. Never the value. */
  credential?: boolean;
  formId?: string;
  operations?: (SkillReadOperation & { allowed: boolean })[];
}
export interface SkillSetupView {
  proposal?: import("./skill-proposals.ts").SkillProposal;
  source?: import("./skill-repositories.ts").SkillSource;
  status: "unchecked" | "needs_setup" | "needs_review" | "connections_ready" | "ready" | "ready_limited" | "unsupported" | "stale";
  configuration?: SkillSetupConfiguration;
  requirements: (SkillSetupConfiguration["requirements"][number] & { state: SkillRequirementState; form?: SkillProviderForm })[];
  verifiedAt?: string;
  missingCredentials?: string[];
}
