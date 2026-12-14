/**
 * The plugins Puffle ships. This list is the marketplace: it is the same for
 * every workspace, it is ours to add to, and nothing a customer connected for
 * themselves belongs in it. Their own services live under "installed", read
 * from what their own executor holds.
 *
 * An entry names a service by the slug executor knows it as, so a workspace
 * that already has it lands on the same row rather than a second one.
 */

export interface OfficialPlugin {
  /** The integration slug executor uses, which is how a held one is matched. */
  slug: string;
  name: string;
  /** What Puffle does with it, in a sentence a person reads before connecting. */
  description: string;
  keywords?: string[];
  /** How to get the key this connector asks for, beside its secure fields. */
  tokenSetup?: CredentialSetup;
  /** How to create the app, and so the client ID and secret, this connector needs. */
  oauthAppSetup?: CredentialSetup;
}

/** One step a person follows in the provider's own site, in plain words. */
export interface CredentialSetupStep {
  text: string;
  /** The provider page this step happens on. */
  link?: { href: string; label: string };
  /** Shows Puffle's sign-in return address under the step, with a copy button. */
  copyRedirectUrl?: boolean;
  /** A short tag beside the step for who can do it, e.g. "Admin only". */
  badge?: string;
}

/**
 * Where to get a connector's credentials, written for someone who has never
 * made an API key: the provider's official page and a few short steps.
 */
export interface CredentialSetup {
  /** The provider's official page for these credentials. */
  href: string;
  /** What that link does, e.g. "Get an Apollo API key". */
  label: string;
  steps: readonly CredentialSetupStep[];
  /** Anything worth knowing before starting, in one sentence. */
  note?: string;
}

