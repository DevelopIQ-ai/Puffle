"use client";

import { useEffect, type ReactNode } from "react";
import { motion } from "motion/react";
import {
  ArrowLeftIcon,
  ClipboardCheckIcon
} from "@/components/ui/icons";
import { prefetchConsolePage } from "@/lib/console-api";
import type { SubscriptionSubTab } from "@/lib/console-routes";
import { PaneHeader } from "./pane-header";
import { SETTINGS_GROUPS, SETTINGS_ICONS, SETTINGS_LABELS } from "./console-navigation";
import type { SettingsView } from "./sidebar";
import { BILLING_SETTINGS } from "@/lib/edition-flags";

export type { SubscriptionSubTab };

const SUBSCRIPTION_TABS: readonly { id: SubscriptionSubTab; label: string }[] = [
  { id: "overview", label: "Overview" },
  { id: "usage", label: "Usage" }
];

export interface SettingsSidebarProps {
  section: SettingsView;
  onSelectSection: (section: SettingsView) => void;
  /** Leaves settings for wherever the person was before they opened it. */
  onBack: () => void;
  /** Opens Puffle setup, which phones list here instead of in the sidebar. */
  onOpenSetup?: () => void;
}

/**
 * Settings takes the sidebar's place rather than sitting beside it: the main
 * sidebar is for what you work in, and while you are setting the deployment
 * up the only way out is Back.
 */
export function SettingsSidebar({ section, onSelectSection, onBack, onOpenSetup }: SettingsSidebarProps) {
  // Memory's reads are the slowest in settings, so they start when settings opens.
  useEffect(() => prefetchConsolePage("memory"), []);
  return (
    <aside className="sidebar settings-sidebar" aria-label="Settings navigation">
      <nav className="nav-main" aria-label="Settings sections">
        <button className="nav-item settings-back" onClick={onBack} type="button">
          <ArrowLeftIcon aria-hidden="true" className="nav-icon" />
          <span className="nav-label">Back</span>
        </button>
        {onOpenSetup !== undefined && (
          <button className="nav-item settings-setup-link" onClick={onOpenSetup} type="button">
            <ClipboardCheckIcon aria-hidden="true" className="nav-icon" />
            <span className="nav-label">Puffle setup</span>
          </button>
        )}
        {SETTINGS_GROUPS.map((group) => (
          <div className="settings-nav-group" key={group.label}>
            <h2 className="nav-group-title">{group.label}</h2>
            {group.views.map((tab) => {
              const isActive = section === tab;
              const Icon = SETTINGS_ICONS[tab];
              return (
                <button
                  aria-current={isActive ? "page" : undefined}
                  className={`nav-item${isActive ? " active" : ""}`}
                  key={tab}
                  onClick={() => onSelectSection(tab)}
                  onPointerEnter={isActive ? undefined : () => prefetchConsolePage(tab)}
                  type="button"
                >
                  <Icon aria-hidden="true" className="nav-icon" />
                  <span className="nav-label">{SETTINGS_LABELS[tab]}</span>
                </button>
              );
            })}
          </div>
        ))}
      </nav>
    </aside>
  );
}

export interface SettingsPaneProps {
  section: SettingsView;
  subscriptionSubTab?: SubscriptionSubTab;
  onSelectSubscriptionSubTab?: (subTab: SubscriptionSubTab) => void;
  /** The pane for the open section, already built by the console shell. */
  children: ReactNode;
}

/** The content side of settings; the sections themselves live in `SettingsSidebar`. */
export function SettingsPane({
  section,
  subscriptionSubTab = "overview",
  onSelectSubscriptionSubTab,
  children
}: SettingsPaneProps) {
  return (
    <div className="settings-shell">
      {section === "billing" && BILLING_SETTINGS && (
        <PaneHeader
          action={<SubscriptionTabs active={subscriptionSubTab} onSelect={onSelectSubscriptionSubTab} />}
          subtitle="Your plan, credits, invoices, and how your organization uses them."
          title="Subscription"
        />
      )}
      {children}
    </div>
  );
}

/** Overview and Usage, switched in place at the end of the Subscription title row. */
function SubscriptionTabs({ active, onSelect }: { active: SubscriptionSubTab; onSelect?: (subTab: SubscriptionSubTab) => void }) {
  return (
    <div className="chat-view-switch subscription-tabs !gap-1 !p-1 !rounded-[9px] inline-flex relative" aria-label="Subscription views" role="group">
      {SUBSCRIPTION_TABS.map((subTab) => {
        const isActive = active === subTab.id;
        return (
          <button
            aria-pressed={isActive}
            className={`settings-tab relative !px-4 whitespace-nowrap z-10 select-none cursor-pointer transition-colors duration-150 ${isActive ? "active !bg-transparent !shadow-none !text-foreground font-medium" : "text-muted-foreground hover:text-foreground"}`}
            key={subTab.id}
            onClick={() => onSelect?.(subTab.id)}
            type="button"
          >
            {isActive && (
              <motion.span
                layoutId="settings-subscription-pill"
                className="toggle-tab-pill -z-10"
                transition={{ duration: 0.2, ease: [0.2, 0.8, 0.2, 1] }}
              />
            )}
            <span className="relative z-10 pointer-events-none">{subTab.label}</span>
          </button>
        );
      })}
    </div>
  );
}
