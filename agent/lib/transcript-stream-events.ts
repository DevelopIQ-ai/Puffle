import type { Fact, StoredLine } from "eve/events";
import { schemaViolation } from "../../node_modules/eve/dist/src/protocol/session-events/schemas.js";
import { FACT_CATALOG } from "../../node_modules/eve/dist/src/protocol/session-events/catalog.js";
import { emptySessionView, foldLine } from "../../node_modules/eve/dist/src/protocol/session-projection/fold.js";
import { snapshotOf } from "../../node_modules/eve/dist/src/protocol/session-projection/session-view.js";
import { nativeDeliveryStepIndexes, sessionFailureProjection, transcriptSessionEvents } from "./transcript-session-events.ts";
import type { IndexedProjectionEvent, ProjectionEvent } from "./transcript-turn-projection.ts";

export interface HistoricalSessionEvent extends ProjectionEvent {
  readonly data: { readonly turnId?: string; readonly sequence?: number; readonly message?: string; readonly [key: string]: unknown };
  readonly meta: { readonly at: string; readonly id?: string };
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** The fact as stored when it is valid, with fractional numbers rounded when that makes it valid, otherwise nothing. */
function readableFact(fact: unknown): Fact | undefined {
  const type = recordOf(fact)?.type;
  if (typeof type !== "string" || !Object.hasOwn(FACT_CATALOG, type) || recordOf(recordOf(fact)?.data) === undefined) return undefined;
  if (schemaViolation(fact, "fact") === undefined) return fact as Fact;
  const rounded = withWholeNumbers(fact);
  return schemaViolation(rounded, "fact") === undefined ? rounded as Fact : undefined;
}

function withWholeNumbers(value: unknown): unknown {
  if (typeof value === "number") return Number.isFinite(value) && !Number.isInteger(value) ? Math.round(value) : value;
  if (Array.isArray(value)) return value.map(withWholeNumbers);
  const record = recordOf(value);
  if (record === undefined) return value;
  return Object.fromEntries(Object.entries(record).map(([key, entry]) => [key, withWholeNumbers(entry)]));
}

const ownerTables = { delivery: "deliveries", turn: "turns", model: "runs", call: "calls", task: "tasks",
  interaction: "interactions", response: "responses", context: "changes" } as const;
type OwnerTable = (typeof ownerTables)[keyof typeof ownerTables];

interface TranscriptOwnerCheckpoint {
  readonly table: OwnerTable;
  readonly id: string;
  readonly positions: readonly number[];
  readonly stepIndex?: number;
  readonly runs?: number;
}

/** Only source positions and display coordinates persist; source content stays in eve. */
export interface TranscriptStreamCheckpoint {
  readonly schema: "puffle-transcript-source/v1";
  readonly format: "native" | "legacy";
  readonly nextIndex: number;
  readonly owners: readonly TranscriptOwnerCheckpoint[];
  readonly turnCount: number;
  readonly latestTurnId?: string;
}

export function transcriptStreamCheckpoint(value: unknown): TranscriptStreamCheckpoint | undefined {
  if (value === undefined) return undefined;
  const checkpoint = recordOf(value);
  const integer = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
  if (checkpoint?.schema !== "puffle-transcript-source/v1" || checkpoint.format !== "native" && checkpoint.format !== "legacy"
    || !integer(checkpoint.nextIndex) || !integer(checkpoint.turnCount)
    || checkpoint.latestTurnId !== undefined && typeof checkpoint.latestTurnId !== "string"
    || !Array.isArray(checkpoint.owners)) throw new Error("eve_stream_invalid_checkpoint");
  const nextIndex = checkpoint.nextIndex;
  const keys = new Set<string>();
  for (const value of checkpoint.owners) {
    const owner = recordOf(value);
    if (owner === undefined || !Object.values(ownerTables).includes(owner.table as OwnerTable)
      || typeof owner.id !== "string" || owner.id.length === 0 || !Array.isArray(owner.positions) || owner.positions.length === 0
      || owner.positions.some((position: unknown, index: number, positions: unknown[]) => !integer(position) || position >= nextIndex
        || index > 0 && (positions[index - 1] as number) >= position)
      || owner.stepIndex !== undefined && (owner.table !== "runs" || !integer(owner.stepIndex))
      || owner.runs !== undefined && (owner.table !== "turns" || !integer(owner.runs))) throw new Error("eve_stream_invalid_checkpoint");
    const key = `${owner.table}:${owner.id}`;
    if (keys.has(key)) throw new Error("eve_stream_invalid_checkpoint");
    keys.add(key);
  }
  if (checkpoint.format === "legacy" && checkpoint.owners.length > 0) throw new Error("eve_stream_invalid_checkpoint");
  return checkpoint as unknown as TranscriptStreamCheckpoint;
}

/** One physical line remains one recovery cursor, even when it contains several facts. */
export class TranscriptStreamProjector {
  private readonly tables = emptySessionView();
  private format?: "legacy" | "native";
  private restoring = false;
  private readonly updates = new Map<string, { readonly table: OwnerTable; readonly id: string; readonly positions: Map<string, number> }>();
  nextIndex = 0;

