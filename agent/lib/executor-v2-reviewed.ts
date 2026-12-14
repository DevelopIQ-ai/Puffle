/**
 * Puffle's reviewed connector definitions, and whether a call runs one.
 *
 * A remote MCP server's read-only hint is never authorization evidence on its
 * own. It counts when the exact deployment a call is pinned to carries the
 * source Puffle generates for one of its own official MCP registrations, so the
 * endpoint and tool surface are the ones Puffle reviewed. Stdio wrappers only
 * pin a transport: their tool effects still need protocol evidence or permission.
 */
import { isDeepStrictEqual } from "node:util";
import {
  connectorAppBySlug,
  connectorSource,
  langfuseV2Template,
  v2TemplateForRegistration,
  PUFFLE_OWNER,
  type TenantExecutor,
  type ToolCallContext,
  type V2ConnectorTemplate,
} from "@puffle/executor";
import { LANGFUSE_CLOUD_REGIONS, officialRegistration } from "./official-registrations.ts";
import { composioRegistration, composioTemplate } from "./composio.ts";

/** The official connector definition as a v2 source template, when one exists. */
export function v2ConnectorTemplate(
  integration: string,
  options: { langfuse?: string } = {}
): V2ConnectorTemplate | null {
  const composio = composioRegistration(integration);
  if (composio !== null) return composioTemplate(composio);
  if (integration === "langfuse") return langfuseV2Template(LANGFUSE_CLOUD_REGIONS);
  const official = officialRegistration(integration);
  if (official === null) return null;
  return v2TemplateForRegistration(official);
}

export async function reviewedMcpSource(slug: string, files: readonly { path: string; content: string }[]): Promise<boolean> {
  const registration = officialRegistration(slug);
  if (registration?.kind !== "mcp" || registration.transport !== "remote") return false;
  return reviewedConnectorSource(slug, files);
}

export async function reviewedConnectorSource(slug: string, files: readonly { path: string; content: string }[]): Promise<boolean> {
  const registration = officialRegistration(slug);
  if (!registration || registration.kind !== "openapi" && (registration.kind !== "mcp" || registration.transport !== "remote")) return false;
  const template = v2ConnectorTemplate(slug);
  if (template === null) return false;
  const expected = await connectorSource(template);
  const ordered = (source: readonly { path: string; content: string }[]) =>
    source.map(({ path, content }) => ({ path, content })).sort((a, b) => a.path.localeCompare(b.path));
  return isDeepStrictEqual(ordered(files), ordered(expected.files));
}

// A deployment's source never changes, so its verdict is kept per org and
// deployment. A lookup that fails is not kept and counts as unreviewed.
const REVIEWED_DEPLOYMENT_LIMIT = 256;
const reviewedDeployments = new Map<string, boolean>();

export async function reviewedMcpDeployment(executor: TenantExecutor["executor"], orgId: string, connector: string,
  deployment: string): Promise<boolean> {
  const registration = officialRegistration(connector);
  if (registration?.kind !== "mcp" || registration.transport !== "remote") return false;
  return reviewedConnectorDeployment(executor, orgId, connector, deployment);
}

export async function reviewedConnectorDeployment(executor: TenantExecutor["executor"], orgId: string, connector: string,
  deployment: string): Promise<boolean> {
  const registration = officialRegistration(connector);
  if (!registration || registration.kind !== "openapi" && (registration.kind !== "mcp" || registration.transport !== "remote")) return false;
  const key = `${orgId}\0${connector}\0${deployment}`;
  const known = reviewedDeployments.get(key);
  if (known !== undefined) return known;
  let reviewed: boolean;
  try {
    const app = await connectorAppBySlug(executor, connector);
    if (app === undefined) return false;
    const source = await executor.apps.source({ app: app.id as never, owner: PUFFLE_OWNER as never, deployment: deployment as never });
    reviewed = await reviewedConnectorSource(connector, source.files);
  } catch {
    return false;
  }
  if (reviewedDeployments.size >= REVIEWED_DEPLOYMENT_LIMIT) reviewedDeployments.delete(reviewedDeployments.keys().next().value!);
  reviewedDeployments.set(key, reviewed);
  return reviewed;
}

/**
 * The call's context, marked `readOnlyReviewed` when the server says the tool
 * only reads and the deployment the call is pinned to is Puffle's reviewed
 * definition. Everything else comes back unchanged.
 */
export async function withReviewedReadHint<C extends ToolCallContext>(
  executor: TenantExecutor["executor"] | null, orgId: string, context: C
): Promise<C & { readOnlyReviewed?: boolean }> {
  if (executor === null || context.readOnly !== true || context.readOnlyVerified === true
    || context.destructive === true || context.deployment === undefined) return context;
  return await reviewedMcpDeployment(executor, orgId, context.connector, String(context.deployment))
    ? { ...context, readOnlyReviewed: true }
    : context;
}
