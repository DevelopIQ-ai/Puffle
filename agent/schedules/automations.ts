import { reportErrorIncident } from "../lib/production-incident.ts";
import { consoleExceptionCause } from "../lib/incident-classification.ts";
import { automationSweepHasWork, claimAutomationDefinitionDelivery, claimQueuedAutomationDefinitionRuns, getAutomationDefinitionRun, listAutomationDefinitionRunsWithPendingDeliveries, listTenants, recoverAutomationDefinitionDeliveryState, recoverAutomationDefinitionRunState, retryAutomationDefinitionDelivery, settleAutomationDefinitionDelivery, withTenant, type AutomationDefinitionRun } from "@puffle/memory";
import { defineSchedule } from "eve/schedules";
import type { ScheduleHandlerArgs } from "eve/schedules";
import automationDefinitions from "../channels/automation-definitions.ts";
import { automationDefinitionArtifactSourceSessionId, automationDefinitionRecoveryState, automationDefinitionTelemetryPrincipal } from "../automations/session.ts";
import { directAutomationDefinitionScheduleDependencies, materializeAutomationDefinitionSchedules } from "../lib/automation-definition-dispatch.ts";
import { createAutomationCounters, logAutomationOperationalEvent, recordAutomationOutcome } from "../lib/automation-observability.ts";
import { AutomationDeliveryArtifactManifestError, automationRunArtifacts, directAutomationDestinationDeliveryRegistry, fanoutAutomationDefinitionDeliveries } from "../lib/automation-definition-delivery.ts";
import { automationRunFinishedTelemetry, captureAutomationTelemetry } from "../lib/automation-telemetry.ts";
import { automationFailureOwnerIdentity } from "../lib/automation-error-reporting.ts";
import { bounded, DEFAULT_TENANT_SWEEP_DEADLINE_MS, tenantSweepFailureMetadata } from "../lib/tenant-sweep.ts";
import { recoverExpiredInputWaitTurns } from "../lib/input-wait-expiry.ts";
import { continueClosedAutomationReport } from "../automations/lifecycle.ts";
import { consoleEnvironment } from "../lib/console-store.ts";

const TENANT_CONCURRENCY = 4;
const JOB = "automation-dispatcher";

type DispatchPhase = "recover_runs" | "pending_deliveries" | "delivery_artifacts" | "fanout_deliveries"
  | "delivery_run_lookup" | "recover_deliveries" | "materialize_schedules" | "claim_runs" | "send_run";

interface DispatchOptions {
  deadlineMs?: number;
  log?: (line: string) => void;
  /** Sweep only this tenant, as a Preview tick does for its own workspace. */
  onlyTenantId?: string;
  /** Starts a claimed run where no cron channel handle exists, as on a Preview tick. */
  start?: (run: AutomationDefinitionRun) => Promise<unknown>;
}

/**
 * Four workers walk the tenant list, each tenant's work under one deadline.
 * A tenant whose database stalls (a hung connection handshake emits no error
 * until the whole cron invocation dies) is skipped and logged so one stalled
 * tenant cannot turn a local stall into a runtime timeout that names nobody.
 */
async function forEachTenantBounded(
  tenants: Array<{ tenantId: string; postgresUrl: string; status: string }>,
  work: (tenant: { tenantId: string; postgresUrl: string; status: string }) => Promise<void>,
  options: DispatchOptions = {}
): Promise<void> {
  const deadlineMs = options.deadlineMs ?? DEFAULT_TENANT_SWEEP_DEADLINE_MS;
  const log = options.log ?? console.error;
  let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(TENANT_CONCURRENCY, tenants.length) }, async () => {
    while (cursor < tenants.length) {
      const tenant = tenants[cursor++]!;
      const outcome = await bounded(() => work(tenant), deadlineMs);
      if (outcome === "timeout") {
        log(`${JOB}: tenant ${tenant.tenantId} skipped timeout after ${Math.round(deadlineMs / 1000)}s ${JSON.stringify(tenantSweepFailureMetadata(undefined, tenant.postgresUrl))}`);
      }
    }
  }));
}

