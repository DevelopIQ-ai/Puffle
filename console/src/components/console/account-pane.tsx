"use client";

import { useState } from "react";
import { useIdentitySignOut, useIdentityUser } from "@/lib/identity";
import { selfhostIdentity } from "@/lib/identity-flag";
import { ACCOUNT_DELETION_PHRASE } from "@/lib/account-deletion";
import { ApiError, deleteAccount } from "@/lib/console-api";
import { ActionButton } from "@/components/ui/action-button";
import { Modal } from "@/components/ui/modal";
import { DialogActions } from "@/components/ui/dialog-actions";
import { FormInput, formDangerButtonClass } from "@/components/ui/form-control";
import { ErrorText, MutedText } from "@/components/ui/typography";
import { PaneHeader } from "./pane-header";

const CARD =
  "rounded-[12px] border border-neutral-200 dark:border-[var(--puffle-border-subtle)] bg-card overflow-hidden shadow-xs dark:shadow-none";

/** Words a person can act on for each way deleting an account is refused. */
export function accountDeletionMessage(cause: unknown): string {
  if (!(cause instanceof ApiError)) return "Could not delete your account. Try again.";
  if (cause.message === "last_admin") {
    const names = Array.isArray(cause.details?.organizations) ? cause.details.organizations.filter((n): n is string => typeof n === "string") : [];
    const which = names.length > 0 ? names.join(", ") : "an organization";
    return `You're the only admin of ${which}. Make someone else an admin there, or delete the organization in Settings, then try again.`;
  }
  if (cause.message === "confirmation_mismatch") return `Type "${ACCOUNT_DELETION_PHRASE}" to confirm.`;
  if (cause.message === "preview_account_deletion_disabled") return "Accounts can't be deleted on a preview deployment.";
  return "Could not delete your account. Try again.";
}

/**
 * The Delete account action and its confirmation. Also offered on the
 * workspace-creation screen, so a person who deleted their last organization
 * can still finish deleting their account.
 */
export function DeleteAccountButton({ link = false }: { link?: boolean }) {
  const signOut = useIdentitySignOut();
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const confirmed = typed.trim().toLowerCase() === ACCOUNT_DELETION_PHRASE;

  function close() {
    if (busy) return;
    setOpen(false);
    setTyped("");
    setError(null);
  }

  async function remove() {
    if (!confirmed) return;
    setBusy(true);
    setError(null);
    try {
      await deleteAccount(typed.trim());
    } catch (cause) {
      setError(accountDeletionMessage(cause));
      setBusy(false);
      return;
    }
    await signOut({ redirectUrl: "/sign-in" }).catch(() => window.location.assign("/sign-in"));
  }

  return (
    <>
      {link ? (
        <button className="text-caption text-puffle-muted underline-offset-2 hover:underline" onClick={() => setOpen(true)} type="button">
          Delete account
        </button>
      ) : (
        <ActionButton className="shrink-0" onClick={() => setOpen(true)} size="sm" type="button" variant="danger">
          Delete account
        </ActionButton>
      )}
      {open && (
        <Modal
          className="sm:max-w-md"
          description={<>Type <strong className="font-medium text-puffle">{ACCOUNT_DELETION_PHRASE}</strong> to confirm.</>}
          layout="stack"
          onClose={close}
          title="Delete your account?"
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
              placeholder={ACCOUNT_DELETION_PHRASE}
              value={typed}
            />
            {error !== null && <ErrorText role="alert">{error}</ErrorText>}
            <DialogActions disabled={busy} onCancel={close}>
              <button className={formDangerButtonClass} disabled={busy || !confirmed} type="submit">
                {busy ? "Deleting..." : "Delete account"}
              </button>
            </DialogActions>
          </form>
        </Modal>
      )}
    </>
  );
}

export function AccountPane() {
  const { user } = useIdentityUser();
  const email = user?.primaryEmailAddress?.emailAddress ?? null;
  return (
    <div className="content account-pane">
      <PaneHeader subtitle="Your sign-in, across every organization." title="Account" />
      <div className="flex flex-col gap-6">
        {email !== null && (
          <section aria-label="Signed in as">
            <h2 className="text-section-title text-puffle pb-3">Signed in as</h2>
            <div className={`${CARD} p-4`}><MutedText>{email}</MutedText></div>
          </section>
        )}
        <section aria-label="Delete account">
          <h2 className="text-section-title text-puffle pb-3">Delete account</h2>
          <div className={`${CARD} p-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between`}>
            {selfhostIdentity ? (
              <MutedText>This install manages accounts itself. Ask its administrator to remove your account.</MutedText>
            ) : (
              <>
                <MutedText>Deletes your sign-in and removes you from every organization. Your organizations and their chats stay with the other members. This cannot be undone.</MutedText>
                <DeleteAccountButton />
              </>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
