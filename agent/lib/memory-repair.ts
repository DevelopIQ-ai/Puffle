import { createHash } from "node:crypto";
import {
  MemoryFiles,
  MemoryStore,
  commitMemoryProjection,
  getMemoryProjectionTurn,
  listMemoryProjectionTurns,
  sessionOwnerIdentity,
  transcriptDate,
  transcriptTurnMarker,
  withActiveTenant,
  withTenant
} from "@puffle/memory";
import type { CompletedEveTurn } from "./eve-session-reader.ts";

export type RepairTurnState = "present" | "missing" | "incomplete" | "intentional_empty";

export interface MemoryRepairManifest {
  version: 1;
  orgId: string;
  sessionId: string;
  environment: string;
  eveBaseUrl: string;
  tailIndex: number;
  sourceFingerprint: string;
  turns: { turnId: string; sequence: number; eventAt: string; state: RepairTurnState }[];
}

function projectedTranscriptDate(path: string | null): string {
  if (path === null) throw new Error("projection_missing_path");
  const date = transcriptDate(path);
  if (date === null) throw new Error("projection_invalid_path");
  return date;
}

export function memoryRepairFingerprint(input: {
  orgId: string;
  sessionId: string;
  environment: string;
  eveBaseUrl: string;
  tailIndex: number;
  turns: readonly CompletedEveTurn[];
}): string {
  const source = {
    orgId: input.orgId,
    sessionId: input.sessionId,
    environment: input.environment,
    eveBaseUrl: new URL(input.eveBaseUrl).origin,
    tailIndex: input.tailIndex,
    turns: input.turns.map((turn) => [turn.eventId, turn.turnId, turn.sequence, turn.eventAt.toISOString()])
  };
  return createHash("sha256").update(JSON.stringify(source)).digest("hex");
}

async function assertSessionOwner(orgId: string, sessionId: string): Promise<void> {
  const owner = await sessionOwnerIdentity(sessionId);
  if (owner === null) throw new Error("repair_session_owner_missing");
  if (owner.tenantId !== orgId) throw new Error("repair_tenant_mismatch");
}

export async function auditMemoryProjections(input: {
  orgId: string;
  sessionId: string;
  environment: string;
  eveBaseUrl: string;
  tailIndex: number;
  turns: readonly CompletedEveTurn[];
}): Promise<MemoryRepairManifest> {
  await assertSessionOwner(input.orgId, input.sessionId);
  const states = await withActiveTenant(input.orgId, (tenant) => withTenant(tenant, async () => {
    const files = new MemoryFiles(input.orgId);
    const projections = new Map(
      (await listMemoryProjectionTurns(input.orgId, input.sessionId)).map((turn) => [turn.turnId, turn])
    );
    const documents = new Map<string, string | null>();
    const result: { turnId: string; sequence: number; eventAt: string; state: RepairTurnState }[] = [];
    for (const source of input.turns) {
      const projected = projections.get(source.turnId);
      let state: RepairTurnState = "missing";
      if (projected?.status === "intentional_empty") state = "intentional_empty";
      if (projected?.status === "written" && projected.transcriptPath !== null) {
        let content = documents.get(projected.transcriptPath);
        if (content === undefined) {
          content = await files.read(projected.transcriptPath);
          documents.set(projected.transcriptPath, content);
        }
        state = content?.includes(transcriptTurnMarker(source.turnId)) ? "present" : "incomplete";
      }
      result.push({
        turnId: source.turnId,
        sequence: source.sequence,
        eventAt: source.eventAt.toISOString(),
        state
      });
    }
    return result;
  }));
  if (states === null) throw new Error("repair_tenant_inactive");
  return {
    version: 1,
    orgId: input.orgId,
    sessionId: input.sessionId,
    environment: input.environment,
    eveBaseUrl: new URL(input.eveBaseUrl).origin,
    tailIndex: input.tailIndex,
    sourceFingerprint: memoryRepairFingerprint(input),
    turns: states
  };
}

export async function applyMemoryProjectionRepair(input: {
  manifest: MemoryRepairManifest;
  turns: readonly CompletedEveTurn[];
  expectedFingerprint: string;
}): Promise<{ written: number; empty: number; dates: { date: string }[] }> {
  const manifest = input.manifest;
  const fresh = memoryRepairFingerprint({
    orgId: manifest.orgId,
    sessionId: manifest.sessionId,
    environment: manifest.environment,
    eveBaseUrl: manifest.eveBaseUrl,
    tailIndex: manifest.tailIndex,
    turns: input.turns
  });
  if (input.expectedFingerprint !== manifest.sourceFingerprint || fresh !== manifest.sourceFingerprint) {
    throw new Error("repair_manifest_drift");
  }
  if (manifest.turns.some((turn) => turn.state === "incomplete")) throw new Error("repair_incomplete_projection");
  await assertSessionOwner(manifest.orgId, manifest.sessionId);

  const result = await withActiveTenant(manifest.orgId, (tenant) => withTenant(tenant, async () => {
    const states = new Map(manifest.turns.map((turn) => [turn.turnId, turn.state]));
    const dates = new Map<string, { date: string }>();
    let written = 0;
    let empty = 0;
    for (const turn of input.turns) {
      const already = await getMemoryProjectionTurn(manifest.orgId, manifest.sessionId, turn.turnId);
      if (already?.status === "written") {
        const date = projectedTranscriptDate(already.transcriptPath);
        dates.set(date, { date });
        continue;
      }
      if (already?.status === "intentional_empty") continue;
      if (states.get(turn.turnId) === "present" || states.get(turn.turnId) === "intentional_empty") {
        throw new Error("repair_projection_drift");
      }
      const store = new MemoryStore(manifest.orgId, { now: () => turn.eventAt });
      const projection = await commitMemoryProjection({
        orgId: manifest.orgId,
        sessionId: manifest.sessionId,
        turnId: turn.turnId,
        sequence: turn.sequence,
        eventAt: turn.eventAt
      }, () => store.recordTurn(manifest.sessionId, { turnId: turn.turnId, lines: turn.lines }));
      if (projection.status === "written") {
        written += 1;
        const date = projectedTranscriptDate(projection.transcriptPath);
        dates.set(date, { date });
      } else {
        empty += 1;
      }
    }
    return { written, empty, dates: [...dates.values()] };
  }));
  if (result === null) throw new Error("repair_tenant_inactive");
  return result;
}
