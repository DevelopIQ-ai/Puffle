/** Upload credentials stay in the build process, never in Next's public env. */
export function posthogBuildConfig(env: NodeJS.ProcessEnv) {
  const hosted = env.NODE_ENV === "production" && env.VERCEL === "1"
    && (env.VERCEL_ENV === "preview" || env.VERCEL_ENV === "production");
  if (!hosted) return undefined;
  for (const key of ["PUFFLE_POSTHOG_PERSONAL_API_KEY", "PUFFLE_POSTHOG_PROJECT_ID", "VERCEL_GIT_COMMIT_SHA"]) {
    if (!env[key]?.trim()) throw new Error(`${key} is required for hosted PostHog source map uploads`);
  }
  return {
    personalApiKey: env.PUFFLE_POSTHOG_PERSONAL_API_KEY!,
    projectId: env.PUFFLE_POSTHOG_PROJECT_ID!,
    host: env.PUFFLE_POSTHOG_API_HOST ?? "https://us.posthog.com",
    sourcemaps: {
      enabled: true,
      releaseName: "puffle-console",
      releaseVersion: env.VERCEL_GIT_COMMIT_SHA!,
      deleteAfterUpload: true
    }
  };
}
