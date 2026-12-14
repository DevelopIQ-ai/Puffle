export const PREVIEW_READINESS_PATH = "/.well-known/puffle-preview.json";

export function previewRunnerReadiness(environment: NodeJS.ProcessEnv = process.env) {
  const sourceCommit = environment.VERCEL_GIT_COMMIT_SHA;
  const environmentId = environment.PUFFLE_PREVIEW_ENVIRONMENT_ID;
  if (environment.VERCEL_ENV !== "preview" || !sourceCommit || !/^[a-f0-9]{40}$/u.test(sourceCommit)
    || !environmentId || !/^[a-f0-9-]{36}$/u.test(environmentId)) return null;
  let executorRunnerUrlValid = false;
  try {
    const url = new URL(environment.PUFFLE_EXECUTOR_RUNNER_URL ?? "");
    executorRunnerUrlValid = url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash;
  } catch { /* Missing or malformed configuration is not ready. */ }
  return {
    sourceCommit,
    environmentId,
    executorRunnerUrlValid,
    executorRunnerTokenPresent: Boolean(environment.PUFFLE_EXECUTOR_RUNNER_TOKEN?.trim()),
  };
}
