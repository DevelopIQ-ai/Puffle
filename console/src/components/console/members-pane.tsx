"use client";

import { useState } from "react";
import { selfhostIdentity } from "@/lib/identity-flag";
import { EllipsisIcon, TrashIcon, XIcon } from "@/components/ui/icons";
import { ActionButton } from "@/components/ui/action-button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger
} from "@/components/ui/dropdown-menu";
import { FormInput, FormSelect, type FormSelectOption } from "@/components/ui/form-control";
import { ConfirmDialog } from "./confirm-dialog";
import { MemberRow, memberRowClass } from "./member-row";
import { MEMBER_LIST_CARD } from "./organization-pane";
import { OwnerAvatar } from "./owner-avatar";
import { PAGE_SKELETON_LABELS, PAGE_SKELETONS, PageSkeleton } from "./page-skeleton";
import { PaneHeader } from "./pane-header";
import {
  inviteOrgMember,
  removeOrgMember,
  revokeOrgInvitation,
  type OrgDirectory,
  type OrgMemberRole
} from "@/lib/console-api";

export interface MembersPaneProps {
  organization: OrgDirectory | null;
  onChanged: (organization: OrgDirectory) => void;
}

const ROLE_OPTIONS: readonly FormSelectOption<OrgMemberRole>[] = [
  { value: "org:member", label: "Member" },
  { value: "org:admin", label: "Admin" }
];

/**
 * The people who share the selected organization workspace.
 * Clean, modern UI for inviting members and viewing people with access.
 */
