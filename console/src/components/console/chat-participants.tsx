"use client";

import { OwnerAvatar } from "./owner-avatar";

/** Compact, provider-neutral people metadata for a channel-backed chat. */
export function ChatParticipants({
  participants,
  compact = false
}: {
  participants: readonly string[] | undefined;
  compact?: boolean;
}) {
  const names = [...new Set((participants ?? []).filter((participant) => participant.trim().length > 0))].slice(0, compact ? 2 : 4);
  if (names.length === 0) return null;
  const label = `Participants: ${names.join(", ")}`;
  // Each avatar shows its own name on hover, so the group has no tooltip of its own.
  return (
    <span aria-label={label} className={`chat-participants${compact ? " compact" : ""}`} role="group">
      {names.map((name) => (
        <OwnerAvatar
          ariaLabel={name}
          className={compact ? "size-4 border border-[var(--surface)] text-[6px]" : "size-6 border-2 border-[var(--surface)] text-[8px]"}
          key={name}
          name={name}
          title={name}
        />
      ))}
    </span>
  );
}
