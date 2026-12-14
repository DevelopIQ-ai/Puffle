import { useCallback, useEffect, useRef, useState } from "react";
import { listChannels, listConnections, listSlackChannels, type SlackChannel } from "@/lib/console-api";

export type DestinationAccount = {
  id: string;
  routingId: string;
  kind: "connection" | "workspace";
  label: string;
  personal: boolean;
  type: "slack" | "email";
};

export type SlackChannelState = {
  status: "loading" | "ready" | "error";
  channels: SlackChannel[];
};

export type InventoryStatus = "loading" | "ready" | "error";

export type DestinationInventory = ReturnType<typeof useDestinationAccounts>;

/**
 * The accounts an automation can deliver to, refreshed when
 * the window regains focus so a newly connected workspace appears.
 */
export function useDestinationAccounts(allowPersonalEmailAccounts: boolean | null = false) {
  const [accounts, setAccounts] = useState<DestinationAccount[]>([]);
  const [status, setStatus] = useState<InventoryStatus>("loading");
  const generation = useRef(0);
  const loaded = useRef(false);
  const reload = useCallback(async () => {
    const current = ++generation.current;
    // Only the first load is visible. Refreshes on focus keep the current
    // list on screen and swap in the new one when it arrives.
    if (!loaded.current) setStatus("loading");
    const [connectionResult, channelResult] = await Promise.allSettled([listConnections(), listChannels()]);
    const next: DestinationAccount[] = [];
    if (channelResult.status === "fulfilled") {
      const slack = channelResult.value.find((channel) => channel.id === "slack");
      for (const workspace of slack?.workspaces ?? []) {
        if (!workspace.connected) continue;
        next.push({
          id: `workspace:${workspace.id}`,
          routingId: workspace.id,
          kind: "workspace",
          label: workspace.name,
          personal: false,
          type: "slack",
        });
      }
    }
    if (connectionResult.status === "fulfilled" && connectionResult.value.external.status === "ready") {
      for (const item of connectionResult.value.external.integrations) {
        const identity = `${item.slug} ${item.label ?? ""}`;
        const type = /slack/i.test(identity) ? "slack"
          : /(email|mail|gmail|outlook)/i.test(identity) ? "email" : null;
        if (type === null) continue;
        for (const account of item.connections) {
          if (account.owner !== "org" && account.owner !== "user") continue;
          if (account.invocationEnabled === false) continue;
          const label = account.label && account.label.toLowerCase() !== (item.label ?? item.slug).toLowerCase()
            ? account.label
            : account.owner === "org"
              ? `Organization ${item.label ?? item.slug}`
              : `${account.addedBy?.name ?? "Personal"} ${item.label ?? item.slug}`;
          const routingId = `${item.slug}.${account.owner}.${account.name}`;
          next.push({
            id: `connection:${routingId}`,
            routingId,
            kind: "connection",
            label,
            personal: account.owner === "user",
            type,
          });
        }
      }
    }
    if (current !== generation.current) return;
    const labelCounts = new Map<string, number>();
    for (const account of next) {
      const key = `${account.type}:${account.label.trim().toLowerCase()}`;
      labelCounts.set(key, (labelCounts.get(key) ?? 0) + 1);
    }
    const labelled = next.map((account) => {
      const key = `${account.type}:${account.label.trim().toLowerCase()}`;
      if (labelCounts.get(key) === 1) return account;
      const source = account.kind === "workspace" ? "Native Slack" : "Tool account";
      return { ...account, label: `${account.label} (${source})` };
    });
    const externalFailed = connectionResult.status === "fulfilled" && connectionResult.value.external.status === "failed";
    const nextStatus: InventoryStatus =
      connectionResult.status === "rejected" || channelResult.status === "rejected" || externalFailed ? "error" : "ready";
    loaded.current = true;
    setAccounts(labelled);
    setStatus(nextStatus);
  }, []);
  useEffect(() => {
    void reload();
    const refresh = () => void reload();
    window.addEventListener("focus", refresh);
    return () => {
      generation.current += 1;
      window.removeEventListener("focus", refresh);
    };
  }, [reload]);
  // While ownership is unknown (still loading, or its request failed) shared
  // accounts stay available and only personal email senders wait, so the
  // picker never hangs on a members request that will not come back.
  const selectable = accounts.filter((account) => account.type !== "email" || !account.personal || allowPersonalEmailAccounts === true);
  return { accounts: selectable, status,
    emailReady: selectable.some((account) => account.type === "email"), reload };
}

/** Channels the bot has joined in each native Slack workspace in use. */
export function useSlackChannels(workspaceIds: readonly string[]) {
  const [channels, setChannels] = useState<Record<string, SlackChannelState>>({});
  const generations = useRef<Record<string, number>>({});
  const requests = useRef<Record<string, Promise<void> | undefined>>({});
  const load = useCallback((workspaceId: string): Promise<void> => {
    const existing = requests.current[workspaceId];
    if (existing) return existing;
    const generation = (generations.current[workspaceId] ?? 0) + 1;
    generations.current[workspaceId] = generation;
    setChannels((current) => ({
      ...current,
      [workspaceId]: { status: "loading", channels: current[workspaceId]?.channels ?? [] },
    }));
    const request = (async () => {
      try {
        const next = await listSlackChannels(workspaceId);
        if (generations.current[workspaceId] !== generation) return;
        setChannels((current) => ({ ...current, [workspaceId]: { status: "ready", channels: next } }));
      } catch {
        if (generations.current[workspaceId] !== generation) return;
        setChannels((current) => ({
          ...current,
          [workspaceId]: { status: "error", channels: current[workspaceId]?.channels ?? [] },
        }));
      }
    })();
    requests.current[workspaceId] = request;
    const clear = () => {
      if (requests.current[workspaceId] === request) delete requests.current[workspaceId];
    };
    void request.then(clear, clear);
    return request;
  }, []);
  const key = [...new Set(workspaceIds)].sort().join(",");
  useEffect(() => {
    const ids = key ? key.split(",") : [];
    for (const workspaceId of ids) void load(workspaceId);
    const refresh = () => {
      for (const workspaceId of ids) void load(workspaceId);
    };
    window.addEventListener("focus", refresh);
    return () => {
      for (const workspaceId of ids) {
        generations.current[workspaceId] = (generations.current[workspaceId] ?? 0) + 1;
        delete requests.current[workspaceId];
      }
      window.removeEventListener("focus", refresh);
    };
  }, [load, key]);
  return { channels, load };
}
