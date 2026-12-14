"use client";
import { selfhostIdentity } from "@/lib/identity-flag";

import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Info, LoaderCircle } from "lucide-react";
import { useIdentityOrganization, useIdentityOrganizationList } from "@/lib/identity";
import { ActionButton } from "@/components/ui/action-button";
import { Modal } from "@/components/ui/modal";
import { DialogActions } from "@/components/ui/dialog-actions";
import { FormInput, FormSelect, formDangerButtonClass } from "@/components/ui/form-control";
import { FormField } from "@/components/ui/form-field";
import { useToast } from "@/components/ui/toast-indicator";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { ErrorText, MutedText } from "@/components/ui/typography";
import {
  deleteOrganization,
  getChatDefaultVisibility,
  removeOrganizationLogo,
  renameOrganization,
  setChatDefaultVisibility,
  uploadOrganizationLogo,
  type ChatDefaultVisibility,
  type OrgDirectory
} from "@/lib/console-api";
import {
  ORGANIZATION_ERASURE_UNAVAILABLE_MESSAGE,
  organizationDeletionPhrase,
  organizationErasureBlockers
} from "@/lib/organization-deletion";
import { LOGO_ACCEPT, LogoUploadError, prepareLogoUpload } from "@/lib/organization-logo-upload";
import { MemberRow } from "./member-row";
import { OwnerAvatar } from "./owner-avatar";
import { PAGE_SKELETON_LABELS, PAGE_SKELETONS, PageSkeleton } from "./page-skeleton";
import { PaneHeader } from "./pane-header";

/** The plain card the Subscription pages use. */
const CARD =
  "rounded-[12px] border border-neutral-200 dark:border-[var(--puffle-border-subtle)] bg-card overflow-hidden shadow-xs dark:shadow-none";

/** The card a list of members sits in, here and on the Members page. */
export const MEMBER_LIST_CARD = `${CARD} p-1.5`;

function SectionHeading({ children }: { children: ReactNode }) {
  return <h2 className="text-section-title text-puffle pb-3">{children}</h2>;
}

/** Same bounds the server's `parseOrgName` enforces. */
const NAME_MIN = 2;
const NAME_MAX = 60;

/** A logo change waiting for Save: a new picture, its removal, or nothing. */
type LogoChange = { kind: "none" } | { kind: "upload"; data: string; previewUrl: string } | { kind: "remove" };

export interface OrganizationPaneProps {
  organization: OrgDirectory | null;
  onChanged: (organization: OrgDirectory) => void;
}

/**
 * The organization itself, top to bottom: its logo and name, which an admin
 * can change, the people in it, and deleting it. Members see it read only.
 * Inviting and removing people happens on the Members page.
 */
export function OrganizationPane({ organization, onChanged }: OrganizationPaneProps) {
  const [people, peopleMaxHeight] = useRowCappedHeight(VISIBLE_MEMBER_ROWS, organization?.members.length ?? 0);
  if (organization === null) {
    return <PageSkeleton blocks={PAGE_SKELETONS.organization} label={PAGE_SKELETON_LABELS.organization} />;
  }
  return (
    <div className="content organization-pane">
      <PaneHeader subtitle="Manage your workspace." title="Organization" />
      <div className="flex flex-col gap-6">
        <OrganizationDetails organization={organization} onChanged={onChanged} />
        <ChatVisibility canManage={organization.canManage} />
        <section aria-labelledby="organization-people-title">
          <h2 id="organization-people-title" className="flex items-baseline gap-1.5 text-section-title text-puffle pb-3">
            Members
            <span aria-hidden="true" className="text-caption text-puffle-muted">&middot;</span>
            <span className="text-caption text-puffle-muted">
              {organization.members.length}
              <span className="sr-only">{organization.members.length === 1 ? " person" : " people"}</span>
            </span>
          </h2>
          <div
            className={`${MEMBER_LIST_CARD} relative${peopleMaxHeight === undefined ? "" : " !overflow-y-auto"}`}
            ref={people}
            style={{ maxHeight: peopleMaxHeight }}
          >
            {organization.members.map((member) => (
              <MemberRow key={member.userId} member={member} />
            ))}
          </div>
        </section>
        {organization.canManage && <ExportWorkspaceData />}
        {!selfhostIdentity && organization.canManage && <DeleteOrganization name={organization.name} />}
      </div>
    </div>
  );
}

