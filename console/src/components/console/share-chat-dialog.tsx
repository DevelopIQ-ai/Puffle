"use client";

import { useEffect, useRef, useState } from "react";
import { Modal } from "@/components/ui/modal";
import { FormSwitch } from "@/components/ui/form-control";
import { CheckIcon } from "@/components/ui/icons";
import { OverflowHint } from "@/components/ui/overflow-hint";
import { OwnerAvatar } from "./owner-avatar";
import { useCopyChatLink } from "./chat-actions-menu";
import { CHAT_SHARE_MEMBER_LIMIT, chatSharingKey, getChatSharing, getOrganization, shareChat, type ChatSharing, type OrgDirectory, type OrgMember } from "@/lib/console-api";
import { peekQuery } from "@/lib/query-cache";

type SharingChoice = { members: string[]; orgWide: boolean; public: boolean };

/** One line that holds whoever is picked; only a chat that read private content says otherwise. */
function sharingSummary(sharing: ChatSharing | null): string {
  if (sharing?.privateContent) return "This chat read your private content, so it stays private to you.";
  if (sharing?.public) return "Anyone with the link can read this chat. Signed-in people can copy it into their own workspace.";
  return "People you share this chat with can read it but not continue it.";
}

/** Lets a chat's owner share it, read-only, with teammates or the whole workspace. */
export function ShareChatDialog({
  sessionId,
  members,
  onClose
}: {
  sessionId: string;
  members: readonly OrgMember[];
  onClose: () => void;
}) {
  // What the last read or the menu's prefetch held, painted while it is read again.
  const [sharing, setSharing] = useState<ChatSharing | null>(() => peekQuery<ChatSharing>(chatSharingKey(sessionId)) ?? null);
  const [roster, setRoster] = useState<readonly OrgMember[]>(() =>
    members.some((member) => !member.you) ? members : peekQuery<OrgDirectory>(["organization"])?.members ?? members);
  // Whether the roster is the workspace's real one, so a lone owner is not guessed from a list still loading.
  const [rosterKnown, setRosterKnown] = useState(() =>
    members.some((member) => !member.you) || peekQuery<OrgDirectory>(["organization"]) !== undefined);
  const [error, setError] = useState<string | null>(null);
  // Saves go out one at a time, so an older write can never land after a newer one.
  const saving = useRef(false);
  // The newest choice made while a save was out; it is sent next, replacing any older one.
  const queued = useRef<SharingChoice | null>(null);
  // What the server last confirmed, which a failed save returns to.
  const confirmed = useRef<ChatSharing | null>(null);
  const copyLink = useCopyChatLink();
  // Once the owner edits, the save's answer is newer than the opening read, so that read is ignored.
  const edited = useRef(false);

  useEffect(() => {
    let current = true;
    getChatSharing(sessionId)
      .then((value) => { if (current && !edited.current) setSharing(value); })
      .catch(() => { if (current && !edited.current) setError("Could not load who this chat is shared with."); });
    return () => { current = false; };
  }, [sessionId]);

  // The workspace roster loads lazily with other panes, so read it here when it has not.
  useEffect(() => {
    if (members.some((member) => !member.you)) {
      setRoster(members);
      setRosterKnown(true);
      return;
    }
    let current = true;
    getOrganization()
      .then((organization) => {
        if (!current) return;
        setRoster(organization.members);
        setRosterKnown(true);
      })
      .catch(() => undefined);
    return () => { current = false; };
  }, [members]);

  // The controls stay live while saving, so they only ever show on or off, never a dimmed in-between.
  const update = (next: SharingChoice) => {
    if (sharing === null) return;
    // Past the limit the change would be refused, so it is never sent and nothing changes.
    if (!next.orgWide && next.members.length > CHAT_SHARE_MEMBER_LIMIT) {
      setError(`You can pick up to ${CHAT_SHARE_MEMBER_LIMIT} people by name. Use Everyone to share with the whole workspace.`);
      return;
    }
    edited.current = true;
    if (!saving.current) confirmed.current = sharing;
    setSharing({ ...sharing, ...next });
    setError(null);
    queued.current = next;
    if (!saving.current) void sendQueued();
  };

  const sendQueued = async () => {
    saving.current = true;
    while (queued.current !== null) {
      const next = queued.current;
      queued.current = null;
      try {
        const saved = await shareChat(sessionId, next);
        confirmed.current = saved;
        if (queued.current === null) setSharing(saved);
      } catch {
        // A newer choice still waiting replaces this one, so only the last failure is shown.
        if (queued.current !== null) continue;
        if (confirmed.current !== null) setSharing(confirmed.current);
        setError("Could not update sharing. Try again.");
      }
    }
    saving.current = false;
  };

  const teammates = roster.filter((member) => !member.you);
  // With nobody else in the workspace there is no one to pick, so only the link is offered.
  const alone = rosterKnown && teammates.length === 0;
  const editable = !alone && sharing !== null && !sharing.privateContent;
  const publishable = sharing !== null && !sharing.privateContent;
  const copy = { label: "Copy link", onClick: () => copyLink(sessionId) };
  return (
    <Modal
      autoFocusButton="none"
      description={sharingSummary(sharing)}
      error={error}
      onClose={onClose}
      onDismissError={() => setError(null)}
      smoothHeight
      primaryAction={alone ? copy : { label: "Done", onClick: onClose }}
      secondaryAction={alone ? undefined : copy}
      title="Share chat"
    >
      {sharing === null && error === null && <p>Loading...</p>}
      {publishable && (
        <label className="mt-3 flex cursor-pointer items-center justify-between gap-3 py-1.5 text-[var(--modal-ink)]">
          Anyone with the link
          <FormSwitch
            aria-label="Anyone with the link"
            checked={sharing.public}
            onCheckedChange={(published) => update({ members: sharing.members, orgWide: sharing.orgWide, public: published })}
          />
        </label>
      )}
      {editable && (
        <div className="flex min-w-0 flex-col">
          <label className="flex cursor-pointer items-center justify-between gap-3 py-1.5 text-[var(--modal-ink)]">
            Everyone in the workspace
            <FormSwitch
              aria-label="Everyone in the workspace"
              checked={sharing.orgWide}
              onCheckedChange={(orgWide) => update({ members: sharing.members, orgWide, public: sharing.public })}
            />
          </label>
          {/* The list always shows; with everyone on, every person reads as picked. */}
          {teammates.length > 0 && (
            <ul className="-mx-2 mt-2 flex max-h-60 min-w-0 flex-col overflow-x-hidden overflow-y-auto">
              {teammates.map((member) => {
                const selected = sharing.orgWide || sharing.members.includes(member.userId);
                return (
                  <li key={member.userId}>
                    <button
                      aria-checked={selected}
                      aria-label={member.name}
                      className="flex w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-[var(--modal-fill)]"
                      onClick={() => update({
                        // Unpicking one person while everyone is on keeps everyone else picked.
                        members: sharing.orgWide
                          ? teammates.filter((other) => other.userId !== member.userId).map((other) => other.userId)
                          : selected
                            ? sharing.members.filter((id) => id !== member.userId)
                            : [...sharing.members, member.userId],
                        orgWide: false,
                        public: sharing.public
                      })}
                      role="checkbox"
                      type="button"
                    >
                      <OwnerAvatar ariaLabel={member.name} className="size-6 text-[10px]" imageUrl={member.imageUrl} name={member.name} />
                      <span className="flex min-w-0 flex-1 items-baseline gap-2">
                        <span className="max-w-[60%] shrink-0 truncate text-[var(--modal-ink)]">{member.name}</span>
                        {/* A long email is cut short and says itself in full on hover. */}
                        {member.email !== null && <OverflowHint className="truncate" label={member.email}>{member.email}</OverflowHint>}
                      </span>
                      <span
                        aria-hidden="true"
                        className={`flex size-4 shrink-0 items-center justify-center rounded-[4px] border transition-colors ${selected
                          ? "border-[var(--modal-ink)] bg-[var(--modal-ink)] text-[var(--modal-on-ink)]"
                          : "border-[color-mix(in_srgb,var(--modal-grey)_60%,transparent)]"}`}
                      >
                        {selected && <CheckIcon className="size-3" />}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
    </Modal>
  );
}
