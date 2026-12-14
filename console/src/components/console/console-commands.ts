import {
  ClipboardCheckIcon,
  ComposeIcon,
  ExternalLinkIcon,
  MonitorIcon,
  MoonIcon,
  PanelIcon,
  SunIcon,
  type IconComponent
} from "@/components/ui/icons";
import type { ConsoleView, SubscriptionSubTab } from "@/lib/console-routes";
import { BILLING_SETTINGS } from "@/lib/edition-flags";
import type { ShortcutId } from "@/lib/keyboard-shortcuts";
import type { Theme, ThemePreference } from "@/lib/theme";
import { NAV_PANES, SETTINGS_GROUPS, SETTINGS_ICONS, SETTINGS_LABELS } from "./console-navigation";

export const DOCS_URL = "https://puffle.ai/docs";

export type ConsoleCommandGroup = "Actions" | "Go to";

/** One row of Cmd+K beside the chats: something to do, or a page to open. */
export interface ConsoleCommand {
  id: string;
  label: string;
  group: ConsoleCommandGroup;
  Icon: IconComponent;
  /** Other words the row answers to, so "dark" finds the theme and "billing" finds Subscription. */
  keywords?: string;
  /** Where the row lives, shown on its right when it has no shortcut. */
  hint?: string;
  shortcut?: ShortcutId;
  run: () => void;
}

export interface ConsoleCommandHandlers {
  theme: Theme;
  themePreference: ThemePreference;
  sidebarHidden: boolean;
  onNewChat: () => void;
  onGoTo: (view: ConsoleView, subTab?: SubscriptionSubTab) => void;
  onToggleSidebar: () => void;
  onSetTheme: (preference: ThemePreference) => void;
  onOpenDocs: () => void;
}

export function consoleCommands(handlers: ConsoleCommandHandlers): ConsoleCommand[] {
  const action = (command: Omit<ConsoleCommand, "group">): ConsoleCommand => ({ ...command, group: "Actions" });
  const page = (command: Omit<ConsoleCommand, "group">): ConsoleCommand => ({ ...command, group: "Go to" });
  const actions: ConsoleCommand[] = [
    action({ id: "new-chat", label: "New chat", Icon: ComposeIcon, keywords: "start compose message", shortcut: "newChat", run: handlers.onNewChat }),
    action({
      id: "toggle-sidebar",
      label: handlers.sidebarHidden ? "Show sidebar" : "Hide sidebar",
      Icon: PanelIcon,
      keywords: "toggle collapse expand navigation",
      run: handlers.onToggleSidebar
    }),
    handlers.theme === "dark"
      ? action({ id: "theme-light", label: "Switch to light mode", Icon: SunIcon, keywords: "theme appearance", run: () => handlers.onSetTheme("light") })
      : action({ id: "theme-dark", label: "Switch to dark mode", Icon: MoonIcon, keywords: "theme appearance", run: () => handlers.onSetTheme("dark") })
  ];
  if (handlers.themePreference !== "system") {
    actions.push(action({ id: "theme-system", label: "Use system theme", Icon: MonitorIcon, keywords: "appearance auto light dark", run: () => handlers.onSetTheme("system") }));
  }
  actions.push(action({ id: "docs", label: "Open documentation", Icon: ExternalLinkIcon, keywords: "docs help guide", run: handlers.onOpenDocs }));

  const pages: ConsoleCommand[] = [
    ...NAV_PANES.map(({ view, label, Icon }) => page({ id: `go:${view}`, label, Icon, run: () => handlers.onGoTo(view) })),
    page({ id: "go:setup", label: "Puffle setup", Icon: ClipboardCheckIcon, keywords: "onboarding checklist", run: () => handlers.onGoTo("setup") }),
    ...SETTINGS_GROUPS.flatMap((group) => group.views.map((view) => page({
      id: `go:${view}`,
      label: SETTINGS_LABELS[view],
      Icon: SETTINGS_ICONS[view],
      keywords: `settings ${group.label}${view === "billing" ? " billing plan" : ""}`,
      hint: "Settings",
      run: () => handlers.onGoTo(view)
    })))
  ];
  if (BILLING_SETTINGS) {
    pages.push(page({ id: "go:usage", label: "Usage", Icon: SETTINGS_ICONS.billing, keywords: "settings credits subscription", hint: "Settings", run: () => handlers.onGoTo("billing", "usage") }));
  }
  return [...actions, ...pages];
}

/** The commands whose label, keywords or place hold every word typed, in their own order. */
export function matchingCommands(commands: readonly ConsoleCommand[], query: string): ConsoleCommand[] {
  const words = query.toLowerCase().split(/\s+/).filter((word) => word !== "");
  if (words.length === 0) return [...commands];
  return commands.filter((command) => {
    const text = `${command.label} ${command.keywords ?? ""} ${command.hint ?? ""}`.toLowerCase();
    return words.every((word) => text.includes(word));
  });
}