/** Past this many people the card stops growing and scrolls inside itself. */
const VISIBLE_MEMBER_ROWS = 10;

const CHAT_VISIBILITY_OPTIONS = [
  { value: "private", label: "Private" },
  { value: "workspace", label: "Workspace" }
] as const;

/**
 * Who a new chat is readable by when it starts. The owner can still share or
 * unshare each chat afterwards. Admins change it; everyone else sees it.
 */
function ChatVisibility({ canManage }: { canManage: boolean }) {
  const { showToast } = useToast();
  const [visibility, setVisibility] = useState<ChatDefaultVisibility | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    getChatDefaultVisibility().then((value) => { if (live) setVisibility(value); },
      () => { if (live) setError("Could not load the chat visibility."); });
    return () => { live = false; };
  }, []);

  async function change(next: ChatDefaultVisibility) {
    if (next === visibility) return;
    setBusy(true);
    setError(null);
    try {
      setVisibility(await setChatDefaultVisibility(next));
      showToast("Chat visibility saved.", "success");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not save the chat visibility.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-label="Chat visibility" className={`${CARD} p-5`}>
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
        <div>
          <div className="flex items-center gap-1.5">
            <h2 className="text-item-title text-puffle">
              <label htmlFor="chat-default-visibility">Chat visibility</label>
            </h2>
            <TooltipProvider>
              <Tooltip>
                <TooltipTrigger asChild>
                  <ActionButton aria-label="About chat visibility" className="info-hint-button size-5 !p-0" size="xs" variant="text">
                    <Info aria-hidden="true" />
                  </ActionButton>
                </TooltipTrigger>
                <TooltipContent>
                  Private: chat owner only. Workspace: all members. Chats with private content stay private.
                  {!canManage && " Only admins can change this setting."}
                </TooltipContent>
              </Tooltip>
            </TooltipProvider>
          </div>
          <MutedText className="mt-1">Only affects new chats.</MutedText>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <span aria-live="polite" className={busy ? "text-puffle-muted" : "sr-only"}>
            {busy && <><LoaderCircle aria-hidden="true" className="size-3.5 animate-spin" /><span className="sr-only">Saving chat visibility</span></>}
          </span>
          <FormSelect
            className="w-full sm:w-40"
            disabled={!canManage || busy || visibility === null}
            id="chat-default-visibility"
            onValueChange={(next) => void change(next)}
            options={CHAT_VISIBILITY_OPTIONS}
            placeholder={error === null ? "Loading..." : "Unavailable"}
            value={visibility ?? ("" as ChatDefaultVisibility)}
          />
        </div>
      </div>
      {error !== null && <ErrorText className="mt-3" role="alert">{error}</ErrorText>}
    </section>
  );
}

/**
 * The height that shows exactly `rows` rows of a list, borders included, once
 * it holds more than that. Rows are measured rather than assumed, since the
 * signed-in person's row carries a "You" chip and sits a little taller.
 */
function useRowCappedHeight(rows: number, count: number) {
  const list = useRef<HTMLDivElement>(null);
  const [maxHeight, setMaxHeight] = useState<number | undefined>(undefined);
  useLayoutEffect(() => {
    const element = list.current;
    const last = element?.children.item(rows - 1);
    if (!element || count <= rows || !(last instanceof HTMLElement)) {
      setMaxHeight(undefined);
      return;
    }
    const borders = element.offsetHeight - element.clientHeight;
    setMaxHeight(last.offsetTop + last.offsetHeight + borders);
  }, [rows, count]);
  return [list, maxHeight] as const;
}