async function reportDispatcherFailure(input: {
  orgId: string; occurrenceId: string; run?: AutomationDefinitionRun;
  cause: unknown; phase: DispatchPhase; postgresUrl: string;
}): Promise<void> {
  const metadata = tenantSweepFailureMetadata(input.cause, input.postgresUrl);
  try {
    console.error(JSON.stringify({
      event: "automation_dispatch_failed", job: JOB, orgId: input.orgId, phase: input.phase,
      ...(input.run ? { runId: input.run.runId } : {}), ...metadata
    }));
  } catch { /* Diagnostics must not stop dispatch or incident reporting. */ }
  let identity: Awaited<ReturnType<typeof automationFailureOwnerIdentity>>;
  if (input.run) {
    try {
      identity = await automationFailureOwnerIdentity({
        orgId: input.orgId,
        principalId: input.run.definition.owner.principalId,
        clerkOrganizationId: input.run.definition.owner.clerkOrganizationId,
        sessionId: input.run.sessionId ?? `automation:${input.run.automationId}`
      });
    } catch { /* Profile enrichment is best effort; the incident still carries exact run context. */ }
  }
  try {
    await reportErrorIncident({
      kind: "automation_failed", orgId: input.orgId, occurrenceId: input.occurrenceId,
      operation: "automation.dispatch", failureCode: "automation_dispatch_failed",
      error: { code: metadata.database_error_code, phase: input.phase },
      cause: consoleExceptionCause(input.cause),
      ...(input.run ? {
        ownerUserId: input.run.definition.owner.principalId,
        sessionId: input.run.sessionId ?? undefined,
        automation: {
          automationId: input.run.automationId,
          runId: input.run.runId,
          triggerType: input.run.definition.trigger.type,
          triggerSource: input.run.occurrence.source,
          triggerEvent: input.run.occurrence.event
        }
      } : {})
    }, identity);
  } catch (cause) {
    console.warn("agent dispatch incident reporting deferred", {
      orgId: input.orgId, occurrenceId: input.occurrenceId, ...tenantSweepFailureMetadata(cause, input.postgresUrl)
    });
  }
}

