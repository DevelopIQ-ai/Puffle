import {
  admitDueAutomationDefinitionSchedule,
  initializeAutomationDefinitionSchedule,
  listDueAutomationDefinitionSchedules,
  withTenant,
  type AutomationDefinitionRun,
  type DueAutomationDefinitionSchedule,
  type Tenant
} from "@puffle/memory";
import { directAutomationAdapters } from "./automation-definition-authoring.ts";
import { firstAutomationIntervalOccurrence, nextAutomationIntervalOccurrence, nextAutomationOccurrence } from "./automation-schedule.ts";
import { captureAutomationTelemetry, type AutomationTelemetryInput } from "./automation-telemetry.ts";

export interface AutomationDefinitionScheduleDispatchDependencies {
  listDue(tenant: Tenant, now: Date): Promise<DueAutomationDefinitionSchedule[]>;
  initialize(tenant: Tenant, input: { automationId: string; nextFireAt: Date }): Promise<boolean>;
  admit(tenant: Tenant, input: {
    automationId: string; dueAt: Date; nextFireAt: Date; blockedAdvance: () => { nextFireAt: Date; occurrences: number };
    laterDuePassed?: boolean;
  }): Promise<{ kind: "accepted" | "duplicate" | "capacity" | "ineligible" | "skipped" | "frozen"; run?: AutomationDefinitionRun }>;
  observe?(input: AutomationTelemetryInput): void;
}

export const directAutomationDefinitionScheduleDependencies: AutomationDefinitionScheduleDispatchDependencies = {
  listDue: (tenant, now) => withTenant(tenant, () => listDueAutomationDefinitionSchedules(tenant.tenantId, now, directAutomationAdapters)),
  initialize: (tenant, input) => withTenant(tenant, () => initializeAutomationDefinitionSchedule({ orgId: tenant.tenantId, ...input }, directAutomationAdapters)),
  admit: (tenant, input) => withTenant(tenant, () => admitDueAutomationDefinitionSchedule({ orgId: tenant.tenantId, ...input }, directAutomationAdapters))
};

function nextScheduleOccurrence(schedule: DueAutomationDefinitionSchedule, now: Date): Date {
  if ("cron" in schedule) return nextAutomationOccurrence(schedule.cron, schedule.timezone, now);
  if (schedule.nextFireAt === null) return firstAutomationIntervalOccurrence(schedule.time, schedule.timezone, now);
  return nextAutomationIntervalOccurrence(schedule.everyDays, schedule.time, schedule.timezone, schedule.nextFireAt, now);
}

function blockedScheduleAdvance(schedule: DueAutomationDefinitionSchedule, now: Date): { nextFireAt: Date; occurrences: number } {
  let cursor = schedule.nextFireAt!;
  let occurrences = 0;
  do {
    cursor = nextScheduleOccurrence({ ...schedule, nextFireAt: cursor }, cursor);
    occurrences++;
  } while (cursor <= now && occurrences < 1_000);
  return { nextFireAt: cursor, occurrences };
}

/**
 * Whether the due time after this one has passed too. Dispatch that stopped
 * (a Preview tick that went quiet, an outage) admits one run for the oldest
 * due time, and that run is told it stands in for the rest. One cron read:
 * a healthy schedule never enumerates what it missed.
 */
function laterDuePassed(schedule: DueAutomationDefinitionSchedule, now: Date): boolean {
  return nextScheduleOccurrence(schedule, schedule.nextFireAt!) <= now;
}

/**
 * Materializes cron occurrences for the direct-definition model. It is
 * deliberately separate from the legacy revision dispatcher while both
 * contracts remain readable.
 */
export async function materializeAutomationDefinitionSchedules(
  tenant: Tenant,
  now = new Date(),
  dependencies: AutomationDefinitionScheduleDispatchDependencies
): Promise<{ accepted: number; duplicates: number; capacity: number; runs: AutomationDefinitionRun[] }> {
  let accepted = 0;
  let duplicates = 0;
  let capacity = 0;
  const runs: AutomationDefinitionRun[] = [];
  for (const schedule of await dependencies.listDue(tenant, now)) {
    const nextFireAt = nextScheduleOccurrence(schedule, now);
    if (schedule.nextFireAt === null) {
      await dependencies.initialize(tenant, { automationId: schedule.automationId, nextFireAt });
      continue;
    }
    const result = await dependencies.admit(tenant, {
      automationId: schedule.automationId,
      dueAt: schedule.nextFireAt,
      nextFireAt,
      blockedAdvance: () => blockedScheduleAdvance(schedule, now),
      ...(laterDuePassed(schedule, now) ? { laterDuePassed: true } : {})
    });
    (dependencies.observe ?? captureAutomationTelemetry)({
      event: "automation_trigger_evaluated",
      orgId: tenant.tenantId,
      automationId: schedule.automationId,
      runId: result.run?.runId,
      outcome: result.kind,
      triggerType: "schedule",
      triggerVersion: "cron" in schedule ? 1 : 2,
      triggerSource: "schedule",
      triggerEvent: "cron" in schedule ? "cron" : "interval",
      destinationCount: result.run?.definition?.destinations?.length,
      triggerLagMs: Math.max(0, now.getTime() - schedule.nextFireAt.getTime()),
      occurredAt: now
    });
    if (result.kind === "accepted") {
      if (!result.run) throw new Error("accepted direct schedule admission has no run");
      accepted++;
      runs.push(result.run);
    }
    if (result.kind === "duplicate") duplicates++;
    if (result.kind === "capacity") capacity++;
  }
  return { accepted, duplicates, capacity, runs };
}
