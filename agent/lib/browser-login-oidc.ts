type BrowserCdpTransport = (method: string, params?: Record<string, unknown>, targetId?: string) => Promise<Record<string, unknown> | null>;

export interface BrowserOidcBinding { applicationOrigin: string; clientId: string }
export interface BrowserAccountExpectation {
  origin: string;
  account: string;
  oidc?: BrowserOidcBinding;
}

/** Recover the actual authorization request for an already-open private tab.
 * This also lets in-progress sign-ins survive a code upgrade without asking
 * the person to enter their credentials again. */
export async function bindPrivateOidcReturn(send: BrowserCdpTransport, target: string, expected: BrowserAccountExpectation, currentUrl: string): Promise<void> {
  if (expected.oidc) return;
  let current: URL;
  try { current = new URL(currentUrl); } catch { return; }
  if (current.origin === expected.origin || current.protocol !== "https:") return;
  const history = await send("Page.getNavigationHistory", undefined, target);
  if (!Array.isArray(history?.entries) || history.entries.length > 100 || !Number.isInteger(history.currentIndex)
    || Number(history.currentIndex) < 0 || Number(history.currentIndex) >= history.entries.length) return;
  for (const entry of history.entries.slice(0, Number(history.currentIndex) + 1).reverse()) {
    try {
      const url = new URL(entry.url);
      if (url.origin !== expected.origin) continue;
      const redirect = url.searchParams.get("redirect_uri"), clientId = url.searchParams.get("client_id");
      if (!redirect || !clientId || clientId.length > 256) return;
      const destination = new URL(redirect);
      if (destination.protocol !== "https:" || destination.username || destination.password || destination.origin !== current.origin) return;
      expected.oidc = { applicationOrigin: destination.origin, clientId };
      return;
    } catch { return; }
  }
}
