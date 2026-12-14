export function gatewayAuthEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  if (!env.PUFFLE_GATEWAY_TOKEN) return false;
  if (env.NODE_ENV === "production") return env.PUFFLE_ENABLE_GATEWAY_AUTH === "1";
  return env.PUFFLE_DISABLE_GATEWAY_AUTH !== "1";
}

export function gatewayPrincipalForRequest(
  request: Request,
  env: NodeJS.ProcessEnv = process.env
) {
  if (!gatewayAuthEnabled(env)) return null;
  const expected = env.PUFFLE_GATEWAY_TOKEN;
  const header = request.headers.get("authorization");
  if (!expected || header !== `Bearer ${expected}`) return null;
  const orgId = request.headers.get("x-puffle-org");
  if (!orgId || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(orgId)) return null;
  return {
    attributes: { orgId },
    authenticator: "puffle-gateway",
    principalId: `gateway:${orgId}`,
    principalType: "service" as const
  };
}
