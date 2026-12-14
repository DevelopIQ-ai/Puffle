/** Deployment target, not NODE_ENV: optimized preview builds are not production. */
export function errorAlertEnvironment(env: NodeJS.ProcessEnv = process.env): string {
  return env.VERCEL_TARGET_ENV ?? env.VERCEL_ENV ?? "development";
}

export function isErrorAlertWebhook(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.hostname === "hooks.slack.com" && !url.port
      && !url.username && !url.password && !url.search && !url.hash
      && /^\/services\/[^/]+\/[^/]+\/[^/]+$/.test(url.pathname);
  } catch { return false; }
}

/**
 * Account errors and accountless operator notices must use distinct
 * destinations. Product notices (connection health a product owner acts on)
 * have their own channel and never fall back to the executor one.
 */
export function errorAlertWebhook(
  env: NodeJS.ProcessEnv = process.env,
  source: "incident" | "executor" | "operator" | "product" = "incident"
): string | undefined {
  const production = env.PUFFLE_PRODUCTION_ERROR_SLACK_WEBHOOK_URL?.trim();
  const legacy = env.PUFFLE_ERRORS_SLACK_WEBHOOK_URL?.trim();
  const executor = env.PUFFLE_EXECUTOR_ALERT_SLACK_WEBHOOK_URL?.trim();
  const development = env.PUFFLE_DEV_ERROR_SLACK_WEBHOOK_URL?.trim();
  const devExecutor = env.PUFFLE_DEV_EXECUTOR_ALERT_SLACK_WEBHOOK_URL?.trim();
  const product = env.PUFFLE_PRODUCT_ALERT_SLACK_WEBHOOK_URL?.trim();
  const devProduct = env.PUFFLE_DEV_PRODUCT_ALERT_SLACK_WEBHOOK_URL?.trim();
  let value: string | undefined;
  if (errorAlertEnvironment(env) === "production") {
    value = source === "incident" ? production || legacy : source === "product" ? product : executor;
  } else {
    value = source === "incident" ? development : source === "product" ? devProduct : devExecutor;
    // Catch an accidentally copied production webhook without revealing it.
    if (value && [production, legacy, executor, product].includes(value)) return undefined;
  }
  if (source !== "incident" && value && [production, legacy, development].includes(value)) return undefined;
  return value && isErrorAlertWebhook(value) ? value : undefined;
}