  checkpoint(): TranscriptStreamCheckpoint | undefined {
    if (this.format === undefined) return undefined;
    const owners: TranscriptOwnerCheckpoint[] = [];
    for (const table of Object.values(ownerTables)) for (const [id, row] of Object.entries(this.tables[table])) {
      const positions = new Set([row.introducedAt, ...this.updates.get(`${table}:${id}`)?.positions.values() ?? []]);
      if (row.closedAt !== undefined) positions.add(row.closedAt);
      if ("consumedAt" in row && typeof row.consumedAt === "number") positions.add(row.consumedAt);
      owners.push({ table, id, positions: [...positions].sort((a, b) => a - b),
        ...("step" in row && typeof row.step === "number" ? { stepIndex: row.step } : {}),
        ...("runs" in row && typeof row.runs === "number" ? { runs: row.runs } : {}) });
    }
    return { schema: "puffle-transcript-source/v1", format: this.format, nextIndex: this.nextIndex, owners,
      turnCount: this.tables.session.turnCount, ...(this.tables.session.latestTurnId === undefined ? {} : { latestTurnId: this.tables.session.latestTurnId }) };
  }

  restore(checkpoint: TranscriptStreamCheckpoint, records: readonly { readonly index: number; readonly value: unknown }[]): void {
    if (this.nextIndex !== 0 || this.format !== undefined) throw new Error("eve_stream_invalid_checkpoint");
    if (checkpoint.format === "legacy") return this.startLegacyAt(checkpoint.nextIndex);
    this.restoring = true;
    try {
      for (const record of records) {
        this.append({ $eve: "position", next: record.index });
        this.append(record.value);
      }
    } finally { this.restoring = false; }
    const retained = new Set(checkpoint.owners.map(owner => `${owner.table}:${owner.id}`));
    for (const table of Object.values(ownerTables)) for (const id of Object.keys(this.tables[table])) {
      if (!retained.has(`${table}:${id}`)) Reflect.deleteProperty(this.tables[table], id);
    }
    for (const owner of checkpoint.owners) {
      const row = this.tables[owner.table][owner.id];
      if (row === undefined) throw new Error("eve_stream_incomplete_checkpoint");
      Object.assign(this.tables[owner.table], { [owner.id]: { ...row,
        ...(owner.stepIndex === undefined ? {} : { step: owner.stepIndex }), ...(owner.runs === undefined ? {} : { runs: owner.runs }) } });
    }
    Object.assign(this.tables, { session: { ...this.tables.session, turnCount: checkpoint.turnCount, latestTurnId: checkpoint.latestTurnId } });
    this.nextIndex = checkpoint.nextIndex;
    this.format = checkpoint.format;
  }

  private unreadableFactTypes = new Set<string>();