const PLUGINS: readonly OfficialPlugin[] = [
  {
    slug: "x",
    name: "X (Twitter)",
    description: "Search posts, read profiles and trends, and manage bookmarks and Articles with your X account.",
    keywords: ["twitter", "tweets", "posts", "social", "research", "bookmarks", "articles"],
    oauthAppSetup: {
      href: "https://developer.x.com",
      label: "Open the X Developer Console",
      note: "Requires your own X developer app and API access. Available actions depend on X's tools and your account permissions.",
      steps: [
        { text: "Copy this Redirect URL.", copyRedirectUrl: true },
        { text: "Create or open an app in the X Developer Console.", link: { href: "https://developer.x.com", label: "Open the X Developer Console" } },
        { text: "Enable OAuth 2.0 in User authentication settings. Choose Web App or Automated App or bot, and register the Redirect URL as the callback URL." },
        { text: "In Keys and tokens, copy the OAuth 2.0 Client ID and Client Secret and paste them below." },
        { text: "Continue to X and authorize the account you want Puffle to use." }
      ]
    }
  },
  {
    slug: "linear",
    name: "Linear",
    description: "create and update issues directly in your workspace.",
    keywords: ["issues", "tickets", "project"]
  },
  {
    slug: "github",
    name: "GitHub",
    description: "work with repositories, issues, pull requests and GitHub Actions.",
    keywords: ["git", "repository", "pull request", "actions", "workflow", "ci"]
  },
  {
    slug: "granola",
    name: "Granola",
    description: "read your meeting notes and what was decided in them directly in your workspace.",
    keywords: ["meetings", "notes", "transcript"]
  },
  {
    slug: "notion",
    name: "Notion",
    description: "read and write pages and databases directly in your workspace.",
    keywords: ["docs", "wiki", "pages"]
  },
  {
    slug: "stripe",
    name: "Stripe",
    description: "read customers, payments and subscriptions directly in your workspace.",
    keywords: ["payments", "billing", "invoices"]
  },
  {
    slug: "supabase",
    name: "Supabase",
    description: "query and change your project's database directly in your workspace.",
    keywords: ["postgres", "database", "sql"]
  },
  {
    slug: "vercel",
    name: "Vercel",
    description: "connect with Vercel sign-in to work with your projects and deployments.",
    keywords: ["deploy", "hosting", "preview", "oauth", "mcp"]
  },
  {
    slug: "slack",
    name: "Slack",
    description: "Search Slack messages in public channels and private channels you are in, and read the relevant threads from Puffle.",
    keywords: ["messages", "channels", "workspace", "private channels"],
    oauthAppSetup: {
      href: "https://api.slack.com/apps",
      label: "Open your Slack apps",
      note: "Puffle signs in with a Slack app your workspace creates, so it works without a Slack Marketplace listing. Create it once; each person then connects their own account. Searching Slack needs a Business+ or Enterprise+ Slack plan; on other plans Puffle can still read a linked thread or a channel you name.",
      steps: [
        { text: "Copy this Redirect URL.", copyRedirectUrl: true },
        { text: "Click Create New App, then From scratch, and pick your workspace.", link: { href: "https://api.slack.com/apps", label: "Open your Slack apps" } },
        { text: "In OAuth & Permissions, paste the Redirect URL. Under User Token Scopes, add search:read.public, search:read.private, channels:history, channels:read, groups:history and groups:read." },
        { text: "Install the app to your workspace if Slack asks, or ask a workspace admin to approve it." },
        { text: "In Basic Information, copy the Client ID and Client Secret and paste them below." }
      ]
    }
  },
  {
    slug: "gmail-composio",
    name: "Gmail",
    description: "Read, search and send email.",
    keywords: ["email", "inbox", "mail"]
  },
  {
    slug: "google-drive-composio",
    name: "Google Drive",
    description: "Find, read, create, edit and share files in your Google Drive.",
    keywords: ["files", "docs", "storage"]
  },
  {
    slug: "google-calendar-composio",
    name: "Google Calendar",
    description: "Read availability and create, update or delete calendar events.",
    keywords: ["events", "meetings", "schedule"]
  },
  {
    slug: "sentry", name: "Sentry", description: "Investigate errors, issues and production health.",
    keywords: ["errors", "monitoring", "debugging"]
  },
  {
    slug: "trigger-dev", name: "Trigger.dev", description: "Inspect and manage background jobs and runs.",
    keywords: ["jobs", "workflows", "agent", "automation"],
    tokenSetup: {
      href: "https://cloud.trigger.dev/account/tokens",
      label: "Get a Trigger.dev access token",
      steps: [
        { text: "Click Create new token.", link: { href: "https://cloud.trigger.dev/account/tokens", label: "Get a Trigger.dev access token" } },
        { text: "Copy the token and paste it below." }
      ]
    }
  },
  {
    slug: "langfuse", name: "Langfuse", description: "Inspect traces, prompts, scores and LLM usage across supported cloud regions.",
    keywords: ["observability", "traces", "llm"],
    tokenSetup: {
      href: "https://cloud.langfuse.com",
      label: "Open Langfuse",
      steps: [
        { text: "Open your project, then Settings and API Keys.", link: { href: "https://cloud.langfuse.com", label: "Open Langfuse" } },
        { text: "Click Create new API keys." },
        { text: "Copy both keys and paste them below." }
      ]
    }
  },
  {
    slug: "composio", name: "Composio", description: "Connect and use apps from the Composio tool catalog.",
    keywords: ["apps", "tools", "agent", "automation"]
  },
  {
    slug: "hubspot", name: "HubSpot", description: "Work with CRM contacts, companies and deals.",
    keywords: ["crm", "sales", "contacts"],
    oauthAppSetup: {
      href: "https://app.hubspot.com/l/mcp-auth-apps/",
      label: "Open HubSpot MCP connectors",
      steps: [
        { text: "Copy this Redirect URL.", copyRedirectUrl: true },
        { text: "Click Create MCP connector and paste it as the Redirect URL.", link: { href: "https://app.hubspot.com/l/mcp-auth-apps/", label: "Open HubSpot MCP connectors" } },
        { text: "Click Create, then copy the Client ID and Client secret and paste them below." }
      ]
    }
  },
  {
    slug: "apify", name: "Apify", description: "Run Actors and collect web data.",
    keywords: ["scraping", "actors", "datasets"]
  },
  {
    slug: "firecrawl", name: "Firecrawl", description: "Search, scrape and extract content from the web.",
    keywords: ["crawl", "scrape", "research"]
  },
  {
    slug: "tavily", name: "Tavily", description: "Search the web with research-ready results.",
    keywords: ["search", "research", "web"]
  },
  {
    slug: "apollo", name: "Apollo", description: "Find prospects and work with sales intelligence.",
    keywords: ["leads", "sales", "prospecting"],
    tokenSetup: {
      href: "https://developer.apollo.io/#/keys",
      label: "Get an Apollo API key",
      steps: [
        { text: "Click Create new key.", badge: "Apollo admin only", link: { href: "https://developer.apollo.io/#/keys", label: "Get an Apollo API key" } },
        { text: "Turn on Set as master key, then click Create API key." },
        { text: "Copy the key and paste it below." }
      ]
    }
  },
  {
    slug: "instantly", name: "Instantly", description: "Manage outreach campaigns, leads and email accounts.",
    keywords: ["outreach", "campaigns", "leads"],
    tokenSetup: {
      href: "https://app.instantly.ai/app/settings/integrations",
      label: "Get an Instantly API key",
      steps: [
        { text: "Open API and click Create New API Key.", link: { href: "https://app.instantly.ai/app/settings/integrations", label: "Get an Instantly API key" } },
        { text: "Copy the key and paste it below." }
      ]
    }
  },
  {
    slug: "late", name: "Zernio (formerly Late)", description: "Create, schedule and manage social posts, queues and analytics.",
    keywords: ["late", "zernio", "social", "publishing", "schedule"],
    tokenSetup: {
      href: "https://zernio.com/dashboard/api-keys",
      label: "Get a Zernio API key",
      steps: [
        { text: "Click Create API key.", link: { href: "https://zernio.com/dashboard/api-keys", label: "Get a Zernio API key" } },
        { text: "Copy the key and paste it below. Zernio shows it only once." }
      ]
    }
  }
] as const;

/** Normalize persisted preset identifiers to the only supported Google route. */
export function googlePluginSlug(slug: string): string {
  return ({ "gmail-api": "gmail-composio", "google-drive-api": "google-drive-composio",
    "google-calendar-api": "google-calendar-composio" } as Record<string, string>)[slug] ?? slug;
}

export const OFFICIAL_PLUGINS: readonly OfficialPlugin[] = PLUGINS;

/** The official entry for a slug, or null when the slug is a workspace's own. */
export function officialPlugin(slug: string): OfficialPlugin | null {
  return OFFICIAL_PLUGINS.find((plugin) => plugin.slug === slug) ?? null;
}
