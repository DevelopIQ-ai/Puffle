"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { CheckIcon, TrashIcon } from "@/components/ui/icons";
import { Hint } from "@/components/ui/hint";
import { Modal } from "@/components/ui/modal";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from "@/components/ui/select";
import {
  shareDrive,
  unshareDrive,
  type Drive,
  type DriveMember,
  type DriveRole,
  type OrgMember
} from "@/lib/console-api";

interface DriveShareModalProps {
  drive: Drive;
  isOpen: boolean;
  onClose: () => void;
  grants: DriveMember[];
  people: OrgMember[];
  onRefreshDrive: () => Promise<void>;
  onError: (cause: unknown) => void;
}

export function DriveShareModal({
  drive,
  isOpen,
  onClose,
  grants,
  people,
  onRefreshDrive,
  onError
}: DriveShareModalProps) {
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedMember, setSelectedMember] = useState<OrgMember | null>(null);
  const [dropdownOpen, setDropdownOpen] = useState(false);
  const [inviteRole, setInviteRole] = useState<Exclude<DriveRole, "owner">>("editor");
  const [busy, setBusy] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);

  const isOwner = drive.role === "owner";
  const currentUser = people.find((p) => p.you);

  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    try {
      await work();
    } catch (err) {
      onError(err);
    } finally {
      setBusy(false);
    }
  };

  // Find candidate members who are not yet added to this drive and not the current owner
  const availableMembers = useMemo(() => {
    return people.filter((p) => {
      if (p.you) return false;
      const alreadyGranted = grants.some((g) => g.memberId === p.userId);
      if (alreadyGranted) return false;
      if (!searchQuery.trim()) return true;
      const query = searchQuery.toLowerCase();
      return (
        p.name.toLowerCase().includes(query) ||
        (p.email && p.email.toLowerCase().includes(query))
      );
    });
  }, [people, grants, searchQuery]);

  // Close suggestions when clicking outside
  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setDropdownOpen(false);
      }
    };
    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, []);

  const handleInvite = (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (!selectedMember || busy || !isOwner) return;
    void run(async () => {
      await shareDrive(drive.id, selectedMember.userId, inviteRole);
      setSelectedMember(null);
      setSearchQuery("");
      setDropdownOpen(false);
      await onRefreshDrive();
    });
  };

  const handleChangeRole = (memberId: string, newRole: Exclude<DriveRole, "owner">) => {
    if (busy || !isOwner) return;
    void run(async () => {
      await shareDrive(drive.id, memberId, newRole);
      await onRefreshDrive();
    });
  };

  const handleRemoveAccess = (memberId: string) => {
    if (busy || !isOwner) return;
    void run(async () => {
      await unshareDrive(drive.id, memberId);
      await onRefreshDrive();
    });
  };

  const getMemberInitials = (name: string) => {
    const parts = name.trim().split(/\s+/);
    if (parts.length >= 2) {
      return (parts[0][0] + parts[1][0]).toUpperCase();
    }
    return name.slice(0, 2).toUpperCase();
  };

  const getMemberName = (memberId: string) => {
    const found = people.find((p) => p.userId === memberId);
    return found?.name ?? memberId;
  };

  if (!isOpen) return null;

  return (
    <Modal
      dividers={false}
      title={`Share "${drive.name}"`}
      onClose={onClose}
      maxWidth="lg"
      className="max-w-[480px]"
    >
      <div className="flex flex-col gap-5 w-full pt-1">
        {/* 1. Invite section (if owner) */}
        {isOwner && (
          <form className="flex flex-col gap-2.5 w-full" onSubmit={handleInvite}>
            {/* Input + Role Dropdown row */}
            <div className="flex items-center gap-2 w-full" ref={containerRef}>
              {/* Search text input */}
              <div className="relative flex-1 min-w-0">
                <input
                  aria-label="Search by name or email"
                  className="w-full h-9 px-3 text-caption rounded-lg border border-neutral-200 dark:border-[var(--puffle-border)] bg-card dark:bg-tray text-neutral-900 dark:text-white placeholder:text-neutral-400 dark:placeholder:text-neutral-500 focus:outline-none focus:border-neutral-400 dark:focus:border-[var(--puffle-border-strong)] transition-colors"
                  disabled={busy}
                  onChange={(e) => {
                    setSearchQuery(e.target.value);
                    setSelectedMember(null);
                    setDropdownOpen(true);
                  }}
                  onFocus={() => setDropdownOpen(true)}
                  placeholder="Search by name or email"
                  type="text"
                  value={searchQuery}
                />

                {/* Suggestions Dropdown */}
                {dropdownOpen && (
                  <div className="absolute top-full left-0 right-0 mt-1 z-50 max-h-48 overflow-y-auto rounded-lg border border-neutral-200 dark:border-[var(--puffle-border)] bg-popover dark:bg-tray shadow-xl p-1 text-caption">
                    {availableMembers.length === 0 ? (
                      <div className="py-2.5 px-3 text-center text-caption text-neutral-500 dark:text-neutral-400">
                        {searchQuery.trim() ? "No matching members found" : "No other members available"}
                      </div>
                    ) : (
                      availableMembers.map((member) => (
                        <button
                          key={member.userId}
                          className="w-full flex items-center justify-between px-3 py-2 text-left rounded-md hover:bg-muted dark:hover:bg-chip-fill/40 text-neutral-900 dark:text-white transition-colors cursor-pointer"
                          onClick={() => {
                            setSelectedMember(member);
                            setSearchQuery(member.name);
                            setDropdownOpen(false);
                          }}
                          type="button"
                        >
                          <div className="flex flex-col min-w-0">
                            <span className="font-medium truncate">{member.name}</span>
                            {member.email && (
                              <span className="text-caption text-neutral-500 dark:text-neutral-400 truncate">
                                {member.email}
                              </span>
                            )}
                          </div>
                          {selectedMember?.userId === member.userId && (
                            <CheckIcon className="size-3.5 text-neutral-900 dark:text-white shrink-0 ml-2" />
                          )}
                        </button>
                      ))
                    )}
                  </div>
                )}
              </div>

              {/* Role dropdown */}
              <Select
                disabled={busy}
                onValueChange={(val) =>
                  setInviteRole(val === "viewer" ? "viewer" : "editor")
                }
                value={inviteRole}
              >
                <SelectTrigger
                  aria-label="Invite role"
                  className="!w-[105px] !min-w-[105px] shrink-0 h-9 px-3 text-caption rounded-lg border border-neutral-200 dark:border-[var(--puffle-border)] bg-card dark:bg-tray text-neutral-900 dark:text-white"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent className="min-w-[105px]">
                  <SelectItem value="editor">can edit</SelectItem>
                  <SelectItem value="viewer">can view</SelectItem>
                </SelectContent>
              </Select>

              <button
                className="button primary text-action h-9 px-4 rounded-lg shrink-0 disabled:opacity-50 cursor-pointer"
                disabled={busy || !selectedMember}
                type="submit"
              >
                Invite
              </button>
            </div>
          </form>
        )}

        {/* 2. People with access section */}
        <div className="flex flex-col gap-2.5 w-full">
          <h3 className="subheading text-caption text-neutral-500 dark:text-neutral-400">
            PEOPLE WITH ACCESS
          </h3>

          <div className="flex flex-col divide-y divide-neutral-100 dark:divide-neutral-800/60 max-h-[260px] overflow-y-auto w-full">
            {/* Owner Row */}
            <div className="flex items-center justify-between py-2.5 gap-3">
              <div className="flex items-center gap-2.5 min-w-0">
                <div className="size-7.5 rounded-full bg-tray text-neutral-700 dark:text-neutral-300 flex items-center justify-center text-chip shrink-0">
                  {currentUser ? getMemberInitials(currentUser.name) : "OW"}
                </div>
                <div className="flex items-center gap-1.5 min-w-0">
                  <span className="text-chip text-neutral-900 dark:text-neutral-100 truncate">
                    {currentUser?.name ?? "Owner"}
                  </span>
                  {isOwner && (
                    <span className="text-caption text-neutral-400 dark:text-neutral-500 shrink-0">
                      (you)
                    </span>
                  )}
                </div>
              </div>
              <span className="text-chip text-neutral-500 dark:text-neutral-400 px-1 shrink-0">
                Owner
              </span>
            </div>

            {/* Other Members / Grants */}
            {grants.map((grant) => {
              const name = getMemberName(grant.memberId);
              const isCurrentMember = currentUser?.userId === grant.memberId;

              return (
                <div
                  className="flex items-center justify-between py-2.5 gap-3 hover:bg-muted/50 rounded-lg px-0.5 transition-colors"
                  key={grant.memberId}
                >
                  {/* Left: Avatar + Name */}
                  <div className="flex items-center gap-2.5 min-w-0">
                    <div className="size-7.5 rounded-full bg-tray text-neutral-700 dark:text-neutral-300 flex items-center justify-center text-chip shrink-0">
                      {getMemberInitials(name)}
                    </div>
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span className="text-chip text-neutral-900 dark:text-neutral-100 truncate">
                        {name}
                      </span>
                      {isCurrentMember && (
                        <span className="text-caption text-neutral-400 dark:text-neutral-500 shrink-0">
                          (you)
                        </span>
                      )}
                    </div>
                  </div>

                  {/* Right: Role Select & Actions */}
                  <div className="flex items-center gap-1.5 shrink-0">
                    {isOwner ? (
                      <>
                        <Select
                          disabled={busy}
                          onValueChange={(val) =>
                            handleChangeRole(
                              grant.memberId,
                              val === "viewer" ? "viewer" : "editor"
                            )
                          }
                          value={grant.role}
                        >
                          <SelectTrigger
                            aria-label={`Role for ${name}`}
                            className="!w-[102px] !min-w-[102px] h-8 px-2.5 text-caption bg-transparent border-neutral-200 dark:border-neutral-800 rounded-md text-neutral-700 dark:text-neutral-300 gap-1.5"
                          >
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="editor">can edit</SelectItem>
                            <SelectItem value="viewer">can view</SelectItem>
                          </SelectContent>
                        </Select>

                        <Hint label="Remove access">
                          <button
                            aria-label={`Remove ${name}`}
                            className="size-7 flex items-center justify-center rounded-md text-neutral-400 hover:text-[var(--danger)] hover:bg-muted transition-colors cursor-pointer"
                            disabled={busy}
                            onClick={() => handleRemoveAccess(grant.memberId)}
                            type="button"
                          >
                            <TrashIcon className="size-3.5" />
                          </button>
                        </Hint>
                      </>
                    ) : (
                      <span className="text-chip text-neutral-500 dark:text-neutral-400 px-2 py-0.5 capitalize">
                        {grant.role === "editor" ? "can edit" : "can view"}
                      </span>
                    )}
                  </div>
                </div>
              );
            })}
          </div>

          {/* Empty state when nobody else has access */}
          {grants.length === 0 && (
            <div className="pt-2 text-caption text-neutral-500 dark:text-neutral-400">
              Nobody else has access yet.
            </div>
          )}
        </div>
      </div>
    </Modal>
  );
}
