import type { ConsoleChatGoalDispatch } from "@puffle/memory";
import { eveInternalConnection, type EveInternalConnection } from "./eve-internal-connection.ts";
import { goalDispatchMarker } from "./goal-dispatch-marker.ts";

const GOAL_DISPATCH_TIMEOUT_MS = 5_000;

type Environment = Readonly<Record<string, string | undefined>>;

export type GoalDispatchConnection = EveInternalConnection;

export interface PreparedGoalDispatch {
  readonly fetch: typeof globalThis.fetch;
  readonly url: URL;
  readonly init: RequestInit;
}

export class GoalDispatchTransportError extends Error {
  readonly ambiguous: true;

  constructor(message: string) {
    super(message);
    this.name = "GoalDispatchTransportError";
    this.ambiguous = true;
  }
}

/** Resolves the one internal route that may receive raw goal dispatch capabilities. */
export function goalDispatchConnection(env: Environment = process.env): GoalDispatchConnection | null {
  return eveInternalConnection(env);
}

function required(value: string, label: string): string {
  if (!value || value.length > 500 || /[\0\r\n]/.test(value)) throw new Error(`${label} is invalid`);
  return value;
}

function safeVersion(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${label} is invalid`);
  return value;
}

export function prepareGoalDispatchTurn(input: {
  orgId: string;
  dispatch: ConsoleChatGoalDispatch;
  reservationToken: string;
  claimToken: string;
  connection: GoalDispatchConnection;
  message?: string;
  fetch?: typeof globalThis.fetch;
}): PreparedGoalDispatch {
  const orgId = required(input.orgId, "orgId");
  const { dispatch } = input;
  if (dispatch.orgId !== orgId) throw new Error("dispatch does not belong to this organization");
  const sessionId = required(dispatch.sessionId, "sessionId");
  const dispatchId = required(dispatch.dispatchId, "dispatchId");
  const reservationToken = required(input.reservationToken, "reservationToken");
  const claimToken = required(input.claimToken, "claimToken");
  const path = `/eve/v1/session/${encodeURIComponent(sessionId)}`;
  const url = new URL(path, input.connection.host);
  const body = JSON.stringify({
    message: input.message ?? goalDispatchMarker(dispatchId),
    turnPolicy: "queue"
  });
  return {
    fetch: input.fetch ?? globalThis.fetch,
    url,
    init: {
      method: "POST",
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(GOAL_DISPATCH_TIMEOUT_MS),
      headers: {
        authorization: `Bearer ${input.connection.bearer}`,
        "content-type": "application/json",
        "x-puffle-org": orgId,
        "x-puffle-goal-dispatch-id": dispatchId,
        "x-puffle-goal-reservation-token": reservationToken,
        "x-puffle-goal-claim-token": claimToken,
        "x-puffle-goal-session-id": sessionId,
        "x-puffle-goal-session-generation": String(safeVersion(dispatch.sessionGeneration, "sessionGeneration")),
        "x-puffle-goal-state-version": String(safeVersion(dispatch.stateVersion, "stateVersion")),
        "x-puffle-goal-goal-state-version": String(safeVersion(dispatch.goalStateVersion, "goalStateVersion"))
      },
      body
    }
  };
}

/**
 * Starts the one non-idempotent HTTP operation. Callers must complete all
 * database and request preparation before entering this boundary.
 */
export async function sendPreparedGoalDispatch(input: PreparedGoalDispatch): Promise<void> {
  let response: Response;
  try {
    response = await input.fetch(input.url, input.init);
  } catch {
    throw new GoalDispatchTransportError("goal dispatch response was not received");
  }
  if (response.status !== 202) {
    throw new GoalDispatchTransportError("goal dispatch was not accepted");
  }
}

export async function dispatchGoalTurn(input: {
  orgId: string;
  dispatch: ConsoleChatGoalDispatch;
  reservationToken: string;
  claimToken: string;
  connection: GoalDispatchConnection;
  message?: string;
  fetch?: typeof globalThis.fetch;
}): Promise<void> {
  await sendPreparedGoalDispatch(prepareGoalDispatchTurn(input));
}
