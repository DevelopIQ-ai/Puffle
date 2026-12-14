import { query, createAutomationDefinitionRun, listAutomationDefinitions } from "@puffle/memory";
import { directAutomationAdapters } from "./automation-definition-authoring.ts";
import { captureAutomationTelemetry } from "./automation-telemetry.ts";
import { wakeAutomationQueue } from "./automation-preview-dispatch.ts";

/**
 * What a stored drive file does to the agents watching that drive: each
 * enabled drive-trigger agent gets one queued run, deduped on the file's blob
 * key, which every upload arrival already mints fresh. A re-upload of the same
 * name is a new key and a new run; a redelivery of the same arrival is not.
 *
 * The run carries the file's facts, never its bytes: the agent reads or
 * downloads the file itself with the `drives` tool, as the agent's owner.
 * The arrival id names this arrival: when a later upload has already replaced
 * the name, the run can compare it against the file's current id and act on
 * the newest bytes rather than pretend the arrival it saw still exists.
 */
export async function dispatchDriveFileStored(input: {
  orgId: string;
  driveId: string;
  file: { name: string; size: number; contentType: string; uploadedBy: string; blobKey: string };
}): Promise<void> {
  const drive = (
    await query<{ name: string }>("SELECT name FROM console_drives WHERE org_id = $1 AND drive_id = $2", [
      input.orgId,
      input.driveId
    ])
  )[0];
  if (drive === undefined) return;
  const { getDrive } = await import("./drives-store.ts");
  const { arrivalIdForBlobKey } = await import("./drive-blobs.ts");
  const definitions = await listAutomationDefinitions(input.orgId, directAutomationAdapters);
  const queued: string[] = [];
  for (const definition of definitions) {
    if (!definition.enabled || definition.trigger.type !== "drive" || definition.trigger.version !== 1) continue;
    const config = definition.trigger.config as { driveId?: string };
    if (config.driveId !== input.driveId) continue;
    // The run reads the file as the agent's owner, so a saved trigger whose
    // owner has since lost the drive queues nothing: the payload carries file
    // names and uploader ids that access no longer covers.
    const ownerId = definition.owner?.principalId;
    if (typeof ownerId !== "string" || (await getDrive(input.orgId, ownerId, input.driveId)) === null) continue;
    let runId: string | undefined;
    let outcome: "accepted" | undefined = "accepted";
    try {
      const run = await createAutomationDefinitionRun(
        {
          orgId: input.orgId,
          automationId: definition.automationId,
          occurrence: {
            deliveryId: `drive-file:${arrivalIdForBlobKey(input.file.blobKey)}`,
            source: "drive",
            event: "file_added",
            occurredAt: new Date().toISOString(),
            payload: {
              drive: { id: input.driveId, name: drive.name },
              file: {
                name: input.file.name,
                size: input.file.size,
                contentType: input.file.contentType,
                uploadedBy: input.file.uploadedBy,
                // This arrival, not whatever now holds the name: a run that
                // starts after a re-upload reads the current bytes and should
                // compare this id against the file's own.
                arrivalId: arrivalIdForBlobKey(input.file.blobKey)
              }
            }
          }
        },
        directAutomationAdapters
      );
      runId = run.runId;
    } catch (cause) {
      outcome = undefined;
      console.error("drive trigger run could not be queued", {
        orgId: input.orgId,
        automationId: definition.automationId,
        file: input.file.name,
        cause
      });
    }
    captureAutomationTelemetry({
      event: "automation_trigger_evaluated",
      orgId: input.orgId,
      automationId: definition.automationId,
      runId,
      outcome,
      triggerType: "drive",
      triggerVersion: 1,
      triggerSource: "drive",
      triggerEvent: "file_added",
      destinationCount: definition.destinations.length
    });
    if (runId !== undefined) queued.push(runId);
  }
  // Start the runs now, as Run now and webhooks do, instead of leaving them for
  // the minute dispatcher. The wakes run together and are bounded, so a slow
  // dispatcher delays the upload by seconds at most; a failed wake leaves the
  // run queued for that fallback.
  await Promise.all(queued.map(runId => wakeAutomationQueue(input.orgId, runId, process.env,
    (url, init) => fetch(url, { ...init, signal: AbortSignal.any([init?.signal ?? AbortSignal.timeout(DRIVE_WAKE_MS), AbortSignal.timeout(DRIVE_WAKE_MS)]) }))
    .catch((cause: unknown) => console.warn("drive_trigger_wake_failed", { orgId: input.orgId, runId, cause: cause instanceof Error ? cause.message : String(cause) }))));
}

const DRIVE_WAKE_MS = 5_000;
