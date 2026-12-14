import {
  AgentAvatarIcon,
  BookIcon,
  BrainIcon,
  BuildingIcon,
  CpuIcon,
  CreditCardIcon,
  FlaskIcon,
  FolderIcon,
  KeyIcon,
  LinkIcon,
  PluginIcon,
  ScrollTextIcon,
  UserIcon,
  UsersIcon,
  type IconComponent
} from "@/components/ui/icons";
import type { ConsoleView } from "@/lib/console-routes";
import { BILLING_SETTINGS } from "@/lib/edition-flags";
import type { SettingsView } from "./sidebar";

/**
 * The panes that are their own thing, rather than a setting. Each row carries
 * its own icon because a nav where several rows share a gear says nothing about
 * which one you want. Chats has no row of its own: the chat list below is the
 * way back to it, and New chat opens it too.
 */
export const NAV_PANES: readonly { view: ConsoleView; label: string; Icon: IconComponent }[] = [
  { view: "automations", label: "Agents", Icon: AgentAvatarIcon },
  { view: "connections", label: "Plugins", Icon: PluginIcon },
  { view: "drives", label: "Drives", Icon: FolderIcon }
];

export const SETTINGS_LABELS: Record<SettingsView, string> = {
  organization: "Organization",
  members: "Members",
  instructions: "Instructions",
  memory: "Memory",
  skills: "Skills",
  models: "Models",
  environment: "Environment",
  mcp: "MCP",
  experimental: "Experimental",
  billing: "Subscription",
  account: "Account"
};

export const SETTINGS_ICONS: Record<SettingsView, IconComponent> = {
  organization: BuildingIcon,
  members: UsersIcon,
  instructions: ScrollTextIcon,
  memory: BrainIcon,
  skills: BookIcon,
  models: CpuIcon,
  environment: KeyIcon,
  mcp: LinkIcon,
  experimental: FlaskIcon,
  billing: CreditCardIcon,
  account: UserIcon
};

/** The settings nav groups sections the way the main sidebar groups work: by who it is for. */
export const SETTINGS_GROUPS: readonly { label: string; views: readonly SettingsView[] }[] = [
  { label: "Organization", views: BILLING_SETTINGS ? ["organization", "members", "billing"] : ["organization", "members"] },
  { label: "Agent", views: ["instructions", "memory", "skills", "models", "environment", "mcp", "experimental"] },
  { label: "You", views: ["account"] }
];
