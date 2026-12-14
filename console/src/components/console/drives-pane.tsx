"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { motion } from "motion/react";
import { BuildingIcon, EllipsisIcon, PencilIcon, PlusIcon, TrashIcon, UserIcon, UsersIcon } from "@/components/ui/icons";
import { OwnerAvatar } from "./owner-avatar";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { PaneTop } from "./pane-header";
import { ActionButton } from "@/components/ui/action-button";
import { FilterMenu, filterGroup } from "@/components/ui/filter-menu";
import { SearchBar } from "@/components/ui/search-bar";
import { cn } from "@/lib/utils";
import { DriveFolderSilhouette, driveFolderBodyClass, driveFolderClass, driveGridClass } from "./drive-folder";
import { DRIVES_BODY_SKELETON, SkeletonBlocks } from "./page-skeleton";
import { Modal } from "@/components/ui/modal";
import { ConfirmDialog } from "./confirm-dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  ApiError,
  createDrive,
  deleteDrive,
  getOrganization,
  listDriveFiles,
  listDriveMembers,
  listDrives,
  renameDrive,
  type Drive,
  type DriveFile,
  type DriveMember,
  type OrgDirectory,
  type OrgMember
} from "@/lib/console-api";
import { peekQuery } from "@/lib/query-cache";
import { DriveDetailView } from "./drive-detail-view";
import { DriveShareModal } from "./drive-share-modal";

/**
 * Drives: files that belong to a person or to a group, with permissions. This is
 * the console side of the same distinction the runtime makes, and the whole
 * reason the pane exists: memory is the workspace's and every chat reads it,
 * while a drive is reached only by the member who owns it and the people it was
 * shared with.
 */

// The menu's own "All" would not say all of what, so it names the drives.
const DRIVE_FILTER_OPTIONS = [
  { value: "all", label: "All drives" },
  { value: "shared", label: "Shared" },
  { value: "my_drive", label: "My drive" }
] as const;

type DriveFilterTab = (typeof DRIVE_FILTER_OPTIONS)[number]["value"];

export interface DrivesPaneProps {
  onChanged?: () => void;
}

