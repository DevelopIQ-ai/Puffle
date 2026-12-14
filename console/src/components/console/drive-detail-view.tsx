"use client";

import { useEffect, useRef, useState } from "react";
import {
  BuildingIcon,
  CheckIcon,
  FileArchiveIcon,
  FileCodeIcon,
  FileIcon,
  FileImageIcon,
  FileTextIcon,
  FolderIcon,
  PencilIcon,
  SearchIcon,
  TrashIcon,
  UploadIcon,
  UserIcon,
  UsersIcon,
  XIcon
} from "@/components/ui/icons";
import { OwnerAvatar } from "./owner-avatar";
import { ActionButton } from "@/components/ui/action-button";
import { PaneBreadcrumb } from "@/components/ui/pane-breadcrumb";
import { PageTitle } from "@/components/ui/typography";
import {
  deleteDriveFile,
  driveFileLink,
  renameDrive,
  type Drive,
  type DriveFile,
  type DriveMember,
  type DriveRole,
  type OrgMember
} from "@/lib/console-api";
import { ConfirmDialog } from "./confirm-dialog";
import { DriveUploadModal } from "./drive-upload-modal";
import { DriveShareModal } from "./drive-share-modal";
import { Hint } from "@/components/ui/hint";

interface DriveDetailViewProps {
  drive: Drive;
  files: DriveFile[];
  grants: DriveMember[];
  people: OrgMember[];
  onBack: () => void;
  onRefreshDrive: () => Promise<void>;
  onRefreshDrives: () => Promise<void>;
  onError: (cause: unknown) => void;
}

