export function slackCallbackUrl(requestUrl: string, error: string | null, teamName?: string): URL {
  const url = new URL("/", new URL(requestUrl).origin);
  url.searchParams.set("view", "connections");
  if (error !== null) url.searchParams.set("error", error);
  else url.searchParams.set("slack", teamName ?? "connected");
  return url;
}