export function DrivesPane({ onChanged }: DrivesPaneProps = {}) {
  // The page starts from the last answers its reads returned; the reads in
  // the mount effect below still run and replace them.
  const [drives, setDrives] = useState<Drive[] | null>(() => peekQuery<Drive[]>(["drives"]) ?? null);
  const [modalDriveId, setModalDriveId] = useState<string | null>(null);
  const [files, setFiles] = useState<DriveFile[]>([]);
  const [grants, setGrants] = useState<DriveMember[]>([]);
  const [allGrants, setAllGrants] = useState<Record<string, DriveMember[]>>({});
  const [cachedOrganization] = useState(() => peekQuery<OrgDirectory>(["organization"]));
  const [people, setPeople] = useState<OrgMember[]>(() => cachedOrganization?.members ?? []);
  const [canManageOrg, setCanManageOrg] = useState(cachedOrganization?.canManage ?? false);
  const [newDrive, setNewDrive] = useState("");
  const [createDialogOpen, setCreateDialogOpen] = useState(false);
  const [renamingDrive, setRenamingDrive] = useState<Drive | null>(null);
  const [sharingDrive, setSharingDrive] = useState<Drive | null>(null);
  const [shareGrants, setShareGrants] = useState<DriveMember[]>([]);
  const [deletingDrive, setDeletingDrive] = useState<Drive | null>(null);
  const [activeTab, setActiveTab] = useState<DriveFilterTab>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const selectedDrive = drives?.find((drive) => drive.id === modalDriveId) ?? null;
  const currentMember = people.find((p) => p.you);
  const isOrgAdmin = canManageOrg || currentMember?.role === "org:admin";

  const lastDriveRef = useRef(modalDriveId);
  useLayoutEffect(() => {
    if (modalDriveId !== lastDriveRef.current) {
      lastDriveRef.current = modalDriveId;
      const main = document.querySelector(".main");
      if (main) {
        main.scrollTop = 0;
      }
      document.documentElement.scrollTop = 0;
      document.body.scrollTop = 0;
      window.scrollTo({ top: 0, left: 0, behavior: "instant" });
    }
  }, [modalDriveId]);

  const fail = useCallback((cause: unknown) => {
    if (cause instanceof ApiError) {
      const reason = cause.details?.reason;
      setError(typeof reason === "string" ? reason : cause.message);
      return;
    }
    setError(String(cause));
  }, []);

  const refreshDrives = useCallback(async () => {
    const next = await listDrives();
    setDrives(next);
    // Pre-fetch member grants for shared drives for hover avatar preview
    void (async () => {
      const grantsMap: Record<string, DriveMember[]> = {};
      await Promise.all(
        next
          .filter((d) => d.kind === "shared")
          .map(async (d) => {
            try {
              grantsMap[d.id] = await listDriveMembers(d.id);
            } catch {
              // Ignore preview fetch errors
            }
          })
      );
      setAllGrants((prev) => ({ ...prev, ...grantsMap }));
    })();
  }, []);

  useEffect(() => {
    void refreshDrives().catch(fail);
    void getOrganization()
      .then((organization) => {
        setPeople(organization.members);
        setCanManageOrg(organization.canManage);
      })
      .catch(() => setPeople([]));
  }, [fail, refreshDrives]);

  const refreshDrive = useCallback(
    async (driveId: string) => {
      const [f, g] = await Promise.all([
        listDriveFiles(driveId),
        listDriveMembers(driveId)
      ]);
      setFiles(f);
      setGrants(g);
      setAllGrants((prev) => ({ ...prev, [driveId]: g }));
    },
    []
  );

  useEffect(() => {
    if (modalDriveId === null) {
      setFiles([]);
      setGrants([]);
      return;
    }
    setError(null);
    void refreshDrive(modalDriveId).catch(fail);
  }, [fail, refreshDrive, modalDriveId]);

  const run = (work: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    void work()
      .catch(fail)
      .finally(() => setBusy(false));
  };

  const handleCreateDrive = (e: React.FormEvent) => {
    e.preventDefault();
    const name = newDrive.trim();
    if (name.length === 0 || busy) return;
    run(async () => {
      const drive = await createDrive(name);
      setNewDrive("");
      setCreateDialogOpen(false);
      await refreshDrives();
      onChanged?.();
      setModalDriveId(drive.id);
    });
  };

  const filteredDrives = drives?.filter((drive) => {
    if (activeTab === "shared") {
      if (drive.kind !== "shared" && drive.kind !== "organization") return false;
    } else if (activeTab === "my_drive") {
      if (drive.kind !== "personal" && drive.role !== "owner") return false;
    }
    if (searchQuery.trim().length > 0) {
      return drive.name.toLowerCase().includes(searchQuery.trim().toLowerCase());
    }
    return true;
  });

  if (selectedDrive !== null) {
    return (
      <TooltipProvider delayDuration={150}>
        <div className="content flex flex-col h-full min-h-0 w-full overflow-hidden">
          {error !== null && <p className="composer-error shrink-0">{error}</p>}
          <div className="scroll-surface flex-1 min-h-0 overflow-y-auto pr-1 pb-6">
            <DriveDetailView
              drive={selectedDrive}
              files={files}
              grants={grants}
              onBack={() => setModalDriveId(null)}
              onError={fail}
              onRefreshDrive={async () => {
                if (selectedDrive.id) {
                  await refreshDrive(selectedDrive.id);
                  onChanged?.();
                }
              }}
              onRefreshDrives={async () => {
                await refreshDrives();
                onChanged?.();
              }}
              people={people}
            />
          </div>
        </div>
      </TooltipProvider>
    );
  }

  return (
    <TooltipProvider delayDuration={150}>
      <div
        data-slot="drives-page"
        data-testid="drives-page"
        className="content w-full pb-4"
      >
        <PaneTop
          action={
            <ActionButton
              data-tour="drives-new"
              variant="primary"
              onClick={() => setCreateDialogOpen(true)}
            >
              <PlusIcon aria-hidden />
              New drive
            </ActionButton>
          }
          subtitle="Store and share files with your workspace."
          title="Puffle Drives"
          search={
            <SearchBar
              aria-label="Search drives"
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape") setSearchQuery("");
              }}
            />
          }
          filters={
            <FilterMenu
              groups={[filterGroup({ label: "Show", options: DRIVE_FILTER_OPTIONS, value: activeTab, onValueChange: setActiveTab })]}
              label="Filter drives"
            />
          }
        />

        {error !== null && <p className="composer-error">{error}</p>}

        {/* 3. Drive grid: scrolls with the page, under its pinned top */}
        <div className="pt-4 pb-6">
          {drives === null ? (
            <>
              <p role="status" className="sr-only">Loading drives...</p>
              <SkeletonBlocks blocks={DRIVES_BODY_SKELETON} />
            </>
          ) : filteredDrives?.length === 0 ? (
            <div className="py-12 text-center text-caption text-neutral-500 dark:text-neutral-400" data-tour="drives-empty">
              {searchQuery.trim().length > 0 ? `No drives matching "${searchQuery}"` : "No drives found."}
            </div>
          ) : (
            <div className={driveGridClass}>
              {filteredDrives?.map((drive) => {
                // Delete permission logic:
                // - Organization drive: only if current user is an org admin
                // - My drive / Shared drive: only if current user is the owner / creator
                const canDelete =
                  drive.kind === "organization"
                    ? isOrgAdmin
                    : drive.role === "owner" || (currentMember && drive.ownerMemberId === currentMember.userId);

                // Members for avatar stack (only for shared and organization drives):
                let driveMembers: { id: string; name: string; imageUrl: string | null }[] = [];
                if (drive.kind === "organization") {
                  driveMembers = people.map((p) => ({ id: p.userId, name: p.name, imageUrl: p.imageUrl }));
                } else if (drive.kind === "shared") {
                  const driveGrants = allGrants[drive.id] ?? (drive.id === modalDriveId ? grants : []);
                  const owner = people.find((p) => p.userId === drive.ownerMemberId);
                  const memberList: { id: string; name: string; imageUrl: string | null }[] = [];
                  if (owner) memberList.push({ id: owner.userId, name: owner.name, imageUrl: owner.imageUrl });
                  for (const g of driveGrants) {
                    if (!memberList.some((m) => m.id === g.memberId)) {
                      const found = people.find((p) => p.userId === g.memberId);
                      memberList.push({ id: g.memberId, name: found?.name ?? g.memberId, imageUrl: found?.imageUrl ?? null });
                    }
                  }
                  driveMembers = memberList.length > 0
                    ? memberList
                    : (currentMember ? [{ id: currentMember.userId, name: currentMember.name, imageUrl: currentMember.imageUrl }] : []);
                }

                const visibleAvatars = driveMembers.slice(0, 3);
                const overflowCount = driveMembers.length - visibleAvatars.length;

                return (
                  <article
                    className={cn(driveFolderClass, "cursor-pointer select-none outline-none focus:outline-none focus-visible:outline-none")}
                    data-tour="drive-card"
                    data-tour-label={drive.name}
                    key={drive.id}
                    onClick={() => {
                      setModalDriveId(drive.id);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        setModalDriveId(drive.id);
                      }
                    }}
                    tabIndex={0}
                  >
                    <DriveFolderSilhouette />

                    {/* TOP RIGHT: 3-dot dropdown menu shifted slightly lower */}
                    <div
                      className="drive-options absolute top-4 right-3.5 z-20 shrink-0 opacity-0 group-hover:opacity-100 transition-opacity duration-150 !cursor-pointer"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <button
                            type="button"
                            aria-label="Drive options"
                            className="drive-options-button size-6 flex items-center justify-center rounded-md text-neutral-400 hover:text-neutral-900 hover:bg-tray dark:text-neutral-500 dark:hover:text-white transition-colors !cursor-pointer outline-none border-0 focus:outline-none focus-visible:outline-none focus:ring-0 focus-visible:ring-0 data-[state=open]:bg-tray dark:data-[state=open]:text-white"
                            onClick={(e) => e.stopPropagation()}
                          >
                            <EllipsisIcon className="size-4 pointer-events-none" />
                          </button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end">
                          <DropdownMenuItem
                            onClick={(e) => {
                              e.stopPropagation();
                              setSharingDrive(drive);
                              setShareGrants(allGrants[drive.id] ?? []);
                              void listDriveMembers(drive.id)
                                .then((g) => {
                                  setShareGrants(g);
                                  setAllGrants((prev) => ({ ...prev, [drive.id]: g }));
                                })
                                .catch(fail);
                            }}
                          >
                            <UsersIcon />
                            <span>Members</span>
                          </DropdownMenuItem>
                          {canDelete && (
                            <DropdownMenuItem
                              onClick={(e) => {
                                e.stopPropagation();
                                setRenamingDrive(drive);
                              }}
                              >
                              <PencilIcon />
                              <span>Rename</span>
                            </DropdownMenuItem>
                          )}
                          {canDelete && (
                            <DropdownMenuItem
                              variant="destructive"
                              onClick={(e) => {
                                e.stopPropagation();
                                setDeletingDrive(drive);
                              }}
                              >
                              <TrashIcon />
                              <span>Delete</span>
                            </DropdownMenuItem>
                          )}
                        </DropdownMenuContent>
                      </DropdownMenu>
                    </div>

                    {/* ENLARGED INNER BODY CONTAINER */}
                    <div className={cn(driveFolderBodyClass, "cursor-pointer")}>
                      {/* Org / Drive icon & Drive Name placed just above the separating line */}
                      <div className="flex items-center gap-2 min-w-0 mb-3">
                        {drive.kind === "organization" ? (
                          <BuildingIcon className="size-4 text-neutral-600 dark:text-neutral-400 shrink-0" />
                        ) : drive.kind === "shared" ? (
                          <UsersIcon className="size-4 text-neutral-600 dark:text-neutral-400 shrink-0" />
                        ) : (
                          <UserIcon className="size-4 text-neutral-600 dark:text-neutral-400 shrink-0" />
                        )}
                        <span className="text-item-title text-neutral-900 dark:text-neutral-100 truncate">
                          {drive.name}
                        </span>
                      </div>

                      {/* Separating Line */}
                      <div className="w-full h-px bg-muted mb-2.5" />

                      {/* Bottom Row: User Avatar on Left, Item Count on Right */}
                      <div className="flex items-center justify-between gap-2 min-h-[22px]">
                        {/* Bottom Left: Member avatars */}
                        <div className="flex items-center -space-x-1.5 shrink-0" aria-label="Drive members">
                          {driveMembers.length > 0 ? (
                            <>
                              {visibleAvatars.map((member) => (
                                <Tooltip key={member.id}>
                                  <TooltipTrigger asChild>
                                    <OwnerAvatar
                                      ariaLabel={member.name}
                                      className="size-5.5 border-2 border-white dark:border-card text-[9px] font-medium shadow-2xs"
                                      imageUrl={member.imageUrl}
                                      name={member.name}
                                    />
                                  </TooltipTrigger>
                                  <TooltipContent side="top">
                                    <span>{member.name}</span>
                                  </TooltipContent>
                                </Tooltip>
                              ))}
                              {overflowCount > 0 && (
                                <span className="inline-flex items-center justify-center size-5.5 rounded-full border-2 border-white dark:border-card bg-muted text-[9px] font-medium text-neutral-500 dark:text-neutral-400 select-none shadow-2xs">
                                  +{overflowCount}
                                </span>
                              )}
                            </>
                          ) : currentMember ? (
                            <Tooltip>
                              <TooltipTrigger asChild>
                                <OwnerAvatar
                                  ariaLabel={currentMember.name}
                                  className="size-5.5 border-2 border-white dark:border-card text-[9px] font-medium shadow-2xs"
                                  imageUrl={currentMember.imageUrl}
                                  name={currentMember.name}
                                />
                              </TooltipTrigger>
                              <TooltipContent side="top">
                                <span>{currentMember.name}</span>
                              </TooltipContent>
                            </Tooltip>
                          ) : null}
                        </div>

                        {/* Bottom Right: Number of items */}
                        <div className="text-neutral-500 dark:text-neutral-400 text-chip">
                          {drive.fileCount} {drive.fileCount === 1 ? "item" : "items"}
                        </div>
                      </div>
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </div>

        {/* Create Drive Modal */}
        {createDialogOpen && (
          <Modal
            dividers={false}
            title="Create New Drive"
            onClose={() => {
              if (!busy) setCreateDialogOpen(false);
            }}
            primaryAction={{
              label: "Create Drive",
              onClick: () => {
                const trimmed = newDrive.trim();
                if (trimmed.length === 0 || busy) return;
                run(async () => {
                  await createDrive(trimmed);
                  setNewDrive("");
                  setCreateDialogOpen(false);
                  await refreshDrives();
                });
              },
              disabled: busy || newDrive.trim().length === 0,
              loading: busy,
              loadingLabel: "Creating..."
            }}
            secondaryAction={{
              label: "Cancel",
              onClick: () => setCreateDialogOpen(false),
              disabled: busy
            }}
            maxWidth="md"
          >
            <form
              onSubmit={(e) => {
                e.preventDefault();
                const trimmed = newDrive.trim();
                if (trimmed.length === 0 || busy) return;
                run(async () => {
                  await createDrive(trimmed);
                  setNewDrive("");
                  setCreateDialogOpen(false);
                  await refreshDrives();
                });
              }}
              className="py-2"
            >
              <label className="block text-chip text-neutral-700 dark:text-neutral-300 mb-1.5">
                Drive Name
              </label>
              <input
                aria-label="New shared drive name"
                className="field-input text-body h-9 w-full"
                disabled={busy}
                maxLength={120}
                onChange={(event) => setNewDrive(event.target.value)}
                placeholder="e.g. Project Assets, Marketing"
                value={newDrive}
                autoFocus
              />
            </form>
          </Modal>
        )}

        {/* Rename Drive Modal */}
        {renamingDrive !== null && (
          <RenameDriveModal
            busy={busy}
            drive={renamingDrive}
            onClose={() => setRenamingDrive(null)}
            onSave={(newName) => {
              const target = renamingDrive;
              if (!target) return;
              run(async () => {
                await renameDrive(target.id, newName);
                setRenamingDrive(null);
                await refreshDrives();
              });
            }}
          />
        )}

        {/* Share / Members Modal */}
        {sharingDrive !== null && (
          <DriveShareModal
            drive={sharingDrive}
            isOpen={true}
            onClose={() => setSharingDrive(null)}
            grants={shareGrants}
            people={people}
            onError={fail}
            onRefreshDrive={async () => {
              if (sharingDrive) {
                const g = await listDriveMembers(sharingDrive.id);
                setShareGrants(g);
                setAllGrants((prev) => ({ ...prev, [sharingDrive.id]: g }));
                await refreshDrives();
              }
            }}
          />
        )}

        {/* Delete Drive Modal */}
        {deletingDrive !== null && (
          <ConfirmDialog
            title={`Delete "${deletingDrive.name}"`}
            confirmLabel="Delete"
            busyLabel="Deleting..."
            busy={busy}
            onCancel={() => setDeletingDrive(null)}
            onConfirm={() => {
              const target = deletingDrive;
              if (!target) return;
              setDrives((prev) => (prev ? prev.filter((d) => d.id !== target.id) : prev));
              setDeletingDrive(null);
              run(async () => {
                await deleteDrive(target.id);
                await refreshDrives();
              });
            }}
          >
            <p>This action cannot be undone.</p>
          </ConfirmDialog>
        )}
      </div>
    </TooltipProvider>
  );
}

function RenameDriveModal({
  drive,
  busy,
  onClose,
  onSave
}: {
  drive: Drive;
  busy: boolean;
  onClose: () => void;
  onSave: (newName: string) => void;
}) {
  const [name, setName] = useState(drive.name);
  const inputRef = useRef<HTMLInputElement>(null);

  const trimmed = name.trim();
  const canSave = !busy && trimmed.length > 0 && trimmed !== drive.name;

  return (
    <Modal
      dividers={false}
      autoFocusButton="none"
      title="Rename Drive"
      onClose={busy ? () => undefined : onClose}
      primaryAction={{
        label: "Save",
        onClick: () => {
          if (canSave) onSave(trimmed);
        },
        disabled: !canSave,
        loading: busy,
        loadingLabel: "Saving..."
      }}
      secondaryAction={{
        label: "Cancel",
        onClick: onClose,
        disabled: busy
      }}
      maxWidth="md"
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (canSave) onSave(trimmed);
        }}
        className="py-2"
      >
        <label className="block text-chip text-neutral-700 dark:text-neutral-300 mb-1.5">
          New name
        </label>
        <input
          aria-label="New name"
          className="field-input text-body h-9 w-full"
          disabled={busy}
          maxLength={120}
          onChange={(event) => setName(event.target.value)}
          onClick={(e) => e.currentTarget.select()}
          onFocus={(e) => e.currentTarget.select()}
          placeholder="e.g. Project Assets, Marketing"
          value={name}
          ref={inputRef}
        />
      </form>
    </Modal>
  );
}