function formatBytes(bytes: number): string {
  if (bytes === 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let scaled = bytes;
  let unit = 0;
  while (scaled >= 1024 && unit < units.length - 1) {
    scaled /= 1024;
    unit += 1;
  }
  return `${unit === 0 ? scaled : scaled.toFixed(scaled < 10 ? 1 : 0)} ${units[unit]}`;
}

function formatGbOrAppropriate(bytes: number): string {
  const gb = bytes / (1024 * 1024 * 1024);
  if (gb >= 0.1 || bytes === 0) {
    return `${gb % 1 === 0 ? gb.toFixed(0) : gb.toFixed(1)} GB`;
  }
  return formatBytes(bytes);
}

function memberName(members: readonly OrgMember[], memberId: string): string {
  const found = members.find((member) => member.userId === memberId);
  return found?.name ?? memberId;
}

function getFileIcon(contentType: string, name: string) {
  const ext = name.split(".").pop()?.toLowerCase();
  if (contentType.startsWith("image/") || ["png", "jpg", "jpeg", "gif", "svg", "webp"].includes(ext ?? "")) {
    return <FileImageIcon className="size-4 text-neutral-500 dark:text-neutral-400 shrink-0" />;
  }
  if (contentType === "application/pdf" || ext === "pdf") {
    return <FileTextIcon className="size-4 text-neutral-500 dark:text-neutral-400 shrink-0" />;
  }
  if (["zip", "tar", "gz", "7z", "rar"].includes(ext ?? "") || contentType.includes("zip") || contentType.includes("compressed")) {
    return <FileArchiveIcon className="size-4 text-neutral-500 dark:text-neutral-400 shrink-0" />;
  }
  if (["js", "ts", "tsx", "jsx", "json", "html", "css", "py", "rs", "go", "sh", "sql"].includes(ext ?? "") || contentType.includes("json") || contentType.includes("javascript")) {
    return <FileCodeIcon className="size-4 text-neutral-500 dark:text-neutral-400 shrink-0" />;
  }
  return <FileIcon className="size-4 text-neutral-500 dark:text-neutral-400 shrink-0" />;
}

export function DriveDetailView({
  drive,
  files,
  grants,
  people,
  onBack,
  onRefreshDrive,
  onRefreshDrives,
  onError
}: DriveDetailViewProps) {
  const [uploadModalOpen, setUploadModalOpen] = useState(false);
  const [shareModalOpen, setShareModalOpen] = useState(false);
  const [deletingFileName, setDeletingFileName] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [isRenaming, setIsRenaming] = useState(false);
  const [renameValue, setRenameValue] = useState(drive.name);
  const [fileSearchQuery, setFileSearchQuery] = useState("");
  const [fileSearchOpen, setFileSearchOpen] = useState(false);
  const renameInputRef = useRef<HTMLInputElement>(null);
  const fileSearchInputRef = useRef<HTMLInputElement>(null);

  const canEdit = drive.role !== "viewer";
  const isOwner = drive.role === "owner";

  useEffect(() => {
    setRenameValue(drive.name);
    setIsRenaming(false);
  }, [drive.name, drive.id]);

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

  const handleRenameSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = renameValue.trim();
    if (trimmed.length === 0 || trimmed === drive.name || busy) {
      setIsRenaming(false);
      setRenameValue(drive.name);
      return;
    }
    void run(async () => {
      await renameDrive(drive.id, trimmed);
      setIsRenaming(false);
      await Promise.all([onRefreshDrive(), onRefreshDrives()]);
    });
  };

  const openFile = (name: string) => {
    void run(async () => {
      const link = document.createElement("a");
      link.href = await driveFileLink(drive.id, name);
      link.rel = "noopener";
      link.target = "_blank";
      link.click();
    });
  };

  const percentage =
    drive.bytesLimit > 0
      ? Math.min(100, Math.max(0, (drive.bytes / drive.bytesLimit) * 100))
      : 0;

  const usedDisplay = formatGbOrAppropriate(drive.bytes);
  const totalDisplay = formatGbOrAppropriate(drive.bytesLimit);

  const filteredFiles = files.filter((file) => {
    if (fileSearchQuery.trim().length === 0) return true;
    return file.name.toLowerCase().includes(fileSearchQuery.trim().toLowerCase());
  });

  return (
    <div className="flex flex-col gap-6 w-full animate-in fade-in-0 duration-150">
      {/* 1. Breadcrumb navigation, the console's own, so a drive and an
             automation are found the same way. */}
      <PaneBreadcrumb
        steps={[{ label: "Drives", onClick: onBack }, { label: drive.name }]}
      />

      {/* 2. Heading row (Logo + Drive Name / Inline Edit + Right: Avatar Stack + Share Button) */}
      <div className="flex items-center justify-between gap-4 min-h-[32px]">
        {/* Left: Logo + Name */}
        <div className="flex items-center gap-2.5 min-w-0">
          <span className="flex items-center justify-center size-7 rounded-full bg-muted text-neutral-600 dark:text-neutral-400 shrink-0">
            {drive.kind === "organization" ? (
              <BuildingIcon className="size-4" />
            ) : drive.kind === "shared" ? (
              <UsersIcon className="size-4" />
            ) : (
              <UserIcon className="size-4" />
            )}
          </span>

          {isRenaming ? (
            <form className="flex items-center gap-1.5 min-w-0" onSubmit={handleRenameSubmit}>
              <input
                aria-label="Drive name"
                className="field-input text-item-title px-2.5 h-7 w-48 sm:w-56"
                disabled={busy}
                maxLength={120}
                onChange={(e) => setRenameValue(e.target.value)}
                ref={renameInputRef}
                value={renameValue}
                autoFocus
              />
              <button
                aria-label="Save name"
                className="flex items-center justify-center size-7 rounded-md bg-puffle-fill text-puffle-on-fill hover:opacity-90 disabled:opacity-50 transition-all shrink-0"
                disabled={busy || renameValue.trim().length === 0}
                type="submit"
              >
                <CheckIcon className="size-4" />
              </button>
              <button
                aria-label="Cancel rename"
                className="flex items-center justify-center size-7 rounded-md border border-neutral-300 dark:border-neutral-700 bg-transparent text-neutral-600 dark:text-neutral-300 hover:bg-muted transition-colors shrink-0"
                disabled={busy}
                onClick={() => {
                  setIsRenaming(false);
                  setRenameValue(drive.name);
                }}
                type="button"
              >
                <XIcon className="size-4" />
              </button>
            </form>
          ) : (
            <div className="flex items-center gap-2 min-w-0">
              <PageTitle className="truncate">
                {drive.name}
              </PageTitle>
              {isOwner && (
                <Hint label="Rename drive">
                  <button
                    aria-label="Rename drive"
                    className="p-1 rounded-md text-neutral-400 hover:text-neutral-900 hover:bg-muted dark:hover:text-white transition-colors shrink-0"
                    disabled={busy}
                    onClick={() => {
                      setIsRenaming(true);
                      setTimeout(() => {
                        renameInputRef.current?.focus();
                        renameInputRef.current?.select();
                      }, 50);
                    }}
                    type="button"
                  >
                    <PencilIcon className="size-3.5" />
                  </button>
                </Hint>
              )}
            </div>
          )}
        </div>

        {/* Right: Avatar stack + Share Button (for personal/shared drives) */}
        {drive.kind !== "organization" && (
          <div className="flex items-center gap-2 shrink-0">
            {/* Avatar Stack if there are members with access */}
            {grants.length > 0 && (
              <div className="flex items-center -space-x-1.5 overflow-hidden py-0.5">
                {grants.slice(0, 3).map((grant) => {
                  const name = memberName(people, grant.memberId);
                  return (
                    <OwnerAvatar
                      ariaLabel={name}
                      className="size-6 border-2 border-white dark:border-neutral-950 text-[9px] font-medium"
                      imageUrl={people.find((p) => p.userId === grant.memberId)?.imageUrl ?? null}
                      key={grant.memberId}
                      name={name}
                      title={`${name} (${grant.role})`}
                    />
                  );
                })}
                {grants.length > 3 && (
                  <Hint label={`+${grants.length - 3} more`}>
                    <div className="size-6 rounded-full bg-muted text-neutral-600 dark:text-neutral-400 border-2 border-white dark:border-neutral-950 flex items-center justify-center text-[9px] font-medium shrink-0">
                      +{grants.length - 3}
                    </div>
                  </Hint>
                )}
              </div>
            )}

            {/* Share Button */}
            <ActionButton onClick={() => setShareModalOpen(true)}>
              <UsersIcon aria-hidden />
              Share
            </ActionButton>
          </div>
        )}
      </div>

      {/* 3. Usage Section */}
      <section className="flex flex-col gap-2">
        <div className="flex items-center justify-between">
          <h2 className="subheading">
            Usage
          </h2>
          <span className="text-neutral-500 dark:text-neutral-400 text-caption">
            {usedDisplay} of {totalDisplay} used
          </span>
        </div>

        {/* Labeled Progress Bar */}
        <div className="h-1 w-full bg-tray rounded-full overflow-hidden">
          <div
            className="h-full bg-[#404040] dark:bg-[#D9D9D9] rounded-full transition-all duration-300"
            style={{ width: `${Math.max(percentage, percentage > 0 ? 1.5 : 0)}%` }}
          />
        </div>
      </section>

      {/* 4. Files Section */}
      <section className="flex flex-col gap-3">
        <div className="flex items-center justify-between gap-3">
          <h2 className="subheading">
            Files ({files.length})
          </h2>
          <div className="flex items-center gap-2">
            {/* Show search icon only once file count reaches roughly 15+ files */}
            {files.length >= 15 && (
              <div className="flex items-center gap-1.5 relative">
                {fileSearchOpen && (
                  <div className="relative flex items-center">
                    <input
                      ref={fileSearchInputRef}
                      type="text"
                      placeholder="Search files..."
                      value={fileSearchQuery}
                      onChange={(e) => setFileSearchQuery(e.target.value)}
                      className="h-8 pl-7.5 pr-2.5 text-caption rounded-lg border border-neutral-200 dark:border-neutral-700 bg-card dark:bg-tray text-neutral-900 dark:text-white focus:outline-none focus:ring-1 focus:ring-neutral-400 w-36 sm:w-44 transition-all"
                      autoFocus
                    />
                    <SearchIcon className="size-3.5 absolute left-2.5 text-neutral-400 pointer-events-none" />
                    {fileSearchQuery.length > 0 && (
                      <button
                        type="button"
                        onClick={() => setFileSearchQuery("")}
                        className="absolute right-2 text-neutral-400 hover:text-neutral-600 dark:hover:text-neutral-200"
                      >
                        <XIcon className="size-3" />
                      </button>
                    )}
                  </div>
                )}
                <button
                  type="button"
                  aria-label="Search files"
                  onClick={() => {
                    setFileSearchOpen((prev) => {
                      if (!prev) setTimeout(() => fileSearchInputRef.current?.focus(), 50);
                      else setFileSearchQuery("");
                      return !prev;
                    });
                  }}
                  className={`size-8 flex items-center justify-center rounded-lg border border-neutral-200 dark:border-neutral-800 bg-card text-neutral-600 dark:text-neutral-300 hover:bg-muted transition-colors ${
                    fileSearchOpen || fileSearchQuery.length > 0 ? "border-neutral-400 dark:border-neutral-600 bg-muted" : ""
                  }`}
                >
                  <SearchIcon className="size-3.5" />
                </button>
              </div>
            )}

            {canEdit && (
              <ActionButton disabled={busy} onClick={() => setUploadModalOpen(true)} variant="primary">
                <UploadIcon aria-hidden />
                Upload
              </ActionButton>
            )}
          </div>
        </div>

        {files.length === 0 ? (
          <div className="rounded-xl border border-dashed border-neutral-300 dark:border-neutral-800 py-12 px-4 flex flex-col items-center justify-center text-center gap-2 bg-background">
            <div className="flex size-10 items-center justify-center rounded-full bg-muted text-neutral-400 dark:text-neutral-500">
              <FolderIcon className="size-5" />
            </div>
            <p className="text-chip text-neutral-800 dark:text-neutral-200">
              No files in this drive yet
            </p>
            {canEdit && (
              <p className="text-caption text-neutral-500 dark:text-neutral-400">
                Click &ldquo;Upload&rdquo; above to add documents and media to this drive.
              </p>
            )}
          </div>
        ) : filteredFiles.length === 0 ? (
          <div className="rounded-xl border border-neutral-200 dark:border-[var(--puffle-border)] py-8 px-4 text-center text-caption text-neutral-500 dark:text-neutral-400 bg-card">
            No files matching &ldquo;{fileSearchQuery}&rdquo;
          </div>
        ) : (
          <div className="rounded-xl border border-neutral-200 dark:border-[var(--puffle-border)] divide-y divide-neutral-200 dark:divide-[var(--puffle-border)] max-h-[310px] overflow-y-auto bg-card shadow-xs">
            {filteredFiles.map((file) => (
              <div
                className="flex items-center justify-between gap-3 px-4 py-3 hover:bg-muted/60 dark:hover:bg-chip-fill/30 transition-colors"
                key={file.name}
              >
                {/* Left: file icon + name + size */}
                <div className="flex items-center gap-3 min-w-0">
                  {getFileIcon(file.contentType, file.name)}
                  <div className="flex flex-col min-w-0">
                    <Hint label="Click to download">
                      <button
                        className="text-left text-action text-neutral-900 dark:text-neutral-100 hover:underline truncate max-w-xs sm:max-w-md md:max-w-lg cursor-pointer"
                        disabled={busy}
                        onClick={() => openFile(file.name)}
                        type="button"
                      >
                        {file.name}
                      </button>
                    </Hint>
                    <span className="text-caption text-neutral-500 dark:text-neutral-400">
                      {formatBytes(file.size)} · {file.contentType}
                    </span>
                  </div>
                </div>

                {/* Right: Delete button */}
                <div className="flex items-center gap-1 shrink-0">
                  {canEdit && (
                    <Hint label="Delete file">
                      <button
                        aria-label={`Delete ${file.name}`}
                        className="p-1.5 rounded-md text-neutral-400 hover:text-red-500 hover:bg-muted dark:hover:bg-background transition-colors cursor-pointer"
                        disabled={busy}
                        onClick={() => setDeletingFileName(file.name)}
                        type="button"
                      >
                        <TrashIcon className="size-3.5" />
                      </button>
                    </Hint>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Upload Modal */}
      <DriveUploadModal
        drive={drive}
        isOpen={uploadModalOpen}
        onClose={() => setUploadModalOpen(false)}
        onError={onError}
        onUploaded={async () => {
          await Promise.all([onRefreshDrive(), onRefreshDrives()]);
        }}
      />

      {/* Share Access Modal */}
      <DriveShareModal
        drive={drive}
        isOpen={shareModalOpen}
        onClose={() => setShareModalOpen(false)}
        grants={grants}
        people={people}
        onError={onError}
        onRefreshDrive={onRefreshDrive}
      />

      {/* Delete File Modal */}
      {deletingFileName !== null && (
        <ConfirmDialog
          title={`Delete "${deletingFileName}"`}
          confirmLabel="Delete"
          busyLabel="Deleting..."
          busy={busy}
          onCancel={() => setDeletingFileName(null)}
          onConfirm={() => {
            const fileName = deletingFileName;
            if (!fileName) return;
            void run(async () => {
              await deleteDriveFile(drive.id, fileName);
              setDeletingFileName(null);
              await Promise.all([onRefreshDrive(), onRefreshDrives()]);
            });
          }}
        >
          <p>This action cannot be undone.</p>
        </ConfirmDialog>
      )}
    </div>
  );
}
