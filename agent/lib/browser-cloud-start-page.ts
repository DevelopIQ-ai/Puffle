export const CLOUD_BROWSER_START_URL = "https://www.google.com/";

export function isCloudBrowserStartPage(raw: string): boolean {
  const visited = new Set<string>();
  while (!visited.has(raw)) {
    visited.add(raw);
    if (raw === "about:blank") return true;
    const url = URL.parse(raw);
    if (url === null || url.username || url.password) return false;
    const google = url.origin === new URL(CLOUD_BROWSER_START_URL).origin || url.origin === "https://google.com";
    if (google && url.pathname === "/") return !url.searchParams.has("q");
    const consent = url.origin === "https://consent.google.com" && ["/m", "/ml", "/d"].includes(url.pathname);
    const challenge = google && (url.pathname === "/sorry" || url.pathname.startsWith("/sorry/"));
    if (!consent && !challenge) return false;
    const continuation = url.searchParams.get("continue");
    if (continuation === null) return true;
    if (url.searchParams.getAll("continue").length !== 1) return false;
    const destination = URL.parse(continuation, url.href);
    if (destination === null) return false;
    raw = destination.href;
  }
  return false;
}
