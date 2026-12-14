import { googlePluginSlug, officialPlugin } from "../../console/src/lib/official-plugins.ts";

/** Brand spellings a title-cased slug gets wrong, for services outside the official list. */
const BRAND_NAMES: Readonly<Record<string, string>> = {
  github: "GitHub",
  gitlab: "GitLab",
  posthog: "PostHog",
  hubspot: "HubSpot",
  openai: "OpenAI",
  linkedin: "LinkedIn",
  youtube: "YouTube",
  clickup: "ClickUp",
  sendgrid: "SendGrid",
  mailchimp: "Mailchimp",
  pagerduty: "PagerDuty",
  bigquery: "BigQuery",
  dropbox: "Dropbox",
  quickbooks: "QuickBooks",
  servicenow: "ServiceNow",
  surveymonkey: "SurveyMonkey",
  docusign: "DocuSign",
  wordpress: "WordPress",
  woocommerce: "WooCommerce"
};

/**
 * A connection's name as a person reads it, shared by the model's instructions
 * and the chat's waiting line: the official plugin name when Puffle ships it,
 * else the slug's words with known brand spellings ("posthog" reads "PostHog").
 */
export function connectionDisplayName(service: string): string {
  const official = officialPlugin(googlePluginSlug(service));
  if (official !== null) return official.name;
  const words = service.replace(/-composio$/u, "").split(/[-_\s]+/u).filter(Boolean);
  if (words.length === 0) return service;
  return words.map(word => BRAND_NAMES[word.toLowerCase()] ?? word.charAt(0).toUpperCase() + word.slice(1)).join(" ");
}

const compact = (text: string) => text.toLowerCase().replace(/[^a-z0-9]/gu, "");

/**
 * A catalog label only when it names the service differently from its slug.
 * A label that is the slug in other casing ("pixie", "GetLeads") reads as the
 * display name, so every place a chat names it agrees whichever read it saw.
 */
export function connectionLabel(service: string, catalogLabel: string | null | undefined): string {
  const label = catalogLabel?.trim();
  return label && compact(label) !== compact(service) ? label : connectionDisplayName(service);
}
