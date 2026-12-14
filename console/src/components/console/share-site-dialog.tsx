"use client";

import { useEffect, useState } from "react";
import { Modal } from "@/components/ui/modal";
import { ApiError, getOrganization, getSiteSharing, shareSite, type OrgMember, type SiteSharing } from "@/lib/console-api";

/** Lets a site's owner share it with teammates or the whole workspace. */
export function ShareSiteDialog({ siteId, title, url, onClose }: {
  siteId: string;
  title: string;
  url: string;
  onClose: () => void;
}) {
  const [sharing, setSharing] = useState<SiteSharing | null>(null);
  const [notOwner, setNotOwner] = useState(false);
  const [roster, setRoster] = useState<readonly OrgMember[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [copied, setCopied] = useState(false);

  const [loadFailed, setLoadFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let current = true;
    setLoadFailed(false);
    getSiteSharing(siteId)
      .then((value) => { if (current) setSharing(value); })
      .catch((cause: unknown) => {
        if (!current) return;
        // The route answers 404 to anyone but the owner; anything else is worth retrying.
        if (cause instanceof ApiError && cause.status === 404) setNotOwner(true);
        else setLoadFailed(true);
      });
    getOrganization()
      .then((organization) => { if (current) setRoster(organization.members); })
      .catch(() => undefined);
    return () => { current = false; };
  }, [siteId, attempt]);

  const update = async (next: SiteSharing) => {
    if (sharing === null) return;
    const previous = sharing;
    setSharing(next);
    setSaving(true);
    setError(null);
    try {
      setSharing(await shareSite(siteId, next));
    } catch {
      setSharing(previous);
      setError("Could not update sharing. Try again.");
    } finally {
      setSaving(false);
    }
  };

  const copy = () => {
    void navigator.clipboard.writeText(url).then(() => setCopied(true)).catch(() => undefined);
  };

  const teammates = roster.filter((member) => !member.you);
  return (
    <Modal
      autoFocusButton="none"
      dividers={false}
      maxWidth="md"
      onClose={onClose}
      primaryAction={{ label: "Done", onClick: onClose }}
      secondaryAction={{ label: copied ? "Copied" : "Copy link", onClick: copy }}
      title={`Share ${title}`}
    >
      <div className="flex flex-col gap-2.5 py-2 text-body">
        <p className="text-neutral-600 dark:text-neutral-400">
          {notOwner
            ? "Only the person who published this site can change who it is shared with."
            : sharing?.orgWide
              ? "Everyone in the workspace can open this site after signing in to Puffle."
              : sharing !== null && sharing.members.length > 0
                ? `Shared with ${sharing.members.length === 1 ? "1 teammate" : `${String(sharing.members.length)} teammates`}. They sign in to Puffle to open it.`
                : "Only you can open this site. Teammates you share it with sign in to Puffle to open it."}
        </p>
        {sharing === null && !notOwner && !loadFailed && error === null && <p className="text-neutral-500">Loading...</p>}
        {loadFailed && (
          <p className="composer-error">
            Could not load sharing.{" "}
            <button className="underline" onClick={() => setAttempt((value) => value + 1)} type="button">Try again</button>
          </p>
        )}
        {sharing !== null && (
          <>
            <label className="flex cursor-pointer items-center gap-2">
              <input
                aria-label="Everyone in the workspace"
                checked={sharing.orgWide}
                disabled={saving}
                onChange={(event) => void update({ members: sharing.members, orgWide: event.target.checked })}
                type="checkbox"
              />
              Everyone in the workspace
            </label>
            {teammates.length > 0 && (
              <div className="flex max-h-60 flex-col gap-1.5 overflow-y-auto">
                {teammates.map((member) => (
                  <label className="flex cursor-pointer items-center gap-2" key={member.userId}>
                    <input
                      aria-label={member.name}
                      checked={sharing.orgWide || sharing.members.includes(member.userId)}
                      disabled={saving || sharing.orgWide}
                      onChange={(event) => void update({
                        members: event.target.checked
                          ? [...sharing.members, member.userId]
                          : sharing.members.filter((id) => id !== member.userId),
                        orgWide: sharing.orgWide
                      })}
                      type="checkbox"
                    />
                    <span>{member.name}</span>
                    {member.email !== null && <span className="text-neutral-500">{member.email}</span>}
                  </label>
                ))}
              </div>
            )}
          </>
        )}
        {error !== null && <p className="composer-error">{error}</p>}
      </div>
    </Modal>
  );
}
