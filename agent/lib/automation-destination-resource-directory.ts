import {
  hasNativeSlackCredential as hasChannelSecret,
  nativeSlackBindings as listBindings
} from "./native-slack-installation.ts";
import {
  listSlackWorkspaceChannels,
  type SlackChannelDirectoryResult,
} from "./slack-delivery.ts";
import {
  AUTOMATION_DESTINATION_RESOLUTION_POLICY,
  resolveResourceCandidates,
  type ResourceCandidate,
  type ResourceResolution,
} from "./resource-resolution.ts";

export interface AutomationDestinationRoute extends ResourceCandidate {}

export interface AutomationDestinationResource extends ResourceCandidate {
  name?: string;
  private?: boolean;
}

export interface AutomationDestinationResourceDirectoryRequest {
  orgId: string;
  routeId?: string;
}

export type AutomationDestinationResourceDirectoryResult =
  | {
      ok: true;
      destination: string;
      routes: AutomationDestinationRoute[];
      route: AutomationDestinationRoute;
      resources: AutomationDestinationResource[];
      selection: ResourceResolution<AutomationDestinationResource>;
      questionOptions: AutomationDestinationResource[];
      requiresExplicitSelection: true;
      instruction: string;
    }
  | {
      ok: false;
      destination?: string;
      code: string;
      message: string;
      routes?: AutomationDestinationRoute[];
      selection?: ResourceResolution<AutomationDestinationRoute>;
      questionOptions?: AutomationDestinationRoute[];
      instruction?: string;
    };

export interface AutomationDestinationResourceDirectoryAdapter {
  type: string;
  version: number;
  discover(input: AutomationDestinationResourceDirectoryRequest): Promise<AutomationDestinationResourceDirectoryResult>;
}

export function createAutomationDestinationResourceDirectoryRegistry(
  adapters: AutomationDestinationResourceDirectoryAdapter[],
) {
  const available = new Map<string, AutomationDestinationResourceDirectoryAdapter>();
  for (const adapter of adapters) {
    const key = `${adapter.type}:${adapter.version}`;
    if (available.has(key)) throw new Error(`duplicate agent destination directory ${key}`);
    available.set(key, adapter);
  }
  return {
    discover(destination: string, input: AutomationDestinationResourceDirectoryRequest) {
      const adapter = available.get(`${destination}:1`);
      if (adapter) return adapter.discover(input);
      return Promise.resolve({
        ok: false as const,
        code: "destination_directory_unavailable",
        destination,
        message: "This destination does not expose a native resource directory here.",
        instruction: "Use the connected provider's live resource inventory when it has one. Do not invent resource choices."
      });
    }
  };
}

export interface NativeSlackDestinationResourceDirectoryDependencies {
  listBindings: typeof listBindings;
  hasChannelSecret: typeof hasChannelSecret;
  listSlackWorkspaceChannels: typeof listSlackWorkspaceChannels;
}

const nativeSlackDependencies: NativeSlackDestinationResourceDirectoryDependencies = {
  listBindings,
  hasChannelSecret,
  listSlackWorkspaceChannels,
};

function nativeSlackRoute(
  routes: AutomationDestinationRoute[],
  selection: ResourceResolution<AutomationDestinationRoute>,
  routeId: string | undefined,
): { route: AutomationDestinationRoute } | Exclude<AutomationDestinationResourceDirectoryResult, { ok: true }> {
  if (selection.status === "missing") {
    return {
      ok: false,
      code: "slack_not_connected",
      message: "Slack is not connected. Connect Slack before choosing a channel.",
      routes,
      selection,
    };
  }
  if (routeId !== undefined) {
    const route = routes.find(candidate => candidate.id.toLowerCase() === routeId.toLowerCase());
    if (route) return { route };
    return {
      ok: false,
      code: "slack_workspace_not_found",
      message: "That Slack workspace is not connected.",
      routes,
      selection,
    };
  }
  if (selection.status === "resolved") return { route: selection.resource };
  return {
    ok: false,
    code: "slack_workspace_selection_required",
    message: "Choose which connected Slack workspace to use first.",
    routes,
    selection,
    questionOptions: selection.candidates,
  };
}

function slackDirectoryFailure(
  result: Exclude<SlackChannelDirectoryResult, { ok: true }>,
  routes: AutomationDestinationRoute[],
  selection: ResourceResolution<AutomationDestinationRoute>,
): AutomationDestinationResourceDirectoryResult {
  return {
    ...result,
    destination: "slack",
    routes,
    selection,
  };
}

/**
 * Slack owns its own live inventory implementation. The rest of automation
 * authoring only knows that a destination offers routes and stable resources.
 */
export function createNativeSlackDestinationResourceDirectory(
  dependencies: NativeSlackDestinationResourceDirectoryDependencies = nativeSlackDependencies,
): AutomationDestinationResourceDirectoryAdapter {
  return {
    type: "slack",
    version: 1,
    async discover({ orgId, routeId }) {
      let bindings: Awaited<ReturnType<typeof listBindings>>;
      try {
        const slackBindings = (await dependencies.listBindings(orgId)).filter(binding => binding.channel === "slack");
        const active = await Promise.all(slackBindings.map(async binding => ({
          binding,
          active: await dependencies.hasChannelSecret("slack", binding.externalId),
        })));
        bindings = active.filter(candidate => candidate.active).map(candidate => candidate.binding);
      } catch {
        return {
          ok: false,
          destination: "slack",
          code: "slack_channel_lookup_failed",
          message: "Slack channels could not be checked right now. Try again.",
        };
      }

      const routes = bindings.map(binding => ({
        id: binding.externalId,
        label: binding.displayName ?? binding.externalId,
      }));
      const routeSelection = resolveResourceCandidates("Slack workspace", routes);
      const selected = nativeSlackRoute(routes, routeSelection, routeId);
      if (!("route" in selected)) return selected;

      const directory = await dependencies.listSlackWorkspaceChannels(orgId, selected.route.id);
      if (!directory.ok) return slackDirectoryFailure(directory, routes, routeSelection);

      const resources = directory.channels.map(channel => ({
        id: channel.id,
        label: `#${channel.name}${channel.private ? " (private)" : ""}`,
        name: channel.name,
        private: channel.private,
      }));
      const selection = resolveResourceCandidates("Slack channel", resources);
      return {
        ok: true,
        destination: "slack",
        routes,
        route: { id: directory.workspaceId, label: selected.route.label },
        resources,
        selection,
        questionOptions: resources,
        requiresExplicitSelection: true,
        instruction: selection.status === "missing"
          ? `${AUTOMATION_DESTINATION_RESOLUTION_POLICY.noDeliveryRequested} For requested Slack delivery, Puffle is not currently in any Slack channels. Invite it to a channel, then check again.`
          : `${AUTOMATION_DESTINATION_RESOLUTION_POLICY.noDeliveryRequested} ${AUTOMATION_DESTINATION_RESOLUTION_POLICY.rule} For requested Slack delivery, if the person did not already name one returned channel, ask them to make one explicit destination choice from questionOptions before saving. Even one available channel does not establish intent. Do not offer free text.`,
      };
    },
  };
}

export const directAutomationDestinationResourceDirectoryRegistry =
  createAutomationDestinationResourceDirectoryRegistry([
    createNativeSlackDestinationResourceDirectory(),
  ]);
