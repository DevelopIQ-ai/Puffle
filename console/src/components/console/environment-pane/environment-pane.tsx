"use client";

import { useState } from "react";
import { KeyIcon, PlusIcon } from "@/components/ui/icons";
import { ActionButton } from "@/components/ui/action-button";
import { EmptyState } from "@/components/ui/empty-state";
import { FilterMenu, filterGroup } from "@/components/ui/filter-menu";
import { Notice } from "@/components/ui/notice";
import { SearchBar } from "@/components/ui/search-bar";
import { useToast } from "@/components/ui/toast-indicator";
import { deleteEnvVariable, type EnvVariableScope, type EnvVariableView, type OrgDirectory } from "@/lib/console-api";
import { ConfirmDialog } from "../confirm-dialog";
import { PAGE_SKELETON_LABELS, PAGE_SKELETONS, PageSkeleton } from "../page-skeleton";
import { PaneHeader } from "../pane-header";
import { BulkAddPanel } from "./bulk-add-panel";
import { VariableDetails } from "./variable-details";
import { VariableEditor, type VariableEditorTarget } from "./variable-editor";
import { VariablesTable, type VariablePerson } from "./variables-table";
import { envVariableErrorMessage, useEnvVariables } from "./use-env-variables";

const SUBTITLE = "keys puffle can use without seeing them";

/** Who can see and change each list, said under its tabs. */
const ACCESS: Record<EnvVariableScope, string> = {
  organization: "Everyone sees the names. Only admins can change them.",
  personal: "Only you can see these."
};

/**
 * The workspace's environment variables: the organization's shared list and
 * the caller's own. The pane reads itself because which personal variables
 * exist is decided by the server for each member.
 */