export function MembersPane({ organization, onChanged }: MembersPaneProps) {
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<OrgMemberRole>("org:member");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [removingMember, setRemovingMember] = useState<{ readonly name: string; readonly userId: string } | null>(null);

  if (organization === null) {
    return <PageSkeleton blocks={PAGE_SKELETONS.members} label={PAGE_SKELETON_LABELS.members} />;
  }

  async function act(key: string, work: () => Promise<OrgDirectory>, said: string | null = null) {
    setBusy(key);
    setError(null);
    setNotice(null);
    try {
      onChanged(await work());
      setNotice(said);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "That did not work.");
    } finally {
      setBusy(null);
    }
  }

  async function handleInvite() {
    const invited = email.trim();
    if (invited.length === 0) return;
    setBusy("invite");
    setError(null);
    setNotice(null);
    try {
      const next = await inviteOrgMember(invited, role);
      onChanged(next);
      setEmail("");
      setNotice(selfhostIdentity ? `Invitation created for ${invited}. Copy its link and share it privately.` : `Invitation sent to ${invited}.`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not send invitation.");
    } finally {
      setBusy(null);
    }
  }

  async function handleRevoke(invitationId: string, invitedEmail: string) {
    setBusy(`revoke:${invitationId}`);
    setError(null);
    try {
      const next = await revokeOrgInvitation(invitationId);
      onChanged(next);
      setNotice(`Invitation to ${invitedEmail} revoked.`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not revoke invitation.");
    } finally {
      setBusy(null);
    }
  }

  const members = organization.members;
  const invitations = organization.invitations;

  return (
    <div className="content organization-pane">
      {/* The title, the messages, the invite form and the list heading stay put
          while the page scrolls the people under them. */}
      <div className="organization-pane-head">
      <PaneHeader subtitle="Invite people to your organization and choose who can manage it." title="Members" />
      {error !== null && (
        <div
          aria-live="polite"
          className="flex items-center justify-between gap-3 px-3.5 py-2.5 mb-5 rounded-lg text-body bg-red-50 dark:bg-red-950/40 border border-red-200/80 dark:border-red-900/60 text-red-700 dark:text-red-300"
          role="alert"
        >
          <span className="flex-1">{error}</span>
          <button
            aria-label="Close error message"
            className="p-1 -mr-1 rounded-md text-red-500 dark:text-red-400 hover:text-red-800 dark:hover:text-red-200 hover:bg-red-100/80 dark:hover:bg-red-900/50 transition-colors cursor-pointer shrink-0"
            onClick={() => setError(null)}
            type="button"
          >
            <XIcon className="size-3.5" />
          </button>
        </div>
      )}
      {notice !== null && (
        <div
          aria-live="polite"
          className="flex items-center justify-between gap-3 px-3.5 py-2.5 mb-5 rounded-lg text-body bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200/80 dark:border-emerald-900/60 text-emerald-700 dark:text-emerald-300"
          role="status"
        >
          <span className="flex-1">{notice}</span>
          <button
            aria-label="Close message"
            className="p-1 -mr-1 rounded-md text-emerald-500 dark:text-emerald-400 hover:text-emerald-800 dark:hover:text-emerald-200 hover:bg-emerald-100/80 dark:hover:bg-emerald-900/50 transition-colors cursor-pointer shrink-0"
            onClick={() => setNotice(null)}
            type="button"
          >
            <XIcon className="size-3.5" />
          </button>
        </div>
      )}

      {organization.canManage && (
        <form
          aria-label="Invite members"
          className="mb-8 flex flex-col sm:flex-row items-stretch sm:items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            void handleInvite();
          }}
        >
          <FormInput
            aria-label="Email address"
            autoComplete="off"
            className="min-w-0 sm:flex-1"
            disabled={busy !== null}
            maxLength={320}
            onChange={(event) => setEmail(event.target.value)}
            placeholder="Invite by email"
            type="email"
            value={email}
          />
          <FormSelect
            aria-label="Role"
            className="sm:w-32 shrink-0"
            disabled={busy !== null}
            onValueChange={setRole}
            options={ROLE_OPTIONS}
            value={role}
          />
          <ActionButton
            className="shrink-0"
            data-tour="organization-invite"
            disabled={busy !== null || email.trim().length === 0}
            type="submit"
            variant="primary"
          >
            {busy === "invite" ? "Inviting..." : "Invite"}
          </ActionButton>
        </form>
      )}

        <div className="pb-3">
          <h2 id="people-with-access-title" className="flex items-baseline gap-1.5 text-section-title text-puffle">
            People with access
            <span aria-hidden="true" className="text-caption text-puffle-muted">&middot;</span>
            <span className="text-caption text-puffle-muted">
              {members.length}
              <span className="sr-only">{members.length === 1 ? " person" : " people"}</span>
            </span>
          </h2>
        </div>
      </div>

      <section aria-labelledby="people-with-access-title">
        <div className={MEMBER_LIST_CARD}>
          {members.map((member) => (
            <MemberRow key={member.userId} member={member}>
              {organization.canManage && !member.you && (
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <button
                      aria-label={`Actions for ${member.name}`}
                      className="w-8 h-8 flex items-center justify-center rounded-md text-neutral-400 hover:text-neutral-700 dark:hover:text-neutral-200 hover:bg-muted transition-colors"
                      type="button"
                    >
                      <EllipsisIcon className="w-4 h-4" />
                    </button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    <DropdownMenuItem
                      variant="destructive"
                      disabled={busy !== null}
                      onClick={() => setRemovingMember({ name: member.name, userId: member.userId })}
                    >
                      <TrashIcon />
                      Remove member
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              )}
              {/* Your own row has no actions, but keeps the menu's slot so every
                  role pill lines up in one column. */}
              {organization.canManage && member.you && <span aria-hidden="true" className="w-8 h-8 shrink-0" />}
            </MemberRow>
          ))}

          {invitations.map((invitation) => (
            <div className={memberRowClass} key={invitation.id}>
              <div className="flex items-center gap-3.5 min-w-0">
                <OwnerAvatar
                  ariaLabel={invitation.email}
                  className="w-8 h-8 text-chip"
                  name={invitation.email}
                />
                <div className="min-w-0">
                  <p className="text-action text-puffle truncate">
                    {invitation.email}
                  </p>
                  <p className="text-caption text-puffle-muted truncate mt-0.5">
                    Invited {new Date(invitation.invitedAt).toLocaleDateString(undefined, { day: "numeric", month: "short" })}
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-2 shrink-0">
                <span className="px-2.5 py-1 rounded-full border border-neutral-200 dark:border-[var(--puffle-border)] text-chip text-puffle-muted bg-background">
                  {invitation.roleLabel} (Pending)
                </span>

                {organization.canManage && (
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <button
                        aria-label={`Actions for invitation ${invitation.email}`}
                        className="w-8 h-8 flex items-center justify-center rounded-md text-neutral-400 hover:text-neutral-700 dark:hover:text-neutral-200 hover:bg-muted transition-colors"
                        type="button"
                      >
                        <EllipsisIcon className="w-4 h-4" />
                      </button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                      {selfhostIdentity && <DropdownMenuItem onClick={() => {
                        const link = new URL("/self-host/register", window.location.origin);
                        link.searchParams.set("invitation", invitation.id);
                        void navigator.clipboard.writeText(link.href).then(() => {
                          setNotice("Invitation link copied. Share it privately with the invited person.");
                        }).catch(() => { setError("Could not copy the invitation link. Try again."); });
                      }}>Copy invitation link</DropdownMenuItem>}
                      <DropdownMenuItem
                        variant="destructive"
                        disabled={busy !== null}
                        onClick={() => void handleRevoke(invitation.id, invitation.email)}
                      >
                        <TrashIcon />
                        Revoke invitation
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                )}
              </div>
            </div>
          ))}
        </div>
      </section>
      {/* Pinned to the bottom of the page's scroller, so while people are still
          below the fold the list fades out there, the way recents does in the
          sidebar; at the end it rests under the last row, over nothing. */}
      <div aria-hidden="true" className="organization-pane-fade" />
      {removingMember !== null && (
        <ConfirmDialog
          busy={busy === `remove:${removingMember.userId}`}
          busyLabel="Removing"
          confirmLabel="Remove"
          onCancel={() => setRemovingMember(null)}
          onConfirm={() => {
            const member = removingMember;
            setRemovingMember(null);
            void act(
              `remove:${member.userId}`,
              () => removeOrgMember(member.userId),
              `${member.name} is no longer in ${organization.name}.`
            );
          }}
          title={`Remove ${removingMember.name}?`}
        >
          {`This takes ${removingMember.name} out of ${organization.name}. They lose access to its chats and workspace.`}
        </ConfirmDialog>
      )}
    </div>
  );
}

