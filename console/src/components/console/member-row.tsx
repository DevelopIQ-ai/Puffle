import type { ReactNode } from "react";
import type { OrgMember } from "@/lib/console-api";
import { OwnerAvatar } from "./owner-avatar";

/** A row in a member list: no dividers, a soft fill on hover, as in the share modal. */
export const memberRowClass = "flex items-center justify-between gap-4 rounded-lg px-3 py-3 transition-colors hover:bg-muted/50";

/**
 * One person in the org: picture, name, email and role. `children` sit after
 * the role, for the Members page's actions menu; the Organization page shows
 * the row without any.
 */
export function MemberRow({ member, className = "", children }: { member: OrgMember; className?: string; children?: ReactNode }) {
  return (
    <div className={`${memberRowClass} group ${className}`}>
      <div className="flex items-center gap-3.5 min-w-0">
        <OwnerAvatar
          ariaLabel={member.name}
          className="w-8 h-8 text-chip"
          imageUrl={member.imageUrl}
          name={member.name}
        />
        <div className="min-w-0">
          <p className="text-action text-puffle truncate flex items-center gap-1.5">
            {member.name}
            {member.you && (
              <span className="rounded-[var(--puffle-radius-sm)] bg-chip-fill px-1.5 py-0.5 text-chip text-puffle-muted">
                You
              </span>
            )}
          </p>
          <p className="text-caption text-puffle-muted truncate mt-0.5">
            {member.email ?? "No email on file"}
          </p>
        </div>
      </div>

      <div className="flex items-center gap-2 shrink-0">
        <span className="px-2.5 py-1 rounded-full border border-neutral-200 dark:border-[var(--puffle-border)] text-chip text-puffle bg-background">
          {member.roleLabel}
        </span>
        {children}
      </div>
    </div>
  );
}
