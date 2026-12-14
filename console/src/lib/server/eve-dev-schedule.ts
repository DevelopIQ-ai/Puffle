type ScheduleFetch = typeof fetch;

export interface DispatchOptions {
  nodeEnv?: string;
  fetcher?: ScheduleFetch;
}

/**
 * Wake the codex-login schedule as soon as a user starts a personal Codex
 * connection. In production the console forwards its Clerk session token to the
 * runtime's trigger route so the agent service runs the schedule immediately.
 * In development the local eve runtime's dev schedule route is used directly.
 */
export async function dispatchCodexLoginSchedule(
  origin: string,
  sessionToken?: string,
  options: DispatchOptions = {},
): Promise<void> {
  const nodeEnv = options.nodeEnv ?? process.env.NODE_ENV;
  const fetcher = options.fetcher ?? fetch;

  if (nodeEnv !== "development" && sessionToken !== undefined && sessionToken.length > 0) {
    const url = new URL("/eve/v1/codex-connections/trigger", origin);
    try {
      const response = await fetcher(url, {
        method: "POST",
        headers: { Authorization: `Bearer ${sessionToken}` },
      });
      if (!response.ok) console.warn(`codex-connections trigger returned ${response.status}`);
    } catch {
      console.warn("codex-connections trigger could not be dispatched");
    }
    return;
  }

  if (nodeEnv !== "development") return;

  const url = new URL("/eve/v1/dev/schedules/codex-logins", origin);
  // The dev route waits for the entire device ceremony. Its local server stays
  // alive, so start it in the background and let the UI poll for the challenge.
  // Awaiting it here would hide the device code until after sign-in completes.
  void fetcher(url, { method: "POST" })
    .then((response) => {
      if (!response.ok) console.warn(`eve dev schedule codex-logins returned ${response.status}`);
    })
    .catch(() => console.warn("eve dev schedule codex-logins could not be dispatched"));
}

/**
 * Wake the codex-revocations schedule immediately after a user disconnects a
 * personal Codex account. The runtime will run the revocation worker in the
 * background and the console can poll until the account reads as disconnected.
 */
export async function dispatchCodexRevocationSchedule(
  origin: string,
  sessionToken?: string,
  options: DispatchOptions = {},
): Promise<void> {
  const nodeEnv = options.nodeEnv ?? process.env.NODE_ENV;
  const fetcher = options.fetcher ?? fetch;

  if (nodeEnv !== "development" && sessionToken !== undefined && sessionToken.length > 0) {
    const url = new URL("/eve/v1/codex-connections/revoke", origin);
    try {
      const response = await fetcher(url, {
        method: "POST",
        headers: { Authorization: `Bearer ${sessionToken}` },
      });
      if (!response.ok) console.warn(`codex-connections revoke returned ${response.status}`);
    } catch {
      console.warn("codex-connections revoke could not be dispatched");
    }
    return;
  }

  if (nodeEnv !== "development") return;

  const url = new URL("/eve/v1/dev/schedules/codex-revocations", origin);
  void fetcher(url, { method: "POST" })
    .then((response) => {
      if (!response.ok) console.warn(`eve dev schedule codex-revocations returned ${response.status}`);
    })
    .catch(() => console.warn("eve dev schedule codex-revocations could not be dispatched"));
}
