/** Execution owns these receipts. Channel checkpoints cannot author outcomes. */
export interface AutomationConnectorOperation {
  claimId: string;
  outerCallId: string;
  operationFingerprint: string;
  keyed: boolean;
  /** A runtime report slot is distinct from an ordinary task's identical send. */
  reportDeliveryKey?: string;
  repairAttempt: number;
  sequence?: number;
  replayClaims?: Record<string, number>;
  state: "pending" | "confirmed";
  result?: unknown;
  /** Which connection and tool, so an owner can check the provider before releasing a held change. */
  label?: { connection: string; tool: string };
}

const label = (value: unknown): { connection: string; tool: string } | undefined => {
  const item = object(value);
  return item && typeof item.connection === "string" && typeof item.tool === "string"
    && item.connection.length > 0 && item.connection.length <= 300 && item.tool.length > 0 && item.tool.length <= 300
    ? { connection: item.connection, tool: item.tool } : undefined;
};

const object = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;

/** Older workers wrote two maps. Import them without treating missing evidence
 * as success. Malformed receipts remain an unresolved, non-retryable action. */
export function automationConnectorJournal(value: unknown): Record<string, AutomationConnectorOperation> {
  const state = object(value);
  if (!state) return {};
  const journal: Record<string, AutomationConnectorOperation> = Object.create(null);
  const unknown = (id: string) => {
    journal[id] = { claimId: "legacy", outerCallId: "legacy", operationFingerprint: id,
      keyed: false, repairAttempt: 0, state: "pending" };
  };
  if (state.connectorOperations !== undefined) {
    const operations = object(state.connectorOperations);
    if (!operations) unknown("invalid-journal");
    else for (const [id, value] of Object.entries(operations)) {
      const operation = object(value);
      const replayClaims = object(operation?.replayClaims);
      if (!operation || typeof operation.claimId !== "string" || typeof operation.outerCallId !== "string"
        || typeof operation.operationFingerprint !== "string" || typeof operation.keyed !== "boolean"
        || operation.reportDeliveryKey !== undefined && (typeof operation.reportDeliveryKey !== "string" || !operation.reportDeliveryKey)
        || typeof operation.repairAttempt !== "number" || !Number.isSafeInteger(operation.repairAttempt) || operation.repairAttempt < 0
        || operation.sequence !== undefined && (typeof operation.sequence !== "number" || !Number.isSafeInteger(operation.sequence) || operation.sequence < 0)
        || operation.replayClaims !== undefined && (!replayClaims || Object.values(replayClaims).some(attempt =>
          typeof attempt !== "number" || !Number.isSafeInteger(attempt) || attempt < 0))
        || operation.state !== "pending" && operation.state !== "confirmed") unknown(id);
      else journal[id] = { claimId: operation.claimId, outerCallId: operation.outerCallId,
        operationFingerprint: operation.operationFingerprint, keyed: operation.keyed, repairAttempt: operation.repairAttempt,
        ...(operation.reportDeliveryKey === undefined ? {} : { reportDeliveryKey: operation.reportDeliveryKey as string }),
        ...(operation.sequence === undefined ? {} : { sequence: operation.sequence as number }),
        ...(replayClaims === null ? {} : { replayClaims: { ...replayClaims } as Record<string, number> }),
        state: operation.state, ...(operation.result === undefined ? {} : { result: operation.result }),
        ...(label(operation.label) === undefined ? {} : { label: label(operation.label)! }) };
    }
  }
  const pending = object(state.pendingConnectorWrites);
  const legacyPending = pending === null ? null : { ...pending };
  const legacyClaims = object(state.unkeyedConnectorWrites);
  if (state.pendingConnectorWrites !== undefined && !legacyPending) unknown("invalid-pending");
  if (state.unkeyedConnectorWrites !== undefined && !legacyClaims) unknown("invalid-claims");
  for (const [id, value] of Object.entries(legacyClaims ?? {})) {
    const claim = object(value);
    if (!claim || typeof claim.claimId !== "string" || typeof claim.outerCallId !== "string"
      || !["pending", "confirmed"].includes(String(claim.state))) { unknown(id); continue; }
    const fingerprints = Object.entries(legacyPending ?? {}).filter(([, callId]) =>
      callId === claim.outerCallId || typeof callId === "string" && callId.startsWith(`${claim.outerCallId}:`));
    const unique = fingerprints.length === 1 && Object.values(legacyClaims ?? {}).filter(candidate =>
      object(candidate)?.outerCallId === claim.outerCallId).length === 1;
    journal[id] = { claimId: claim.claimId, outerCallId: claim.outerCallId,
      operationFingerprint: unique ? fingerprints[0]![0] : `legacy:${id}`,
      keyed: false, repairAttempt: 0, state: claim.state as "pending" | "confirmed",
      ...(claim.state === "confirmed" ? { result: claim.result } : {}) };
    if (unique) delete legacyPending![fingerprints[0]![0]];
  }
  for (const [fingerprint, callId] of Object.entries(legacyPending ?? {})) {
    if (typeof callId !== "string" || !callId) { unknown(`legacy:${fingerprint}`); continue; }
    journal[`legacy:${fingerprint}`] = { claimId: "legacy", outerCallId: callId,
      operationFingerprint: fingerprint, keyed: true, repairAttempt: 0, state: "pending" };
  }
  return journal;
}

