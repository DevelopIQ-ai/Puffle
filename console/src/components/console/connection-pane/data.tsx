import {
  SlackMark,
  GmailMark,
  SupabaseMark,
  LinearMark,
  GranolaMark,
  GithubMark,
  NotionMark,
  VercelMark,
  StripeMark,
} from "../brand-icons"
import { IntegrationLogo } from "../integration-logo"
import { OFFICIAL_PLUGINS, googlePluginSlug } from "@/lib/official-plugins"
import { pluginSlug } from "@/lib/plugin-connections"

export interface ConnectionOption {
  id: string
  type: "workspace" | "personal"
  title: string
  description: string
  buttonText: string
  connected?: boolean
}

export interface OrganizationStatus {
  name: string
  connectedBy?: string
  connected?: boolean
  statusLabel?: string
}

export interface IntegrationItem {
  id: string
  slug?: string
  title: string
  description: string
  headline?: string
  overview?: string
  category: PluginCategory | "Custom"
  connected: boolean
  logo: React.ReactNode
  badges?: React.ReactNode
  connectionOptions?: ConnectionOption[]
  organizationStatus?: OrganizationStatus
}

/* Custom SVG Brand Marks for accurate vector rendering */
export const HubSpotMark = ({ className = "size-6" }: { className?: string }) => (
  <svg viewBox="0 0 24 24" fill="#FF7A59" className={className}>
    <path d="M18.5 7.5a2.5 2.5 0 0 0-2.4 1.8l-5.2-1.7V5.5a1.5 1.5 0 1 0-1.5 0v2.1l-2.7 1.6a2.5 2.5 0 1 0 .8 1.4l2.7-1.6v4.7a2.5 2.5 0 1 0 1.5 0V9.1l5.2 1.7a2.5 2.5 0 1 0 1.6-3.3z" />
  </svg>
)

/** The catalog's sections, in the order the page lists them. */
export const CATEGORIES = ["All", "Communication", "Productivity", "Code", "Research", "Sales & marketing"] as const

export type PluginCategory = Exclude<(typeof CATEGORIES)[number], "All">

