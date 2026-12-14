import type { ReactElement, SVGProps } from "react";
import { GithubMark, GranolaMark, NotionMark, LinearMark, SupabaseMark, VercelMark, SlackMark, StripeMark } from "./brand-icons";
import { IntegrationLogo } from "./integration-logo";

/** An integration we have built gets its vendor's mark, where we have drawn one. */
export const connectorMarks: Record<string, (props: SVGProps<SVGSVGElement>) => ReactElement> = {
  github: GithubMark,
  granola: GranolaMark,
  notion: NotionMark,
  linear: LinearMark,
  supabase: SupabaseMark,
  vercel: VercelMark,
  "vercel-api": VercelMark,
  slack: SlackMark,
  stripe: StripeMark
};

/** Official sites supply the service's own mark without sending the browser to an arbitrary host. */
export const officialIntegrationAddresses: Record<string, string> = {
  github: "https://github.com",
  granola: "https://www.granola.ai",
  notion: "https://www.notion.so",
  linear: "https://linear.app",
  supabase: "https://supabase.com",
  vercel: "https://vercel.com",
  "vercel-api": "https://vercel.com",
  slack: "https://slack.com",
  stripe: "https://stripe.com",
  "gmail-api": "https://mail.google.com",
  "gmail-composio": "https://mail.google.com",
  "google-drive-api": "https://drive.google.com",
  "google-drive-composio": "https://drive.google.com",
  "google-calendar-api": "https://calendar.google.com",
  "google-calendar-composio": "https://calendar.google.com",
  gmail: "https://mail.google.com",
  "google-drive": "https://drive.google.com",
  "google-calendar": "https://calendar.google.com",
  sentry: "https://sentry.io",
  "trigger-dev": "https://trigger.dev",
  langfuse: "https://langfuse.com",
  composio: "https://composio.dev",
  hubspot: "https://hubspot.com",
  apify: "https://apify.com",
  firecrawl: "https://firecrawl.dev",
  tavily: "https://tavily.com",
  apollo: "https://apollo.io",
  instantly: "https://instantly.ai",
  late: "https://zernio.com",
  airtable: "https://airtable.com",
  quickbooks: "https://quickbooks.intuit.com",
  "google-chat": "https://chat.google.com",
  contacts: "https://contacts.google.com"
};

export function ConnectorBrand({ integration, name, address }: { integration: string; name: string; address?: string | null }) {
  const Mark = Object.hasOwn(connectorMarks, integration) ? connectorMarks[integration] : undefined;
  const officialAddress = Object.hasOwn(officialIntegrationAddresses, integration) ? officialIntegrationAddresses[integration] : undefined;
  const logoAddress = officialAddress ?? address;
  return <span className="flex size-7 shrink-0 items-center justify-center [&>svg]:size-full [&>img]:size-full [&>img]:object-contain">
    {Mark ? <Mark /> : <IntegrationLogo name={name} address={logoAddress} showFallback={officialAddress !== undefined} />}
  </span>;
}

/** The connector's mark in the small bordered tile a list row leads with. */
export function ConnectorTile({ integration, name }: { integration: string; name: string }) {
  return <span className="flex size-8 shrink-0 items-center justify-center rounded-[8px] border border-[#E9E9E9] dark:border-border [&>span]:size-[18px]">
    <ConnectorBrand integration={integration} name={name} />
  </span>;
}