export async function runAutomationScheduleDispatcher(
  now = new Date(),
  to?: ScheduleHandlerArgs["to"],
  waitUntil?: ScheduleHandlerArgs["waitUntil"],
  options: DispatchOptions = {}
): Promise<void> {
  const deadlineMs = options.deadlineMs ?? DEFAULT_TENANT_SWEEP_DEADLINE_MS;
  const log = options.log ?? console.error;
  const tenants = (await listTenants()).filter(tenant => options.onlyTenantId === undefined || tenant.tenantId === options.onlyTenantId);
  const counters = createAutomationCounters();
  await forEachTenantBounded(tenants, async tenant => {
    let phase: DispatchPhase = "recover_runs";
    try {
      if (tenant.status !== "active") return;
      if (!await withTenant(tenant, () => automationSweepHasWork(tenant.tenantId))) return;
      const recoveredDirectRuns = await withTenant(tenant, () => recoverAutomationDefinitionRunState(tenant.tenantId, now, consoleEnvironment()));
      await withTenant(tenant, () => recoverExpiredInputWaitTurns(tenant.tenantId));
      recordAutomationOutcome(counters, "staleRecovered", recoveredDirectRuns);
      if (recoveredDirectRuns > 0) captureAutomationTelemetry({
        event: "automation_recovered", orgId: tenant.tenantId, recoveryScope: "run",
        recoveredCount: recoveredDirectRuns, occurredAt: now
      });
      phase = "pending_deliveries";
      const pendingDirectDeliveries = await withTenant(tenant, () => listAutomationDefinitionRunsWithPendingDeliveries(tenant.tenantId));
      for (const run of pendingDirectDeliveries) {
        if (!run.finalOutput) continue;
        phase = "delivery_artifacts";
        let manifest;
        let artifactSessionId;
        let files;
        let artifactError;
        const invalidManifest = { code: "automation_delivery_artifacts_invalid", message: "The saved delivery's attachment selection is invalid. Review the files in Puffle before retrying delivery." };
        try {
          const saved = automationDefinitionRecoveryState(run.resultRepairState, false);
          manifest = saved.deliveryArtifacts;
          if (manifest !== undefined) artifactSessionId = automationDefinitionArtifactSourceSessionId(saved, run.runId);
        } catch {
          artifactError = invalidManifest;
        }
        if (!artifactError && run.sessionId !== null) {
          if (manifest === undefined) artifactError = { code: "automation_delivery_artifacts_unavailable", message: "The saved delivery has no attachment selection. Review the files in Puffle before retrying delivery." };
          else {
            try {
              files = await automationRunArtifacts(tenant.tenantId, artifactSessionId!, undefined, manifest);
            } catch (cause) {
              if (cause instanceof AutomationDeliveryArtifactManifestError) artifactError = invalidManifest;
              else {
                recordAutomationOutcome(counters, "failed");
                log(`${JOB}: tenant ${tenant.tenantId} run ${run.runId} delivery artifacts unavailable; retrying later`);
                continue;
              }
            }
          }
        }
        phase = "fanout_deliveries";
        await fanoutAutomationDefinitionDeliveries({
          orgId: tenant.tenantId,
          owner: run.definition.owner,
          automationId: run.automationId,
          automationName: run.definition.name,
          avatarTone: run.definition.avatarTone,
          avatarShape: run.definition.avatarShape,
          sessionId: run.sessionId,
          canonicalResult: run.finalOutput,
          files,
          artifactError,
          deliveries: run.deliveries,
          registry: directAutomationDestinationDeliveryRegistry,
          dependencies: {
            claim: input => withTenant(tenant, () => claimAutomationDefinitionDelivery(input)),
            retry: input => withTenant(tenant, () => retryAutomationDefinitionDelivery(input)),
            settle: input => withTenant(tenant, () => settleAutomationDefinitionDelivery(input))
          }
        });
        phase = "delivery_run_lookup";
        const settledRun = await withTenant(tenant, () => getAutomationDefinitionRun(tenant.tenantId, run.runId));
        const telemetry = settledRun ? automationRunFinishedTelemetry(settledRun) : undefined;
        if (telemetry) captureAutomationTelemetry(telemetry);
      }
      phase = "recover_deliveries";
      const recoveredDirectDeliveries = await withTenant(tenant, () => recoverAutomationDefinitionDeliveryState(tenant.tenantId, now));
      recordAutomationOutcome(counters, "staleRecovered", recoveredDirectDeliveries);
      if (recoveredDirectDeliveries > 0) captureAutomationTelemetry({
        event: "automation_recovered", orgId: tenant.tenantId, recoveryScope: "delivery",
        recoveredCount: recoveredDirectDeliveries, occurredAt: now
      });
      phase = "materialize_schedules";
      const directScheduled = await materializeAutomationDefinitionSchedules(tenant, now, directAutomationDefinitionScheduleDependencies);
      recordAutomationOutcome(counters, "due", directScheduled.accepted + directScheduled.duplicates + directScheduled.capacity);
      recordAutomationOutcome(counters, "admitted", directScheduled.accepted);
      recordAutomationOutcome(counters, "duplicate", directScheduled.duplicates);
      recordAutomationOutcome(counters, "capacityRejected", directScheduled.capacity);
      if ((to || options.start) && waitUntil) {
        phase = "claim_runs";
        const queuedDirectRuns = await withTenant(tenant, () => claimQueuedAutomationDefinitionRuns(tenant.tenantId));
        recordAutomationOutcome(counters, "claimed", queuedDirectRuns.length);
        for (const run of queuedDirectRuns) {
          try {
            // Eve's proactive receive returns a delivery receipt. A runtime-only
            // report advancement creates no delivery, so handle it before send.
            if (!options.start && await continueClosedAutomationReport(run)) {
              recordAutomationOutcome(counters, "started");
              continue;
            }
            const delivery = options.start ? options.start(run)
              : to!(automationDefinitions, run).send("", { auth: await automationDefinitionTelemetryPrincipal(run) });
            // The dispatcher awaits every waitUntil task after run() returns,
            // so a hung send must be bounded before it is registered or the
            // invocation still stalls even though the tenant was skipped.
            const boundedDelivery = bounded(() => delivery, deadlineMs);
            waitUntil(boundedDelivery);
            const delivered = await boundedDelivery;
            if (delivered === "timeout") {
              recordAutomationOutcome(counters, "failed");
              log(`${JOB}: tenant ${tenant.tenantId} run ${run.runId} delivery skipped timeout after ${Math.round(deadlineMs / 1000)}s`);
            } else {
              recordAutomationOutcome(counters, "started");
            }
          } catch (cause) {
            recordAutomationOutcome(counters, "failed");
            waitUntil((async () => {
              const settledRun = await bounded(
                () => withTenant(tenant, () => getAutomationDefinitionRun(tenant.tenantId, run.runId)),
                deadlineMs
              ).catch(() => null);
              if (settledRun !== "timeout" && (settledRun?.status === "failed" || settledRun?.status === "completed")) return;
              await bounded(() => reportDispatcherFailure({
                orgId: tenant.tenantId, occurrenceId: `dispatch:${run.runId}`, run,
                cause, phase: "send_run", postgresUrl: tenant.postgresUrl
              }), deadlineMs);
            })());
          }
        }
      }
    } catch (cause) {
      recordAutomationOutcome(counters, "failed");
      const reporting = bounded(() => reportDispatcherFailure({
        orgId: tenant.tenantId, occurrenceId: `dispatch:${Math.floor(now.getTime()/60_000)}`,
        cause, phase, postgresUrl: tenant.postgresUrl
      }), deadlineMs);
      if (waitUntil) waitUntil(reporting);
      else await reporting;
    }
  }, options);
  logAutomationOperationalEvent("dispatcher", counters);
}

export default defineSchedule({
  cron: "* * * * *",
  async run({ to, waitUntil }) {
    // Error level so the log drain delivers it: a hung invocation emits nothing
    // else, and the missing "finished" names the schedule that died.
    console.error(`${JOB}: schedule started`);
    try {
      await runAutomationScheduleDispatcher(new Date(), to, waitUntil);
    } finally {
      console.error(`${JOB}: schedule finished`);
    }
  }
});
