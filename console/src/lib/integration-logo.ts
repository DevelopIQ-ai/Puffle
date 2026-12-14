// Icon addresses for a custom plugin, from its public host only.

import { getDomain } from "tldts";

// Sharpest first.
const ICON_PATHS = ["/apple-touch-icon.png", "/favicon.svg", "/favicon.ico"];

// A tenant on `acme.github.io` owns that name, not the platform.
const SUFFIX_RULES = { allowPrivateDomains: true } as const;

const PRIVATE_SUFFIXES = [".local", ".localhost", ".internal", ".test", ".invalid", ".example"];

const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

// Icons served by the console's link preview route.
const PROXIED_ICON_PREFIX = "/api/link-preview/image?url=";

/** Icon addresses to try, best first. */
export function logoCandidates(address: string | null | undefined): string[] {
  const hosts = logoHosts(address);
  return ICON_PATHS.flatMap(path => hosts.map(host => `https://${host}${path}`));
}

/** Homepages whose declared icon is the fallback. */
export function declaredLogoPages(address: string | null | undefined): string[] {
  return logoHosts(address).map(host => `https://${host}/`);
}

export function isProxiedIcon(src: string): boolean {
  if (!src.startsWith(PROXIED_ICON_PREFIX)) return false;
  try {
    const target = new URL(src, "https://console.invalid").searchParams.get("url");
    const protocol = new URL(target ?? "").protocol;
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}

// Brand site first, then the plugin's own host.
function logoHosts(address: string | null | undefined): string[] {
  const host = publicHost(address);
  if (host === null) return [];
  const apex = apexOf(host);
  return apex === host ? [host] : [apex, host];
}

/** A host the browser may fetch a picture from, or null. */
export function publicHost(address: string | null | undefined): string | null {
  if (!address?.trim()) return null;
  let parsed: URL;
  try {
    parsed = new URL(address.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
  if (parsed.username !== "" || parsed.password !== "") return null;
  const host = parsed.hostname.toLowerCase().replace(/\.+$/u, "");
  if (!host.includes(".") || IPV4.test(host) || host.includes(":")) return null;
  if (PRIVATE_SUFFIXES.some(suffix => host.endsWith(suffix))) return null;
  return getDomain(host, SUFFIX_RULES) === null ? null : host;
}

/** The registered name under a host, per the public suffix list. */
export function apexOf(host: string): string {
  return getDomain(host, SUFFIX_RULES) ?? host;
}