export function EnvironmentPane({ organization }: { organization: OrgDirectory | null }) {
  const { variables, error: loadError, refresh } = useEnvVariables();
  const { showToast } = useToast();
  const [tab, setTab] = useState<EnvVariableScope>("organization");
  const [search, setSearch] = useState("");
  const [editor, setEditor] = useState<VariableEditorTarget | null>(null);
  const [bulkOpen, setBulkOpen] = useState(false);
  const [openVariable, setOpenVariable] = useState<EnvVariableView | null>(null);
  const [deleting, setDeleting] = useState<EnvVariableView | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const canManage = variables?.canManage ?? false;
  const canEdit = (scope: EnvVariableScope) => scope === "personal" || canManage;
  const list = variables === null ? [] : variables[tab];
  const term = search.trim().toLowerCase();
  const rows = term.length === 0
    ? list
    : list.filter((item) => item.name.toLowerCase().includes(term) || item.allowedHost.includes(term));
  // A member who cannot add to the organization's list adds to their own.
  const newScope: EnvVariableScope = canEdit(tab) ? tab : "personal";

  const person = (userId: string): VariablePerson => {
    const member = organization?.members.find((candidate) => candidate.userId === userId);
    if (member === undefined) return { name: "Former member", imageUrl: null };
    return { name: member.you ? `${member.name} (you)` : member.name, imageUrl: member.imageUrl };
  };

  function saved(message: string) {
    setEditor(null);
    setBulkOpen(false);
    showToast(message);
    void refresh();
  }

  async function remove(variable: EnvVariableView) {
    setBusy(true);
    setError(null);
    try {
      await deleteEnvVariable(variable.id);
      setDeleting(null);
      showToast(`${variable.name} deleted.`);
      await refresh();
    } catch (cause) {
      setDeleting(null);
      setError(envVariableErrorMessage(cause));
    } finally {
      setBusy(false);
    }
  }

  // Hold the page's own skeleton, the one the console shows while opening
  // this page, until the list arrives: one loading shape, then the data.
  if (variables === null && loadError === null) {
    return <PageSkeleton blocks={PAGE_SKELETONS.environment} label={PAGE_SKELETON_LABELS.environment} />;
  }

  return (
    <div className="content" data-testid="environment-page">
      {/* The same pinned header as Plugins: title and actions, then search
          beside the list tabs. The negative margin cancels .layout's top
          padding, so the header is pinned at load. */}
      <div className="sticky top-0 z-20 -mt-10 bg-background pt-10 pb-4">
        <PaneHeader
          action={
            <div className="flex items-center gap-2">
              <ActionButton disabled={variables === null} onClick={() => setBulkOpen(true)}>
                Bulk add
              </ActionButton>
              <ActionButton disabled={variables === null} onClick={() => setEditor({ kind: "create", scope: newScope })} variant="primary">
                <PlusIcon aria-hidden />
                Add variable
              </ActionButton>
            </div>
          }
          subtitle={SUBTITLE}
          title="Environment variables"
        />
        <div className="space-y-2">
          <div className="flex flex-col items-stretch gap-2 sm:flex-row sm:items-center">
            <div className="flex-1">
              <SearchBar
                aria-label="Search variables"
                onChange={(event) => setSearch(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Escape") setSearch("");
                }}
                text="Search"
                value={search}
              />
            </div>
            <FilterMenu
              className="self-end sm:self-auto"
              groups={[filterGroup<EnvVariableScope>({
                label: "Variable scope",
                options: [
                  { value: "organization", label: "Organization", count: variables?.organization.length },
                  { value: "personal", label: "Personal", count: variables?.personal.length }
                ],
                value: tab,
                onValueChange: setTab
              })]}
              label="Filter variables by scope"
            />
          </div>
          <p className="text-caption text-puffle-muted">{ACCESS[tab]}</p>
        </div>
      </div>

      {(loadError ?? error) !== null && (
        <Notice
          actions={loadError !== null ? [{ label: "Retry", onClick: () => void refresh() }] : []}
          className="mb-5"
          onDismiss={loadError !== null ? undefined : () => setError(null)}
        >
          {loadError ?? error}
        </Notice>
      )}

      {variables !== null && rows.length === 0 ? (
        <EmptyState
          action={
            term.length === 0 && canEdit(tab) ? (
              <ActionButton onClick={() => setEditor({ kind: "create", scope: tab })} variant="primary">
                <PlusIcon aria-hidden />
                Add variable
              </ActionButton>
            ) : undefined
          }
          description={
            term.length > 0
              ? `No variable name or host matches "${search.trim()}".`
              : tab === "organization" && !canManage
                ? "Your admins have not added any organization variables yet."
                : "Add your first variable to get started."
          }
          icon={<KeyIcon />}
          title={term.length > 0 ? "No variables match" : "No variables yet"}
        />
      ) : (
        <VariablesTable
          canEdit={canEdit(tab)}
          onDelete={setDeleting}
          onEdit={(variable) => setEditor({ kind: "edit", variable })}
          onOpen={setOpenVariable}
          person={person}
          variables={rows}
        />
      )}

      {openVariable !== null && (
        <VariableDetails
          canEdit={canEdit(openVariable.scope)}
          onClose={() => setOpenVariable(null)}
          onEdit={() => {
            setEditor({ kind: "edit", variable: openVariable });
            setOpenVariable(null);
          }}
          person={person}
          variable={openVariable}
        />
      )}
      {editor !== null && (
        <VariableEditor
          canManageOrganization={canManage}
          key={editor.kind === "edit" ? editor.variable.id : "new"}
          onClose={() => setEditor(null)}
          onSaved={saved}
          target={editor}
        />
      )}
      {bulkOpen && (
        <BulkAddPanel
          canManageOrganization={canManage}
          initialScope={newScope}
          onClose={() => setBulkOpen(false)}
          onSaved={saved}
        />
      )}
      {deleting !== null && (
        <ConfirmDialog
          busy={busy}
          busyLabel="Deleting"
          confirmLabel="Delete"
          onCancel={() => setDeleting(null)}
          onConfirm={() => void remove(deleting)}
          title={`Delete ${deleting.name}?`}
        >
          {deleting.scope === "organization"
            ? "This removes it for everyone in the organization. It cannot be undone."
            : "This removes your personal variable. It cannot be undone."}
        </ConfirmDialog>
      )}
    </div>
  );
}