export const POPULAR_INTEGRATIONS: IntegrationItem[] = ([
  {
    id: "pop-github",
    slug: "github",
    title: "GitHub",
    description: "Work with repositories, issues, pull requests and actions.",
    headline: "Read and update GitHub repositories, run and view Actions, and collaborate on pull requests.",
    overview:
      "Read your code, make changes, open pull requests and fix failing checks in the repositories you choose.",
    category: "Code",
    connected: false,
    logo: <GithubMark className="size-6 text-[#18181B] dark:text-foreground" />,
    connectionOptions: [
      {
        id: "gh-workspace",
        type: "workspace",
        title: "Connect GitHub for everyone",
        description: "Connect GitHub so everyone in your workspace can use it in shared chats.",
        buttonText: "connect workspace account",
      },
      {
        id: "gh-personal",
        type: "personal",
        title: "Connect GitHub just for me",
        description: "Connect your personal account to use GitHub in private chats.",
        buttonText: "connect personal account",
      },
    ],
  },
  {
    id: "pop-linear",
    slug: "linear",
    title: "Linear",
    description: "Create and update issues, track cycles and roadmap tasks.",
    headline: "Issue tracking, project milestones, and cycle management for software teams.",
    overview:
      "Find, create and update issues, and keep your projects and cycles up to date.",
    category: "Productivity",
    connected: false,
    logo: <LinearMark className="size-6" />,
  },
  {
    id: "pop-slack",
    slug: "slack",
    title: "Slack",
    description: "Search Slack history from Puffle chat.",
    headline: "Search Slack history from Puffle chat with your personal account.",
    overview:
      "Let Puffle search Slack when you ask a question in chat. It uses your own Slack account and reads public channels and the private channels you are in, never direct messages. Search needs a Business+ or Enterprise+ Slack plan.",
    category: "Communication",
    connected: false,
    logo: <SlackMark className="size-6" />,
    connectionOptions: [
      {
        id: "slack-personal",
        type: "personal",
        title: "Connect Slack just for me",
        description: "Slack history search uses your personal account: public channels and private channels you are in. Chats that search Slack stay visible only to you.",
        buttonText: "Connect personal account",
      },
    ],
  },
  {
    id: "pop-gmail",
    slug: "gmail-composio",
    title: "Gmail",
    description: "Read, search and send email.",
    headline: "Read, search, and draft email messages and manage communication threads.",
    overview:
      "Search your email, summarize threads and draft replies for you to review.",
    category: "Communication",
    connected: false,
    logo: <GmailMark className="size-6" />,
  },
  {
    id: "pop-google-drive",
    slug: "google-drive-composio",
    title: "Google Drive",
    description: "Find, read, create, edit and share files in your Google Drive.",
    headline: "Cloud storage, document collaboration, and file discovery.",
    overview:
      "Find and read your documents, spreadsheets and slides to answer questions and build on your work.",
    category: "Productivity",
    connected: false,
    logo: <IntegrationLogo name="Google Drive" address="https://drive.google.com" />,
  },
  {
    id: "pop-google-calendar",
    slug: "google-calendar-composio",
    title: "Google Calendar",
    description: "Read availability and create, update or delete calendar events.",
    headline: "Schedule meetings, inspect team calendar events, and manage agendas.",
    overview:
      "Check your schedule, find free time and set up meetings for you.",
    category: "Communication",
    connected: false,
    logo: <IntegrationLogo name="Google Calendar" address="https://calendar.google.com" />,
  },
  {
    id: "pop-notion",
    slug: "notion",
    title: "Notion",
    description: "Read and write workspace pages, docs, and structured databases.",
    headline: "Access documentation, wiki knowledge, and structured project databases.",
    overview:
      "Search your pages and wikis and keep your Notion databases up to date.",
    category: "Productivity",
    connected: false,
    logo: <NotionMark className="size-6 text-[#18181B] dark:text-foreground" />,
  },
  {
    id: "pop-supabase",
    slug: "supabase",
    title: "Supabase",
    description: "Query and manage your Postgres database tables and policies.",
    headline: "PostgreSQL database management, schema inspection, and real-time data queries.",
    overview:
      "Look at your database, run queries and help you track down data problems.",
    category: "Code",
    connected: false,
    logo: <SupabaseMark className="size-6" />,
  },
  {
    id: "pop-vercel",
    slug: "vercel",
    title: "Vercel",
    description: "Inspect projects, deployments, domains, and build logs.",
    headline: "Projects, deployment status, and build logs through Vercel sign-in.",
    overview:
      "Inspect your projects, deployments and build logs. Review available actions under Tool permissions.",
    category: "Code",
    connected: false,
    logo: <VercelMark className="size-6 text-[#18181B] dark:text-foreground" />,
  },
  {
    id: "pop-stripe",
    slug: "stripe",
    title: "Stripe",
    description: "Read customer subscriptions, payment records, and invoices.",
    headline: "Customer billing, subscription analytics, and payment processing.",
    overview:
      "Look up customers, subscriptions, invoices and payments, and summarize your revenue.",
    category: "Sales & marketing",
    connected: false,
    logo: <StripeMark className="size-6" />,
  },
  {
    id: "pop-hubspot",
    slug: "hubspot",
    title: "HubSpot",
    description: "Manage CRM contacts, track sales pipeline deals, and sync leads.",
    headline: "Inbound CRM, lead pipeline management, and customer engagement tracking.",
    overview:
      "Look up and update your contacts, companies and deals.",
    category: "Sales & marketing",
    connected: false,
    logo: <HubSpotMark className="size-6" />,
  },
  {
    id: "pop-sentry",
    slug: "sentry",
    title: "Sentry",
    description: "Investigate runtime exceptions, crash logs, and errors.",
    headline: "Application error monitoring, performance diagnostics, and stack traces.",
    overview:
      "Look into errors in your app, see who they affect and suggest fixes.",
    category: "Code",
    connected: false,
    logo: <IntegrationLogo name="Sentry" address="https://sentry.io" />,
  },
  {
    id: "pop-trigger-dev",
    slug: "trigger-dev",
    title: "Trigger.dev",
    description: "Monitor background task queues, job runs, and workflows.",
    headline: "Background job execution, workflow orchestration, and task telemetry.",
    overview:
      "Check your background jobs, see why runs failed and retry them.",
    category: "Code",
    connected: false,
    logo: <IntegrationLogo name="Trigger.dev" address="https://trigger.dev" />,
  },
  {
    id: "pop-langfuse",
    slug: "langfuse",
    title: "Langfuse",
    description: "Trace LLM generation metrics, prompt evaluations, and costs.",
    headline: "LLM engineering observability, latency analysis, and prompt versions.",
    overview:
      "Review how your AI features perform, including their speed, cost and prompts.",
    category: "Code",
    connected: false,
    logo: <IntegrationLogo name="Langfuse" address="https://langfuse.com" />,
  },
  {
    id: "pop-composio",
    slug: "composio",
    title: "Composio",
    description: "Connect third-party applications from the Composio catalog.",
    headline: "Unified third-party action marketplace and authentication runtime.",
    overview:
      "Use hundreds of other apps through your Composio account.",
    category: "Productivity",
    connected: false,
    logo: <IntegrationLogo name="Composio" address="https://composio.dev" />,
  },
  {
    id: "pop-firecrawl",
    slug: "firecrawl",
    title: "Firecrawl",
    description: "Crawl websites, scrape clean markdown, and extract content.",
    headline: "LLM-ready web scraping, crawling, and clean markdown extraction.",
    overview:
      "Read websites and turn their pages into clean text for research.",
    category: "Research",
    connected: false,
    logo: <IntegrationLogo name="Firecrawl" address="https://firecrawl.dev" />,
  },
  {
    id: "pop-tavily",
    slug: "tavily",
    title: "Tavily",
    description: "Execute search queries optimized for AI fact retrieval.",
    headline: "AI-native search engine designed for rapid fact verification and research.",
    overview:
      "Search the web for up-to-date facts, with the sources it used.",
    category: "Research",
    connected: false,
    logo: <IntegrationLogo name="Tavily" address="https://tavily.com" />,
  },
  {
    id: "pop-apify",
    slug: "apify",
    title: "Apify",
    description: "Run web scraping actors and extract datasets at scale.",
    headline: "Cloud web scrapers, data extractors, and automated actors.",
    overview:
      "Collect information from websites using ready-made Apify tools.",
    category: "Research",
    connected: false,
    logo: <IntegrationLogo name="Apify" address="https://apify.com" />,
  },
  {
    id: "pop-apollo",
    slug: "apollo",
    title: "Apollo",
    description: "Search verified B2B leads, enrich records, and sync prospects.",
    headline: "B2B sales intelligence, prospect discovery, and contact enrichment.",
    overview:
      "Find people and companies to reach out to, with verified contact details.",
    category: "Sales & marketing",
    connected: false,
    logo: <IntegrationLogo name="Apollo" address="https://apollo.io" />,
  },
  {
    id: "pop-instantly",
    slug: "instantly",
    title: "Instantly",
    description: "Manage cold email outreach, campaign sequences, and leads.",
    headline: "Automated email sequences, deliverability warmup, and campaign tracking.",
    overview:
      "Check your email campaigns, manage prospect lists and see how your outreach is doing.",
    category: "Sales & marketing",
    connected: false,
    logo: <IntegrationLogo name="Instantly" address="https://instantly.ai" />,
  },
  {
    id: "pop-late",
    slug: "late",
    title: "Zernio",
    description: "Schedule social posts, manage publishing queues, and analytics.",
    headline: "Social media queue management, multi-platform publishing, and analytics.",
    overview:
      "Draft and schedule social posts and see how they perform.",
    category: "Sales & marketing",
    connected: false,
    logo: <IntegrationLogo name="Zernio" address="https://zernio.com" />,
  },
  {
    id: "pop-x",
    slug: "x",
    title: "X (Twitter)",
    description: "Search posts, read profiles and trends, and manage bookmarks and Articles.",
    headline: "X research and account actions through the official X service.",
    overview: "Research posts and profiles, read news and trends, and manage bookmarks and Articles using your connected X account. Available actions depend on X's tools and your account permissions.",
    category: "Sales & marketing",
    connected: false,
    logo: <IntegrationLogo name="X" address="https://x.com" />,
  },
  {
    id: "pop-granola",
    slug: "granola",
    title: "Granola",
    description: "Read meeting notes, summaries, and action items.",
    headline: "AI meeting summaries, discussion transcripts, and automated action items.",
    overview:
      "Use your meeting notes and action items to answer questions and follow up on decisions.",
    category: "Communication",
    connected: false,
    logo: <GranolaMark className="size-6" />,
  },
] as IntegrationItem[]).map(item => {
  const slug = googlePluginSlug(item.slug ?? "");
  if (slug === item.slug) return item;
  const plugin = OFFICIAL_PLUGINS.find(plugin => plugin.slug === slug);
  if (plugin === undefined) return item;
  return { ...item, slug, description: plugin.description, headline: plugin.description,
    overview: plugin.description };
}).filter((item) => OFFICIAL_PLUGINS.some((plugin) => plugin.slug === item.slug))

/** Saved accounts retain their provider identity without appearing in the catalog. */
export const LEGACY_INTEGRATIONS: IntegrationItem[] = [{
  id: "legacy-vercel-api",
  slug: "vercel-api",
  title: "Vercel",
  description: "Saved token account. Connect with Vercel sign-in if it stops working.",
  headline: "Your existing Vercel token connection.",
  overview: "These are older Vercel connections. To connect Vercel again, choose Vercel in Plugins.",
  category: "Code",
  connected: false,
  logo: <VercelMark className="size-6 text-[#18181B] dark:text-foreground" />,
}]

/**
 * A connected plugin's logo wherever it is named outside the Plugins page: the
 * catalog's own mark when Puffle ships one, otherwise the service's icon found
 * from its address, with a lettered tile as the last resort.
 */
export function pluginLogo(slug: string, name: string, address?: string | null): React.ReactNode {
  const item = [...POPULAR_INTEGRATIONS, ...LEGACY_INTEGRATIONS]
    .find((candidate) => pluginSlug(candidate) === slug)
  return item?.logo ?? <IntegrationLogo address={address ?? null} name={name} />
}
