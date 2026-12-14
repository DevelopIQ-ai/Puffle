"use client";

import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { ChartColumnIcon, HistoryIcon, SlidersIcon, type IconComponent } from "@/components/ui/icons";
import { agentSectionForPath, type AgentSection } from "@/lib/console-routes";

export const AUTOMATION_TABS = ["runs", "settings", "usage"] as const satisfies readonly AgentSection[];
export type AutomationTab = AgentSection;

/** An agent's own pages, in the words and icons its tabs, trail and menus use. */
export const AGENT_PAGES: Record<AutomationTab, { label: string; icon: IconComponent }> = {
  runs: { label: "Activity", icon: HistoryIcon },
  settings: { label: "Settings", icon: SlidersIcon },
  usage: { label: "Usage", icon: ChartColumnIcon },
};

/** An agent's pages as menu items, for the menus on its sidebar row and its conversation's top bar. */
export function AgentPageMenuItems({ onOpen }: { onOpen: (tab: AutomationTab) => void }) {
  return AUTOMATION_TABS.map((tab) => {
    const { label, icon: Icon } = AGENT_PAGES[tab];
    return (
      <DropdownMenuItem key={tab} onSelect={() => onOpen(tab)}>
        <Icon /> {label}
      </DropdownMenuItem>
    );
  });
}

/** The agent page the address names, or none for its conversation. Older links named it as `?tab=`. */
export function addressedAutomationTab(): AutomationTab | null {
  if (typeof window === "undefined") return null;
  const section = agentSectionForPath(window.location.pathname);
  if (section !== null) return section;
  const tab = new URLSearchParams(window.location.search).get("tab");
  return tab === "runs" || tab === "settings" || tab === "usage" ? tab : null;
}

export function currentAutomationTab(): AutomationTab {
  return addressedAutomationTab() ?? "runs";
}
