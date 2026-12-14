export function usablePluginConnection(
  integration: { slug: string },
  connection: { invocationEnabled?: boolean; oauth?: boolean; providerHealth?: { reason: string; authenticationRejected?: boolean } }
): boolean {
  return connection.invocationEnabled !== false && connection.providerHealth?.reason !== "unauthorized"
    && connection.providerHealth?.authenticationRejected !== true
    && (integration.slug !== "granola" || connection.oauth === true);
}
