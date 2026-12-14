import type { AutomationDirectoryEntry } from "./automation-directory";
import type {
  Agent,
  DirectAgentAdapter,
  DirectAgentDefinitionInput,
} from "./console-api";
import { clockLabel, scheduleLabel } from "../../../agent/lib/schedule-label";
export type AutomationEditor = DirectAgentDefinitionInput;
export type ScheduleFrequency = "hourly" | "daily" | "weekly" | "custom";
export function configText(
  config: unknown,
  key: string,
  fallback = "",
): string {
  if (!config || typeof config !== "object") return fallback;
  const value = (config as Record<string, unknown>)[key];
  return typeof value === "string" ? value : fallback;
}
/**
 * What one destination still needs before the agent can be saved, in the
 * form's own words, or null when it is complete. A webhook destination has a
 * URL, typed now or sealed when it was saved, rather than a target.
 */
export function destinationDetailProblem(
  destination: { type: string; config: unknown },
  index: number,
  emailAccountRequired: boolean,
): string | null {
  const position = index + 1;
  if (!destination.type) return `Choose where destination ${position} sends results.`;
  const config = destination.config;
  if (destination.type === "webhook") {
    return configText(config, "url").trim() || configText(config, "sealedUrl")
      ? null : `Add the webhook URL for destination ${position}.`;
  }
  if (destination.type === "email" && !configText(config, "connection") && emailAccountRequired) {
    return `Choose an email account for destination ${position}.`;
  }
  if (destination.type === "slack" && !configText(config, "workspace") && !configText(config, "connection")) {
    return `Choose the Slack workspace for destination ${position}.`;
  }
  if (!configText(config, "target").trim()) {
    return destination.type === "email"
      ? `Add an email address for destination ${position}.`
      : `Choose a channel for destination ${position}.`;
  }
  return null;
}
export function newAutomation(): AutomationEditor {
  return {
    name: "",
    standingInstructions: "",
    trigger: {
      type: "",
      version: 1,
      config: {
        cron: "0 9 * * *",
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
      },
    },
    destinations: [],
    model: "organization-default",
    titleGuidance: "",
    memory: "",
    enabled: true,
  };
}
/**
 * The new-automation form a directory card fills in. A schedule is read in
 * whichever timezone the person adding it is sitting in, and the destination is
 * left empty because only they know where it should land.
 *
 * `picks` maps each of the entry's choices to the label of the option the
 * person chose in the directory. The picked option's line lands ahead of the
 * standing instructions, which is the only place the choice is remembered; a
 * pick naming no option of the choice, or a choice nobody picked, falls back
 * to the first option.
 */
export function automationFromDirectory(
  entry: AutomationDirectoryEntry,
  picks?: Record<string, string>,
): AutomationEditor {
  const { trigger } = entry.template;
  const sources = (entry.choices ?? [])
    .map((choice) => {
      const option =
        choice.options.find((each) => each.label === picks?.[choice.label]) ??
        choice.options[0];
      return option?.line ?? "";
    })
    .filter((line) => line.length > 0)
    .join(" ");
  return {
    ...newAutomation(),
    name: entry.template.name,
    standingInstructions: sources
      ? `${sources}\n\n${entry.template.standingInstructions}`
      : entry.template.standingInstructions,
    titleGuidance: entry.template.titleGuidance,
    trigger: {
      type: "schedule",
      version: 1,
      config: {
        cron: trigger.cron,
        timezone:
          Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
      },
    },
  };
}
/**
 * A directory card said as a request to Puffle in chat, which is where agents
 * are created: the card's name and schedule, and the instructions it fills in
 * with the person's picked sources, so the chat starts from everything the
 * card knows.
 */
export function directoryAgentRequest(
  entry: AutomationDirectoryEntry,
  picks?: Record<string, string>,
): string {
  const { standingInstructions } = automationFromDirectory(entry, picks);
  const cadence = entry.cadence.charAt(0).toLowerCase() + entry.cadence.slice(1);
  return `Set up the "${entry.name}" agent from the directory. Run it ${cadence}. Use these instructions:

${standingInstructions}`;
}
export function editAutomation(automation: Agent): AutomationEditor {
  const {
    agentId,
    name,
    standingInstructions,
    trigger,
    destinations,
    model,
    titleGuidance,
    memory,
    enabled,
  } = automation;
  return {
    agentId,
    name,
    ...(automation.description ? { description: automation.description } : {}),
    standingInstructions,
    trigger,
    destinations,
    model,
    titleGuidance,
    memory,
    enabled,
  };
}
export function scheduleFrequency(cron: string): ScheduleFrequency {
  const parts = cron.trim().split(/\s+/);
  if (
    parts.length !== 5 ||
    !/^\d+$/.test(parts[0]) ||
    Number(parts[0]) > 59 ||
    parts[2] !== "*" ||
    parts[3] !== "*"
  )
    return "custom";
  if (parts[1] === "*" && parts[4] === "*") return "hourly";
  if (!/^\d+$/.test(parts[1]) || Number(parts[1]) > 23) return "custom";
  if (parts[4] === "*") return "daily";
  return /^[0-6]$/.test(parts[4]) ? "weekly" : "custom";
}
export function scheduleCron(
  frequency: ScheduleFrequency,
  time: string,
  weekday: string,
): string {
  const [hour = "9", minute = "0"] = time.split(":");
  return `${Number(minute)} ${frequency === "hourly" ? "*" : Number(hour)} * * ${frequency === "weekly" ? weekday : "*"}`;
}
export const WEEKDAYS = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
] as const;

const offsetLabels = new Map<string, string>();

/** A timezone's current offset from UTC, e.g. "UTC+5:30". */
export function timezoneOffsetLabel(timezone: string, at: Date = new Date()): string {
  const cached = offsetLabels.get(timezone);
  if (cached) return cached;
  let label = timezone;
  try {
    const part = new Intl.DateTimeFormat("en-US", { timeZone: timezone, timeZoneName: "shortOffset" })
      .formatToParts(at)
      .find((item) => item.type === "timeZoneName")?.value;
    if (part) label = part.replace(/^GMT/u, "UTC").replace(/^UTC[+-]0$/u, "UTC");
  } catch {
    // An unknown zone keeps its own name as the label.
  }
  offsetLabels.set(timezone, label);
  return label;
}
/** An "HH:MM" string as a 12-hour time, or the string itself when it is not one. */
function timeTextLabel(time: string): string {
  const match = /^(\d{1,2}):(\d{2})$/u.exec(time.trim());
  if (!match || Number(match[1]) > 23 || Number(match[2]) > 59) return time;
  return clockLabel(Number(match[1]), Number(match[2]));
}

export { scheduleLabel };
export function scheduleTriggerLabel(
  trigger: Pick<DirectAgentAdapter, "type" | "version" | "config">,
): string {
  if (trigger.version === 2 && trigger.config && typeof trigger.config === "object") {
    const { everyDays, time } = trigger.config as Record<string, unknown>;
    if (Number.isSafeInteger(everyDays) && typeof time === "string") {
      const at = timeTextLabel(time);
      return everyDays === 1 ? `Daily at ${at}` : `Every ${everyDays} days at ${at}`;
    }
  }
  return scheduleLabel(configText(trigger.config, "cron"));
}

/**
 * What starts a link agent, in the words its trigger keeps: "When a Granola
 * standup note is ready". One that does not say yet falls back to how it starts.
 */
export function webhookTriggerLabel(trigger: { config?: unknown }): string {
  const when = configText(trigger.config, "when").trim();
  return when ? `When ${when}` : "When an app calls this agent's trigger link";
}