  /** Names each unreadable fact type once per read, without its content. */
  private reportUnreadableFact(fact: unknown): void {
    const type = typeof recordOf(fact)?.type === "string" ? String(recordOf(fact)?.type).slice(0, 64) : "unknown";
    if (this.unreadableFactTypes.has(type) || this.unreadableFactTypes.size >= 16) return;
    this.unreadableFactTypes.add(type);
    // The schema's message names the field and the expected type. Only the
    // field path is logged: the message can quote a stored value.
    const violation = schemaViolation(fact, "fact");
    const field = typeof violation === "string" ? (violation.match(/→ at ([A-Za-z0-9_.[\]]{1,120})/)?.[1] ?? "unknown") : "unknown";
    console.warn("transcript source fact left out: it does not match the session schema", { type, field, index: this.nextIndex });
  }

  /**
   * The error for a line that is not a session record at all, logged with
   * why and with the line's field names only, never its content.
   */
  private refused(reason: string, value: unknown): Error {
    const record = recordOf(value);
    console.warn("transcript source record refused", { reason, index: this.nextIndex,
      shape: record === undefined ? (Array.isArray(value) ? "array" : typeof value) : Object.keys(record).slice(0, 12).join(",") });
    return new Error("eve_stream_invalid_record");
  }

  startLegacyAt(index: number): void {
    if (this.nextIndex !== 0 || this.format !== undefined || !Number.isSafeInteger(index) || index < 0) throw new Error("eve_stream_invalid_position");
    this.format = "legacy";
    this.nextIndex = index;
  }

