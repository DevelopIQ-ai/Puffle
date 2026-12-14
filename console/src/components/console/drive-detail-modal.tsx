"use client";

import { useEffect, useRef, useState, type DragEvent } from "react";
import {
  CheckIcon,
  FileArchiveIcon,
  FileCodeIcon,
  FileIcon,
  FileImageIcon,
  FileTextIcon,
  FolderIcon,
  LoaderIcon,
  PencilIcon,
  TrashIcon,
  UploadIcon,
  XIcon
} from "@/components/ui/icons";
import {
  deleteDriveFile,
  driveFileLink,
  renameDrive,
  shareDrive,
  unshareDrive,
  uploadDriveFile,
  type Drive,
  type DriveFile,
  type DriveMember,
  type DriveRole,
  type OrgMember
} from "@/lib/console-api";
import { Hint } from "@/components/ui/hint";

interface Uploading {
  name: string;
  fraction: number;
}

interface DriveDetailModalProps {
  drive: Drive;
  files: DriveFile[];
  grants: DriveMember[];
  people: OrgMember[];
  isOpen: boolean;
  initialSection?: "details" | "members";
  onClose: () => void;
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
    return <FileImageIcon className="size-4 text-emerald-500 shrink-0" />;
  }
  if (contentType === "application/pdf" || ext === "pdf") {
    return <FileTextIcon className="size-4 text-rose-500 shrink-0" />;
  }
  if (["zip", "tar", "gz", "7z", "rar"].includes(ext ?? "") || contentType.includes("zip") || contentType.includes("compressed")) {
    return <FileArchiveIcon className="size-4 text-amber-500 shrink-0" />;
  }
  if (["js", "ts", "tsx", "jsx", "json", "html", "css", "py", "rs", "go", "sh", "sql"].includes(ext ?? "") || contentType.includes("json") || contentType.includes("javascript")) {
    return <FileCodeIcon className="size-4 text-blue-500 shrink-0" />;
  }
  return <FileIcon className="size-4 text-neutral-400 shrink-0" />;
}

