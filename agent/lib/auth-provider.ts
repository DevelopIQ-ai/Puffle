export type AuthProviderName = "clerk" | "selfhost";

export const SELFHOST_TOKEN_PREFIX = "puffle-session.v1.";

export function authProvider(env: NodeJS.ProcessEnv = process.env): AuthProviderName {
  const value = env.PUFFLE_AUTH_PROVIDER;
  if (value === undefined || value === "" || value === "clerk") return "clerk";
  if (value !== "selfhost") throw new Error("PUFFLE_AUTH_PROVIDER must be clerk or selfhost.");
  if (env.VERCEL !== undefined) throw new Error("Self-host authentication is not supported on Vercel.");
  if (env.PUFFLE_SINGLE_TENANT !== undefined && env.PUFFLE_SINGLE_TENANT !== "" && env.PUFFLE_SINGLE_TENANT !== "1") {
    throw new Error("Self-host authentication requires single-workspace mode.");
  }
  return "selfhost";
}

export function assertConsoleAuthProvider(env: NodeJS.ProcessEnv = process.env): void {
  const provider = authProvider(env);
  const client = env.NEXT_PUBLIC_PUFFLE_AUTH_PROVIDER || "clerk";
  if (provider !== client) throw new Error("PUFFLE_AUTH_PROVIDER and NEXT_PUBLIC_PUFFLE_AUTH_PROVIDER must match.");
}

export function selfhostClerkRole(role: string): "org:admin" | "org:member" {
  if (role === "owner" || role === "admin") return "org:admin";
  if (role === "member") return "org:member";
  throw new Error("Unsupported self-host member role.");
}

export function selfhostClerkPermissions(role: string): string[] {
  return selfhostClerkRole(role) === "org:admin"
    ? ["org:sys_memberships:manage", "org:sys_profile:manage", "org:sys_domains:manage", "org:sys_profile:delete"]
    : [];
}