  append(value: unknown, capturedTailIndex = Number.MAX_SAFE_INTEGER): IndexedProjectionEvent | undefined {
    const record = recordOf(value);
    if (record === undefined) throw this.refused("not_an_object", value);
    if (typeof record.$eve === "string") {
      if (record.$eve !== "position") return undefined;
      const next = record.next;
      if (typeof next !== "number" || !Number.isSafeInteger(next) || next < this.nextIndex) throw new Error("eve_stream_invalid_position");
      const index = this.nextIndex;
      this.nextIndex = Math.min(next, capturedTailIndex + 1);
      return this.nextIndex === index ? undefined : {
        index, endIndex: this.nextIndex - 1, event: { type: "puffle.native.progress-skip" }
      };
    }
    const index = this.nextIndex;
    let event: ProjectionEvent;
    if (Array.isArray(record.facts) || record.progress !== undefined) {
      if (record.facts !== undefined && record.progress !== undefined) throw this.refused("facts_and_progress", record);
      if (this.format === "legacy") throw new Error("eve_stream_mixed_protocol");
      this.format = "native";
      if (record.progress !== undefined) {
        // A progress line is display-only and is skipped either way, so one
        // the current schema refuses is no reason to fail the whole read.
        if (schemaViolation(record.progress, "progress") !== undefined) this.reportUnreadableFact({ type: "progress" });
        event = { type: "puffle.native.progress-skip" };
      } else {
        if (typeof record.at !== "string" || !Number.isFinite(Date.parse(record.at)) || !Array.isArray(record.facts)
          || record.facts.length === 0) {
          throw this.refused(typeof record.at !== "string" || !Number.isFinite(Date.parse(record.at)) ? "line_time" : "no_facts", record);
        }
        // An older Eve wrote facts the current schema refuses, such as a
        // fractional token count. One such fact must not make the whole
        // session unreadable: it is corrected when rounding is enough and
        // left out otherwise, and the rest of the line is still read.
        const facts = record.facts.flatMap((fact: unknown) => {
          const readable = readableFact(fact);
          if (readable === undefined) this.reportUnreadableFact(fact);
          return readable === undefined ? [] : [readable];
        });
        if (facts.length === 0) {
          this.nextIndex++;
          return { index, event: { type: "puffle.native.progress-skip" } };
        }
        const line = { ...record, facts } as unknown as StoredLine<Fact> & { facts: readonly Fact[]; at: string };
        const owners = new Set<string>();
        const scopeTables = { turnId: "turns", runId: "runs", taskId: "tasks", changeId: "changes" } as const;
        for (const fact of line.facts) for (const [key, table] of Object.entries(scopeTables)) {
          const id = fact.scope?.[key as keyof typeof scopeTables];
          if (id !== undefined) owners.add(`${table}:${id}`);
        }
        foldLine(this.tables, line, index, { retention: this.restoring ? "complete" : "operational", keep: (table, id) => {
          const row = this.tables[table][id];
          return owners.has(`${table}:${id}`) || row?.introducedAt === index || row !== undefined && "closedAt" in row && row.closedAt === index;
        } });
        for (const fact of line.facts) {
          const descriptor = FACT_CATALOG[fact.type];
          const table = ownerTables[descriptor.family as keyof typeof ownerTables];
          const id = Reflect.get(fact.data, descriptor.idField);
          if (table === undefined || typeof id !== "string" || descriptor.role !== "updates") continue;
          const row = this.tables[table][id];
          if (row === undefined || row.closedAt !== undefined) continue;
          const key = `${table}:${id}`;
          const update = this.updates.get(key) ?? { table, id, positions: new Map<string, number>() };
          update.positions.set(fact.type, index);
          this.updates.set(key, update);
        }
        for (const [key, update] of this.updates) if (this.tables[update.table][update.id] === undefined) this.updates.delete(key);
        const view = snapshotOf(this.tables);
        const deliverySteps = line.facts.some(fact => fact.type === "delivery.consumed")
          ? nativeDeliveryStepIndexes(view, line.facts.map((fact, order) => ({ ...fact, meta: { position: { line: index, index: order } } })))
          : undefined;
        const events = line.facts.flatMap((fact, factIndex): readonly ProjectionEvent[] => {
          const frame = { view, now: new Date(line.at), position: { line: index, index: factIndex },
            ...(fact.type === "delivery.consumed" ? { deliveryStepIndex: deliverySteps?.get(fact.data.deliveryId) } : {}) };
          if (fact.type !== "session.ended") return transcriptSessionEvents(fact, frame);
          const failure = sessionFailureProjection(fact.data, frame);
          return failure === undefined ? [] : [failure];
        });
        event = { type: "puffle.native.line", data: { events } };
      }
    } else {
      if (this.format === "native") throw new Error("eve_stream_mixed_protocol");
      this.format = "legacy";
      const meta = recordOf(record.meta);
      if (typeof record.type !== "string" || typeof meta?.at !== "string" || !Number.isFinite(Date.parse(meta.at))
        || record.data !== undefined && recordOf(record.data) === undefined) throw this.refused("legacy_event_shape", record);
      event = { ...record, data: record.data ?? {} } as unknown as ProjectionEvent;
    }
    this.nextIndex++;
    return { index, event };
  }
}

/** Cancels an unfinished body on bounds, timeout, parser failure or an early captured tail. */
export async function* transcriptWireRecords(response: Response, options: { readonly signal: AbortSignal; readonly maxBytes?: number }) {
  const reader = response.body?.getReader();
  if (reader === undefined) throw new Error("eve_stream_missing_body");
  const decoder = new TextDecoder();
  let buffered = "", bytes = 0;
  const abort = () => { void reader.cancel().catch(() => undefined); };
  options.signal.addEventListener("abort", abort, { once: true });
  try {
    while (true) {
      if (options.signal.aborted) throw options.signal.reason;
      const chunk = await reader.read();
      if (options.signal.aborted) throw options.signal.reason;
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (options.maxBytes !== undefined && bytes > options.maxBytes) throw new Error("eve_stream_byte_bound");
      buffered += decoder.decode(chunk.value, { stream: true });
      for (;;) {
        const newline = buffered.indexOf("\n");
        if (newline === -1) break;
        const line = buffered.slice(0, newline).trim(); buffered = buffered.slice(newline + 1);
        if (line.length === 0) continue;
        const value: unknown = JSON.parse(line);
        yield { value, bytes: Buffer.byteLength(line) };
        const control = recordOf(value)?.$eve;
        if (control === "stream.ended" || control === "stream.lease-ended") return;
      }
    }
    buffered += decoder.decode();
    if (buffered.trim().length > 0) yield { value: JSON.parse(buffered.trim()) as unknown, bytes: Buffer.byteLength(buffered) };
  } finally {
    options.signal.removeEventListener("abort", abort);
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
