import { LOADED_SKILLS_TOKEN_BUDGET, ORG_INSTRUCTIONS_TOKEN_BUDGET, SKILLS_INDEX_TOKEN_BUDGET } from "./usage-estimates.ts";
import { AUTOMATION_DESTINATION_RESOLUTION_POLICY, RESOURCE_RESOLUTION_POLICY } from "./resource-resolution.ts";
import { AUTHORING_INTAKE_POLICY } from "./authoring-intake.ts";

export { CHANNEL_CAPABILITIES, RUNTIME_CHANNEL_FILES } from "./channel-capabilities.ts";
export { BUILT_IN_SKILL_SLUGS, STATIC_SKILL_CAPABILITIES } from "./built-in-skills.ts";

export const AUTOMATION_NAME_LIMIT = 120;
export const AUTOMATION_ACTION_LIMIT = 8_000;
export const AUTOMATION_PAYLOAD_LIMIT = 64 * 1024;
export const AUTOMATION_TRIGGER_LIMIT = 16;
/** The longest "runs when" phrase a link trigger may keep, such as "a Granola standup note is ready". */
export const AUTOMATION_WEBHOOK_WHEN_LIMIT = 120;
export const AUTOMATION_TRIGGER_KINDS = ["schedule", "webhook", "manual", "drive"] as const;
export const AUTOMATION_DESTINATION_ADAPTERS = ["slack", "email", "webhook"] as const;
/** Destinations with a live directory of provider resources to choose from. */
export const AUTOMATION_DIRECTORY_DESTINATION_ADAPTERS = ["slack", "email"] as const;
const EXTERNAL_AUTOMATION_DESTINATION_ADAPTERS: Readonly<Record<string, readonly (typeof AUTOMATION_DESTINATION_ADAPTERS)[number][]>> = {
  slack: ["slack"],
};

/** The executor inventory explicitly names which external accounts can deliver an automation. */
export function automationDestinationAdaptersForIntegration(integration: string): readonly (typeof AUTOMATION_DESTINATION_ADAPTERS)[number][] {
  return EXTERNAL_AUTOMATION_DESTINATION_ADAPTERS[integration] ?? [];
}
/** Legacy storage normalization only. New authoring uses versioned adapters. */
export const AUTOMATION_DELIVERY_CHANNELS = ["slack", "email"] as const;

/**
 * Questions in these sections are answered from application state and these
 * registries, never from tenant memory or conversation recall.
 */
export const CAPABILITY_SECTIONS = [
  "overview",
  "tools",
  "agents",
  "channels",
  "integrations",
  "models",
  "skills",
  "instructions",
  "computer",
  "limits",
  "billing",
  "organization"
] as const;

export type CapabilitySection = (typeof CAPABILITY_SECTIONS)[number];

/**
 * Eve names ordinary tools from their filenames. The test suite compares this
 * projection with agent/tools so a new file cannot silently disappear from
 * capability answers.
 */
export const AUTHORED_TOOL_NAMES = [
  "agents",
  "ask_question",
  "bash",
  "browser",
  "chat_image",
  "chat_video",
  "chats",
  "classify",
  "codex",
  "computer",
  "deliver_file",
  "drives",
  "edit_file",
  "glob",
  "goal",
  "grep",
  "memory",
  "outbound",
  "read_file",
  "restore_file",
  "run",
  "run_skill",
  "show_image",
  "site",
  "slack_canvas",
  "slack_image",
  "skill",
  "sleep",
  "todo",
  "web_fetch",
  "whatsapp",
  "whatsapp_attachment",
  "workflow",
  "workspace",
  "write_file"
] as const;

/** Eve harness tools. Eve applies the stated conditions to each session. */
export const FRAMEWORK_TOOL_CAPABILITIES = [
  { name: "web_search", availableWhen: "the active model provider supports web search" },
  { name: "eve__skill", availableWhen: "the agent has at least one available skill" },
  { name: "agent", availableWhen: "the current session is the root session" },
  { name: "eve__task_cancel", availableWhen: "the session offers a task tool" }
] as const;

/** Tools installed only when the verified turn satisfies the named condition. */
export const CONTEXTUAL_TOOL_NAMES = {
  mockHarness: ["harness_sleep"],
  classifier: ["classify"]
} as const;

/** Browser Harness is an authored tool backed by the exact session computer. */
export const EXTENSION_TOOL_NAMES = {} as const;

export const AUTOMATION_CAPABILITIES = {
  questionIntake: AUTHORING_INTAKE_POLICY,
  triggerKinds: AUTOMATION_TRIGGER_KINDS,
  destinationAdapters: AUTOMATION_DESTINATION_ADAPTERS.map((type) => ({ type, version: 1 as const })),
  webhookPolicy: "A webhook definition gets one opaque endpoint after it is saved. Its adapter owns signature configuration and every occurrence is handled by the agent.",
  deliveryPolicy: `Use only the advertised destination adapters. ${AUTOMATION_DESTINATION_RESOLUTION_POLICY.noDeliveryRequested} ${AUTOMATION_DESTINATION_RESOLUTION_POLICY.rule}`,
  sourcePolicy: "Pick the source from what the person asked to watch or read. A connected account is the source for a service it already covers. The agent's retained browser is the default source for a service the person can already open signed in on the web, such as a feed, dashboard, or listing: each run diffs the page against the agent's own memory. A first run can still ask the owner to sign in once inside the agent's own browser. Connection setup is the source only for an account or API access ask, a task that writes to the service, or data the browser cannot reach.",
  executionPolicy: "Every occurrence runs the saved standing instructions in an agent session with that agent's own retained browser and memory.",
  lifecycle: ["saved", "enabled", "deleted"] as const,
  authoritativeTool: "agents",
  authoritativeAction: "list",
  detailAction: "get",
  resourceResolution: RESOURCE_RESOLUTION_POLICY,
  destinationResourceResolution: AUTOMATION_DESTINATION_RESOLUTION_POLICY,
  limits: {
    nameCharacters: AUTOMATION_NAME_LIMIT,
    actionCharacters: AUTOMATION_ACTION_LIMIT,
    payloadBytes: AUTOMATION_PAYLOAD_LIMIT,
    triggersPerAgent: 1
  }
} as const;

export const COMPUTER_ACTIONS = [
  "screenshot",
  "record",
  "click",
  "double_click",
  "right_click",
  "move",
  "drag",
  "scroll",
  "type",
  "key",
  "windows"
] as const;

export const CAPABILITY_LIMITS = {
  coveredDomains: ["agents", "instructions", "skills"] as const,
  values: {
    agent: AUTOMATION_CAPABILITIES.limits,
    instructionsTokens: ORG_INSTRUCTIONS_TOKEN_BUDGET,
    loadedSkillsTokens: LOADED_SKILLS_TOKEN_BUDGET,
    skillIndexTokens: SKILLS_INDEX_TOKEN_BUDGET
  },
  rule: "For limits outside these domains, read the relevant tool schema or console surface instead of guessing."
} as const;
