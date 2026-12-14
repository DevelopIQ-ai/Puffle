import { randomUUID } from "node:crypto";
import type { ComputeBackendCreateInput, ScopeResolution } from "./sandbox-scope.ts";
import type { ComputerFallbackReason, ProductionIncident } from "./production-incident.ts";

function fallbackReason(reason: string): ComputerFallbackReason {
  if (reason === "persistent computer identity could not be resolved") return "identity_unresolved";
  if (reason === "persistent computer ownership could not be verified") return "owner_unverified";
  if (reason === "recovered computer identity does not match the durable owner") return "recovered_identity_mismatch";
  if (reason === "recovered computer ownership could not be verified") return "recovered_owner_unverified";
  if (reason.endsWith("is not allowed a computer: add it to PUFFLE_COMPUTER_ORGS")) return "organization_not_admitted";
  if (reason === "session computers are not admitted until keyed billing is activated") return "billing_not_admitted";
  if (reason === "label mismatch") return "provider_rejected";
  return "provider_unavailable";
}

/** Build a privacy-safe incident after Daytona declined and Vercel Sandbox was selected. */
export function daytonaFallbackIncident(
  input: ComputeBackendCreateInput,
  reason: string,
  resolution: ScopeResolution
): ProductionIncident {
  const sessionId = typeof input.tags?.sessionId === "string" ? input.tags.sessionId : undefined;
  return {
    kind: "platform_failed",
    orgId: "",
    occurrenceId: randomUUID(),
    operation: "computer.action",
    failureCode: "daytona_fallback",
    ...(sessionId === undefined ? {} : { sessionId }),
    computerFallback: {
      provider: "vercel_sandbox",
      reason: fallbackReason(reason),
      scopeSource: resolution.source
    }
  };
}