/** A change another run of the agent must not repeat until someone confirms its outcome. */
export interface AutomationHeldWrite {
  operation: string;
  label: { connection: string; tool: string } | null;
}

/**
 * Health can omit a canonical, entirely confirmed journal before fetching it.
 * Legacy maps, replay metadata, unknown fields and malformed receipts stay
 * candidates for the decoder below. This is a conservative query/index filter,
 * never authority to release a write or classify an uncertain outcome as sent.
 */
export const AUTOMATION_HELD_WRITE_CANDIDATE_SQL = `result_repair_state ?| ARRAY['connectorOperations','unkeyedConnectorWrites','pendingConnectorWrites']
  AND NOT COALESCE(jsonb_path_match(result_repair_state, 'lax
    exists($.connectorOperations) && $.connectorOperations.type() == "object" &&
    !exists($.unkeyedConnectorWrites) && !exists($.pendingConnectorWrites) &&
    !exists($.connectorOperations.* ? (!(
      @.type() == "object" &&
      exists(@.claimId) && @.claimId.type() == "string" && exists(@.outerCallId) && @.outerCallId.type() == "string" &&
      exists(@.operationFingerprint) && @.operationFingerprint.type() == "string" &&
      exists(@.keyed) && @.keyed.type() == "boolean" && exists(@.state) && @.state.type() == "string" && @.state == "confirmed" &&
      exists(@.repairAttempt) && @.repairAttempt.type() == "number" && @.repairAttempt >= 0 && @.repairAttempt <= 9007199254740991 && @.repairAttempt.floor() == @.repairAttempt &&
      (!exists(@.sequence) || (@.sequence.type() == "number" && @.sequence >= 0 && @.sequence <= 9007199254740991 && @.sequence.floor() == @.sequence)) &&
      (!exists(@.reportDeliveryKey) || (@.reportDeliveryKey.type() == "string" && @.reportDeliveryKey != "")) &&
      !exists(@.replayClaims) &&
      !exists(@.keyvalue() ? (!(@.key == "claimId" || @.key == "outerCallId" || @.key == "operationFingerprint" ||
        @.key == "keyed" || @.key == "reportDeliveryKey" || @.key == "repairAttempt" || @.key == "sequence" || @.key == "state" || @.key == "label" || @.key == "result")))
    )))', '{}'::jsonb, true), false)`;

/** The pending, unkeyed receipts that fence the agent's later runs, as `claimAutomationDefinitionConnectorWrite` reads them. */
export function automationHeldWrites(state: unknown): AutomationHeldWrite[] {
  return Object.entries(automationConnectorJournal(state))
    .filter(([, operation]) => operation.state === "pending" && (!operation.keyed
      || operation.operationFingerprint.startsWith("legacy:") || operation.claimId === "legacy"))
    .map(([operation, entry]) => ({ operation, label: entry.label ?? null }));
}
