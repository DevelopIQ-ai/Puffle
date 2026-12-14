/**
 * Which shell every chat runs in. One deployment runs one kind of sandbox, so
 * a chat is never quietly moved between kinds.
 *
 * - `daytona`: each verified session gets its retained, billed Daytona
 *   computer, and a refused computer fails the turn with the reason.
 * - `vercel`: every chat runs on Eve's default backend, which is Vercel
 *   Sandbox when hosted and the best local runtime otherwise. Daytona is not
 *   contacted even when its key is present.
 * - `justbash`: the opt-in lightweight local shell for development.
 *
 * `PUFFLE_SANDBOX_BACKEND` selects explicitly. Absent, the deployment is
 * `daytona` when `DAYTONA_API_KEY` is set and `vercel` otherwise.
 */
export type SandboxBackendChoice = "daytona" | "vercel" | "justbash";

export type SandboxBackendEnv = Readonly<Record<string, string | undefined>>;

export function resolveSandboxBackendChoice(env: SandboxBackendEnv = process.env): SandboxBackendChoice {
  if (env.PUFFLE_DEV_SANDBOX === "justbash") return "justbash";
  const daytonaConfigured = typeof env.DAYTONA_API_KEY === "string" && env.DAYTONA_API_KEY.length > 0;
  const requested = (env.PUFFLE_SANDBOX_BACKEND ?? "").trim().toLowerCase();
  if (requested === "") return daytonaConfigured ? "daytona" : "vercel";
  if (requested === "vercel") return "vercel";
  if (requested === "daytona") {
    if (!daytonaConfigured) {
      throw new Error("PUFFLE_SANDBOX_BACKEND=daytona requires DAYTONA_API_KEY");
    }
    return "daytona";
  }
  throw new Error(`PUFFLE_SANDBOX_BACKEND must be "daytona" or "vercel", not "${requested}"`);
}
