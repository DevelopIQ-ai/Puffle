"use client";

import { BlocksIcon, PlusIcon } from "@/components/ui/icons";
import { ActionButton } from "@/components/ui/action-button";
import { cn } from "@/lib/utils";
import { AutomationsTable } from "./automations-list/automations-table";
import { AutomationsToolbar } from "./automations-list/automations-toolbar";
import { PaneHeader, paneRule } from "./pane-header";

/**
 * The automations list before it can be mounted: the same heading, the same
 * rules and the same rows the list draws while it waits. Its two actions are
 * real, because waiting for the chat workspace is no reason to be unable to
 * start an automation: they set where the list opens, and the list opens there
 * as soon as it is mounted.
 *
 * Every part is built from the pieces the pane itself uses, in the same order
 * and with the same spacing, so nothing moves when one becomes the other. A
 * change to the pane's own furniture belongs here as well.
 *
 * This is deliberately not the pane itself. The pane holds the form someone may
 * be filling in, and the page draws this shape in a different part of the tree
 * than the workspace does, so mounting the real pane here would mount it twice
 * and lose whatever had been typed the moment the workspace arrived.
 */
export function AutomationsWaiting({
  onOpenDirectory,
  onNewAutomation,
}: {
  /** Opens the directory, so the wait does not hold up starting one. */
  onOpenDirectory?: () => void;
  /** Opens the new automation form, for the same reason. */
  onNewAutomation?: () => void;
}) {
  return (
    <div aria-busy className="pane-with-error !max-w-none !w-full !flex-1">
      <div className="automations-pane content flex w-full flex-col text-foreground">
        <div className="flex w-full flex-col">
          <div className={cn(paneRule, "[&_.pane-head]:!mb-3")}>
            <PaneHeader
              action={
                <div className="flex shrink-0 items-center gap-2">
                  <ActionButton onClick={onOpenDirectory} variant="outline">
                    <BlocksIcon /> Directory
                  </ActionButton>
                  <ActionButton data-tour="automations-new" onClick={onNewAutomation} variant="primary">
                    <PlusIcon /> New agent
                  </ActionButton>
                </div>
              }
              subtitle="Run work on a schedule or a trigger link."
              title="Agents"
            />
          </div>
          <section aria-label="Agents" className="flex-1">
            {/* The toolbar itself, so its search and filters are drawn at
                their own size; nothing is listed yet for them to act on. */}
            <AutomationsToolbar
              className={cn(paneRule, "!mb-1.5 py-2")}
              creator=""
              creatorName={() => ""}
              creators={[]}
              filter="all"
              onCreatorChange={() => {}}
              onFilterChange={() => {}}
              onSearchChange={() => {}}
              search=""
            />
            <AutomationsTable automations={[]} creatorName={() => ""} loading onOpen={() => {}} />
          </section>
        </div>
      </div>
    </div>
  );
}
