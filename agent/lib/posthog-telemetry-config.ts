export interface PostHogTelemetryConfig {
  projectToken: string;
  /** A separate project for the puffle team's own sessions, so testing never lands beside customers. */
  teamProjectToken?: string;
  host: string;
  identityVersion: string;
  release: string;
}

export function postHogProjectUrl(project: "customer" | "team", env: NodeJS.ProcessEnv = process.env): string | undefined {
  const configured = project === "team" ? env.PUFFLE_POSTHOG_TEAM_PROJECT_URL : env.PUFFLE_POSTHOG_PROJECT_URL;
  const value = configured?.trim() || "";
  if (!value) return undefined;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash ||
      !(url.hostname === "posthog.com" || url.hostname.endsWith(".posthog.com")) || !/^\/project\/\d+$/u.test(url.pathname)) return undefined;
    return url.toString().replace(/\/$/u, "");
  } catch { return undefined; }
}

function approvedHost(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || url.pathname !== "/") return undefined;
    return url.hostname === "posthog.com" || url.hostname.endsWith(".posthog.com") ? url.toString().replace(/\/$/, "") : undefined;
  } catch { return undefined; }
}

/** A project token is the complete runtime setup. Without one, there is no exporter. */
export function postHogTelemetryConfig(env: NodeJS.ProcessEnv = process.env): PostHogTelemetryConfig | undefined {
  const projectToken = env.PUFFLE_POSTHOG_PROJECT_TOKEN?.trim();
  const teamProjectToken = env.PUFFLE_POSTHOG_TEAM_PROJECT_TOKEN?.trim();
  const host = approvedHost(env.PUFFLE_POSTHOG_HOST ?? "https://us.i.posthog.com");
  if (projectToken?.startsWith("phc_") !== true || host === undefined) return undefined;
  // One valid ingestion token captures every verified organization. There is
  // deliberately no mode, allowlist, or boolean feature switch.
  return {
    projectToken,
    ...(teamProjectToken?.startsWith("phc_") && teamProjectToken !== projectToken ? { teamProjectToken } : {}),
    host,
    identityVersion: "raw-v1",
    release: (env.PUFFLE_RELEASE_SHA ?? env.VERCEL_GIT_COMMIT_SHA ?? "unknown").slice(0, 128)
  };
}