/**
 * The logo with its upload and remove actions, and the name below it. Changes are staged and sent together on
 * Save; Clerk is reloaded afterwards so the sidebar's workspace switcher shows
 * the new name and logo without a refresh.
 */
function OrganizationDetails({ organization, onChanged }: { organization: OrgDirectory; onChanged: (organization: OrgDirectory) => void }) {
  const { organization: clerkOrganization } = useIdentityOrganization();
  const { showToast } = useToast();
  const [name, setName] = useState(organization.name);
  const [logo, setLogo] = useState<LogoChange>({ kind: "none" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement | null>(null);
  const editable = organization.canManage && !selfhostIdentity;

  useEffect(() => setName(organization.name), [organization.name]);

  useEffect(() => {
    if (logo.kind !== "upload") return;
    return () => URL.revokeObjectURL(logo.previewUrl);
  }, [logo]);

  const trimmedName = name.trim().replace(/\s+/g, " ");
  const nameValid = trimmedName.length >= NAME_MIN && trimmedName.length <= NAME_MAX;
  const nameChanged = trimmedName !== organization.name;
  const changed = nameChanged || logo.kind !== "none";
  const shownLogo =
    logo.kind === "upload" ? logo.previewUrl : logo.kind === "remove" ? null : organization.imageUrl;

  async function pick(file: File | undefined) {
    if (file === undefined) return;
    setError(null);
    try {
      const data = await prepareLogoUpload(file);
      setLogo({ kind: "upload", data, previewUrl: URL.createObjectURL(file) });
    } catch (cause) {
      setError(cause instanceof LogoUploadError ? cause.message : "That image could not be read.");
    }
  }

  async function save() {
    if (!changed || !nameValid) return;
    setBusy(true);
    setError(null);
    let saved = false;
    // Each change lands in Clerk on its own, so the page takes each answer as
    // it comes: a rename that went through stays shown even if the logo after
    // it fails, and Save then retries only the logo.
    const apply = async (change: () => Promise<OrgDirectory>) => {
      onChanged(await change());
      saved = true;
    };
    try {
      if (nameChanged) await apply(() => renameOrganization(trimmedName));
      if (logo.kind === "upload") await apply(() => uploadOrganizationLogo(logo.data));
      if (logo.kind === "remove") await apply(removeOrganizationLogo);
      setLogo({ kind: "none" });
      showToast("Organization saved.", "success");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not save the organization.");
    } finally {
      if (saved) await clerkOrganization?.reload().catch(() => undefined);
      setBusy(false);
    }
  }

  return (
    <section aria-label="Organization details">
      <SectionHeading>Details</SectionHeading>
      <form
        className={`${CARD} p-5 grid gap-5 sm:grid-cols-[auto_minmax(0,1fr)] sm:items-start`}
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <FormField label="Logo">
          <div className="flex items-center gap-4">
            <OwnerAvatar
              ariaLabel={`${organization.name} logo`}
              className="size-12 !rounded-[10px] text-item-title"
              imageUrl={shownLogo}
              name={trimmedName.length > 0 ? trimmedName : organization.name}
            />
            {editable && (
              <div className="flex flex-col items-start gap-1">
                <ActionButton disabled={busy} onClick={() => fileInput.current?.click()} size="sm" type="button">
                  Upload logo
                </ActionButton>
                {shownLogo !== null && (
                  <ActionButton
                    disabled={busy}
                    onClick={() => setLogo(organization.imageUrl === null ? { kind: "none" } : { kind: "remove" })}
                    size="sm"
                    type="button"
                    variant="text"
                  >
                    Remove logo
                  </ActionButton>
                )}
                <input
                  accept={LOGO_ACCEPT}
                  aria-label="Logo file"
                  className="hidden"
                  onChange={(event) => {
                    void pick(event.target.files?.[0]);
                    event.target.value = "";
                  }}
                  ref={fileInput}
                  type="file"
                />
              </div>
            )}
          </div>
        </FormField>

        <FormField htmlFor="organization-name" label="Name">
          <FormInput
            aria-invalid={!nameValid}
            autoComplete="organization"
            disabled={busy || !editable}
            id="organization-name"
            maxLength={NAME_MAX}
            onChange={(event) => setName(event.target.value)}
            value={name}
          />
        </FormField>

        {error !== null && <ErrorText className="sm:col-span-2" role="alert">{error}</ErrorText>}

        {editable && (
          <div className="flex justify-end sm:col-span-2">
            <ActionButton disabled={busy || !changed || !nameValid} size="sm" type="submit" variant="primary">
              {busy ? "Saving..." : "Save"}
            </ActionButton>
          </div>
        )}
      </form>
    </section>
  );
}

/**
 * Everything the workspace holds as one JSON download: its members, chats,
 * agents, memory and billing. The browser stays put because the answer is an
 * attachment. Admin only, the same as deletion.
 */
function ExportWorkspaceData() {
  return (
    <section aria-label="Export workspace data">
      <SectionHeading>Your data</SectionHeading>
      <div className={`${CARD} p-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between`}>
        <MutedText>Export workspace data. Excludes chat history, uploads, and computer files.</MutedText>
        <ActionButton
          className="shrink-0"
          onClick={() => window.location.assign("/api/organization/export")}
          size="sm"
          type="button"
        >
          Download export
        </ActionButton>
      </div>
    </section>
  );
}

/**
 * Deleting the org, behind a dialog that only lets go once the admin has typed
 * `delete <org name>`. The server checks the same phrase against Clerk's name.
 * Afterwards the browser leaves the deleted org and starts over at the gate.
 */
function DeleteOrganization({ name }: { name: string }) {
  const { setActive } = useIdentityOrganizationList();
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const phrase = organizationDeletionPhrase(name);
  const confirmed = typed.trim() === phrase;
  const erasureUnavailable = organizationErasureBlockers().length > 0;

  function close() {
    if (busy) return;
    setOpen(false);
    setTyped("");
    setError(null);
  }

  async function remove() {
    if (!confirmed || erasureUnavailable) return;
    setBusy(true);
    setError(null);
    try {
      await deleteOrganization(typed.trim());
      await setActive?.({ organization: null }).catch(() => undefined);
      window.location.assign("/");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not delete the organization.");
      setBusy(false);
    }
  }

  return (
    <section aria-label="Delete organization">
      <SectionHeading>Delete organization</SectionHeading>
      <div className={`${CARD} p-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between`}>
        <MutedText>{erasureUnavailable
          ? ORGANIZATION_ERASURE_UNAVAILABLE_MESSAGE
          : "Everyone loses access to its chats, agents and memory. This cannot be undone."}</MutedText>
        <ActionButton className="shrink-0" disabled={erasureUnavailable} onClick={() => setOpen(true)} size="sm" type="button" variant="danger">
          Delete organization
        </ActionButton>
      </div>

      {open && (
        <Modal
          className="sm:max-w-md"
          description={<>Type <strong className="font-medium text-puffle">{phrase}</strong> to confirm.</>}
          layout="stack"
          onClose={close}
          title={`Delete ${name}?`}
        >
          <form
            className="space-y-4"
            onSubmit={(event) => {
              event.preventDefault();
              void remove();
            }}
          >
            <FormInput
              aria-label="Confirmation"
              autoComplete="off"
              disabled={busy}
              onChange={(event) => setTyped(event.target.value)}
              placeholder={phrase}
              value={typed}
            />
            {error !== null && <ErrorText role="alert">{error}</ErrorText>}
            <DialogActions disabled={busy} onCancel={close}>
              <button className={formDangerButtonClass} disabled={busy || !confirmed || erasureUnavailable} type="submit">
                {busy ? "Deleting..." : "Delete"}
              </button>
            </DialogActions>
          </form>
        </Modal>
      )}
    </section>
  );
}