export function DriveDetailModal({
  drive,
  files,
  grants,
  people,
  isOpen,
  initialSection = "details",
  onClose,
  onRefreshDrive,
  onRefreshDrives,
  onError
}: DriveDetailModalProps) {
  const [uploading, setUploading] = useState<Uploading | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [busy, setBusy] = useState(false);
  const [shareWith, setShareWith] = useState("");
  const [shareRole, setShareRole] = useState<Exclude<DriveRole, "owner">>("editor");
  const [isRenaming, setIsRenaming] = useState(false);
  const [renameValue, setRenameValue] = useState(drive.name);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const modalRef = useRef<HTMLDivElement>(null);
  const membersSectionRef = useRef<HTMLElement>(null);
  const renameInputRef = useRef<HTMLInputElement>(null);

  const canEdit = drive.role !== "viewer";
  const isOwner = drive.role === "owner";

  useEffect(() => {
    setRenameValue(drive.name);
    setIsRenaming(false);
  }, [drive.name, drive.id]);

  const closeRef = useRef(onClose);
  useEffect(() => {
    closeRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) {
        closeRef.current();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    modalRef.current?.focus();

    if (initialSection === "members") {
      setTimeout(() => {
        membersSectionRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
      }, 50);
    }

    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isOpen, initialSection]);

  if (!isOpen) return null;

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

  const uploadFiles = (picked: readonly File[]) => {
    if (picked.length === 0 || !canEdit) return;
    void run(async () => {
      try {
        for (const file of picked) {
          setUploading({ name: file.name, fraction: 0 });
          await uploadDriveFile(drive.id, file, {
            onProgress: (fraction) => setUploading({ name: file.name, fraction })
          });
          await Promise.all([onRefreshDrive(), onRefreshDrives()]);
        }
      } finally {
        setUploading(null);
      }
    });
  };

  const handleDragOver = (e: DragEvent<HTMLDivElement>) => {
    if (!canEdit) return;
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(true);
  };

  const handleDragLeave = (e: DragEvent<HTMLDivElement>) => {
    if (!canEdit) return;
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(false);
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    if (!canEdit) return;
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(false);
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      uploadFiles([...e.dataTransfer.files]);
    }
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

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 dark:bg-black/60 p-4 backdrop-blur-[2px] animate-in fade-in-0 duration-150"
      onClick={onClose}
      role="presentation"
    >
      <div
        aria-labelledby="drive-modal-title"
        aria-modal="true"
        className="modal-surface relative w-full max-w-[560px] max-h-[90vh] p-6 transition-all duration-150 animate-in fade-in-0 zoom-in-95 shadow-[var(--modal-shadow)] flex flex-col overflow-y-auto bg-card border border-[#e6e8ec] dark:border-[var(--puffle-border)] text-neutral-900 dark:text-white rounded-xl focus:outline-none"
        onClick={(event) => event.stopPropagation()}
        ref={modalRef}
        role="dialog"
        tabIndex={-1}
      >
        {/* 1. Modal Header */}
        <header className="flex items-center justify-between gap-3 shrink-0 pb-4">
          {isRenaming ? (
            <form className="flex items-center gap-2 flex-1 min-w-0 mr-2" onSubmit={handleRenameSubmit}>
              <input
                aria-label="Drive name"
                className="field-input text-section-title py-1 h-9 flex-1"
                disabled={busy}
                maxLength={120}
                onChange={(e) => setRenameValue(e.target.value)}
                ref={renameInputRef}
                value={renameValue}
                autoFocus
              />
              <button
                aria-label="Save name"
                className="button primary small size-8 p-0 flex items-center justify-center shrink-0"
                disabled={busy || renameValue.trim().length === 0}
                type="submit"
              >
                <CheckIcon className="size-4" />
              </button>
              <button
                aria-label="Cancel rename"
                className="button small size-8 p-0 flex items-center justify-center shrink-0"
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
            <div className="flex items-center gap-2.5 min-w-0 flex-1">
              <h2
                className="text-page-title text-neutral-900 dark:text-white truncate"
                id="drive-modal-title"
              >
                {drive.name}
              </h2>
              {isOwner && (
                <Hint label="Rename drive">
                  <button
                    aria-label="Rename drive"
                    className="p-1.5 rounded-md text-neutral-400 hover:text-neutral-900 hover:bg-muted dark:hover:text-white transition-colors shrink-0"
                    disabled={busy}
                    onClick={() => {
                      setIsRenaming(true);
                      setTimeout(() => renameInputRef.current?.focus(), 50);
                    }}
                    type="button"
                  >
                    <PencilIcon className="size-3.5" />
                  </button>
                </Hint>
              )}
            </div>
          )}
          <button
            aria-label="Close"
            className="flex size-7 items-center justify-center cursor-pointer transition-colors focus:outline-none text-neutral-400 hover:text-neutral-900 hover:bg-muted dark:text-[color:var(--puffle-text-muted)] dark:hover:text-white rounded-md shrink-0 ml-auto"
            onClick={onClose}
            type="button"
          >
            <XIcon className="size-4" />
          </button>
        </header>

        <div className="flex flex-col gap-6 pt-1">
          {/* 2. Usage Section */}
          <section className="flex flex-col gap-2.5">
            <div className="flex items-center justify-between text-caption">
              <span className="text-neutral-500 dark:text-neutral-400 text-chip">
                Usage
              </span>
              <span className="text-neutral-600 dark:text-neutral-300 font-medium">
                {usedDisplay} out of {totalDisplay} used
              </span>
            </div>

            {/* Labeled Progress Bar */}
            <div className="h-2 w-full bg-muted rounded-full overflow-hidden">
              <div
                className="h-full bg-foreground rounded-full transition-all duration-300"
                style={{ width: `${Math.max(percentage, percentage > 0 ? 1.5 : 0)}%` }}
              />
            </div>

            {/* Legend Row */}
            <div className="flex items-center gap-4 text-caption text-neutral-600 dark:text-neutral-400 mt-0.5">
              <div className="flex items-center gap-1.5">
                <span className="size-2 rounded-full bg-foreground inline-block" />
                <span>Used</span>
              </div>
              <div className="flex items-center gap-1.5">
                <span className="size-2 rounded-full bg-tray inline-block" />
                <span>Remaining</span>
              </div>
            </div>
          </section>

          {/* 3. Add file Section */}
          <section className="flex flex-col gap-2.5">
            <span className="text-neutral-500 dark:text-neutral-400 text-chip">
              Add file
            </span>

            {/* Dropzone Area */}
            <input
              aria-label={`Upload files to ${drive.name}`}
              className="sr-only"
              disabled={busy || !canEdit}
              multiple
              onChange={(event) => {
                uploadFiles([...(event.target.files ?? [])]);
                event.target.value = "";
              }}
              ref={fileInputRef}
              type="file"
            />

            <div
              className={`rounded-xl border-2 border-dashed p-8 flex flex-col items-center justify-center text-center gap-3 transition-colors ${
                canEdit
                  ? isDragging
                    ? "border-neutral-900 dark:border-neutral-100 bg-background cursor-pointer"
                    : "border-neutral-200 dark:border-neutral-800 hover:border-neutral-300 dark:hover:border-neutral-700 bg-background cursor-pointer"
                  : "border-neutral-200 dark:border-neutral-800 bg-background cursor-default opacity-60"
              }`}
              onClick={() => {
                if (canEdit && !busy) {
                  fileInputRef.current?.click();
                }
              }}
              onDragLeave={handleDragLeave}
              onDragOver={handleDragOver}
              onDrop={handleDrop}
              role="button"
              tabIndex={canEdit ? 0 : -1}
            >
              <div className="flex size-10 items-center justify-center rounded-full bg-muted text-neutral-600 dark:text-neutral-300">
                <UploadIcon className="size-5" />
              </div>
              <div className="flex flex-col gap-1">
                <p className="text-item-title text-neutral-800 dark:text-neutral-200">
                  Upload file
                </p>
                <p className="text-caption text-neutral-500 dark:text-neutral-400">
                  {canEdit
                    ? "Drag and drop files here, or click to browse"
                    : "You have view-only access to this drive"}
                </p>
              </div>
            </div>

            {/* In-flight upload status */}
            {uploading !== null && (
              <div className="flex items-center gap-2.5 text-caption text-neutral-600 dark:text-neutral-300 bg-background border border-neutral-200 dark:border-neutral-800 rounded-lg p-2.5 mt-1">
                <LoaderIcon className="size-4 animate-spin text-neutral-500 dark:text-neutral-400 shrink-0" />
                <span>
                  Uploading {uploading.name} ({Math.round(uploading.fraction * 100)}%)...
                </span>
              </div>
            )}
          </section>

          {/* 4. Files List */}
          <section className="flex flex-col gap-2.5">
            <div className="flex items-center justify-between text-caption">
              <span className="text-neutral-500 dark:text-neutral-400 text-chip">
                Files ({files.length})
              </span>
            </div>

            {files.length === 0 ? (
              <div className="rounded-lg border border-dashed border-neutral-200 dark:border-neutral-800/90 py-6 px-4 flex flex-col items-center justify-center text-center gap-1">
                <FolderIcon className="size-6 text-neutral-400 dark:text-neutral-600" />
                <p className="text-chip text-neutral-700 dark:text-neutral-300">
                  No files in this drive yet
                </p>
              </div>
            ) : (
              <div className="rounded-lg border border-neutral-200 dark:border-neutral-800/80 divide-y divide-neutral-200 dark:divide-neutral-800/80 overflow-hidden bg-background max-h-56 overflow-y-auto">
                {files.map((file) => (
                  <div
                    className="flex items-center justify-between gap-3 px-3.5 py-2.5 hover:bg-muted/50 transition-colors"
                    key={file.name}
                  >
                    {/* Left: file icon + name + size */}
                    <div className="flex items-center gap-3 min-w-0">
                      {getFileIcon(file.contentType, file.name)}
                      <div className="flex flex-col min-w-0">
                        <Hint label="Click to download">
                          <button
                            className="text-left text-action text-neutral-900 dark:text-neutral-100 hover:underline truncate max-w-[200px] sm:max-w-xs md:max-w-sm cursor-pointer"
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
                            className="p-1.5 rounded-md text-neutral-400 hover:text-red-500 hover:bg-muted transition-colors"
                            disabled={busy}
                            onClick={() =>
                              void run(async () => {
                                await deleteDriveFile(drive.id, file.name);
                                await Promise.all([onRefreshDrive(), onRefreshDrives()]);
                              })
                            }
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

          {/* 5. Shared with Section (if not organization drive) */}
          {drive.kind !== "organization" && (
            <section
              className="flex flex-col gap-2.5 pt-2 border-t border-neutral-200 dark:border-neutral-800/80"
              ref={membersSectionRef}
            >
              <span className="text-neutral-500 dark:text-neutral-400 text-chip">
                Shared with
              </span>

              {grants.length === 0 ? (
                <p className="text-caption text-neutral-500 dark:text-neutral-400">Nobody else yet.</p>
              ) : (
                <div className="rounded-lg border border-neutral-200 dark:border-neutral-800/80 divide-y divide-neutral-200 dark:divide-neutral-800/80 overflow-hidden bg-background">
                  {grants.map((grant) => (
                    <div className="flex items-center justify-between px-3.5 py-2 text-caption" key={grant.memberId}>
                      <span className="font-medium text-neutral-800 dark:text-neutral-200">
                        {memberName(people, grant.memberId)}
                      </span>
                      <div className="flex items-center gap-2">
                        <span className="text-caption text-neutral-500 dark:text-neutral-400 capitalize">
                          {grant.role}
                        </span>
                        {isOwner && (
                          <Hint label="Remove access">
                            <button
                              aria-label={`Remove ${memberName(people, grant.memberId)}`}
                              className="p-1 rounded text-neutral-400 hover:text-red-500 hover:bg-muted transition-colors"
                              disabled={busy}
                              onClick={() =>
                                void run(async () => {
                                  await unshareDrive(drive.id, grant.memberId);
                                  await onRefreshDrive();
                                })
                              }
                              type="button"
                            >
                              <XIcon className="size-3.5" />
                            </button>
                          </Hint>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {isOwner && (
                <form
                  className="flex items-center gap-2 mt-1"
                  onSubmit={(event) => {
                    event.preventDefault();
                    if (shareWith.length === 0 || busy) return;
                    void run(async () => {
                      await shareDrive(drive.id, shareWith, shareRole);
                      setShareWith("");
                      await onRefreshDrive();
                    });
                  }}
                >
                  <select
                    aria-label="Member to share with"
                    className="field-input text-caption py-1.5 h-8 flex-1"
                    disabled={busy}
                    onChange={(event) => setShareWith(event.target.value)}
                    value={shareWith}
                  >
                    <option value="">Share with a teammate</option>
                    {people
                      .filter((member) => !member.you && !grants.some((grant) => grant.memberId === member.userId))
                      .map((member) => (
                        <option key={member.userId} value={member.userId}>
                          {member.name}
                        </option>
                      ))}
                  </select>
                  <select
                    aria-label="Their access"
                    className="field-input text-caption py-1.5 h-8 w-28 shrink-0"
                    disabled={busy}
                    onChange={(event) => setShareRole(event.target.value === "viewer" ? "viewer" : "editor")}
                    value={shareRole}
                  >
                    <option value="editor">can edit</option>
                    <option value="viewer">can read</option>
                  </select>
                  <button
                    className="button small primary text-caption py-1.5 px-3 h-8 shrink-0"
                    disabled={busy || shareWith.length === 0}
                    type="submit"
                  >
                    Share
                  </button>
                </form>
              )}
            </section>
          )}
        </div>
      </div>
    </div>
  );
}
