/** Authentication redirects accept a same-origin path, never a supplied origin. */
export function safeReturnBackUrl(value: string | undefined): string {
  if (!value?.startsWith("/") || value.startsWith("//") || /[\\\u0000-\u0020]/u.test(value)) return "/";
  try {
    const decoded = decodeURIComponent(value);
    if (decoded.startsWith("//") || /[\\\u0000-\u0020]/u.test(decoded)) return "/";
    const parsed = new URL(value, "https://selfhost.invalid");
    return parsed.origin === "https://selfhost.invalid" && !parsed.pathname.startsWith("//")
      ? `${parsed.pathname}${parsed.search}${parsed.hash}` : "/";
  } catch { return "/"; }
}
