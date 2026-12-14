import { officialRegistration } from "./official-registrations.ts";

/** Names people and older accounts use for a reviewed first-party route. */
const aliases: Record<string, { slug: string }> = {
  "gmail-api": { slug: "gmail-composio" },
  "google-drive-api": { slug: "google-drive-composio" },
  "google-calendar-api": { slug: "google-calendar-composio" },
  calendar: { slug: "google-calendar-composio" },
  gcal: { slug: "google-calendar-composio" },
  "google-mail": { slug: "gmail-composio" },
  "google-calendar": { slug: "google-calendar-composio" },
  gmail: { slug: "gmail-composio" },
  drive: { slug: "google-drive-composio" },
  "google-drive": { slug: "google-drive-composio" },
};

/** The reviewed service a short name such as `calendar` stands for, or null when it is not an alias. */
export function integrationAliasTarget(service: string): string | null {
  return Object.hasOwn(aliases, service) ? aliases[service]!.slug : null;
}

/** A registered service has an authoritative connection route without web discovery. */
export function nativeConnectionRoute(service: string) {
  const slug = integrationAliasTarget(service) ?? service;
  const registration = officialRegistration(slug);
  if (registration === null || registration.kind === "mcp" && registration.transport === "stdio") return null;
  return {
    slug,
    label: registration.name,
    protocol: slug.endsWith("-composio") ? "api" as const : registration.kind === "mcp" ? "mcp" as const : "api" as const,
    nextAction: `Call workspace connection_connect with integration ${slug}. This built-in route already has a reviewed definition. Provider authorization may still be required; do not report a connection or working tools until live verification succeeds.`,
  };
}
