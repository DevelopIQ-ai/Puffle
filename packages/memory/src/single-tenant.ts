import { CONNECTION_VARIABLES } from "./db";

export function singleTenantMode(env: NodeJS.ProcessEnv = process.env): boolean {
  const declared = env.PUFFLE_SINGLE_TENANT;
  if (declared !== undefined && declared !== "") return declared === "1";
  return env.PUFFLE_AUTH_PROVIDER === "selfhost";
}

export function memoryDatabaseConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return CONNECTION_VARIABLES.some((name) => Boolean(env[name]));
}

export class TenantCapacityError extends Error {
  constructor() {
    super("this deployment already has a workspace");
    this.name = "TenantCapacityError";
  }
}
