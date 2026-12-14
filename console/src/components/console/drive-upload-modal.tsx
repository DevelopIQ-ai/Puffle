"use client";

import { useRef, useState, type DragEvent } from "react";
import { LoaderIcon, UploadIcon } from "@/components/ui/icons";
import { Modal } from "@/components/ui/modal";
import { uploadDriveFile, type Drive } from "@/lib/console-api";

interface UploadingState {
  name: string;
  fraction: number;
}

interface DriveUploadModalProps {
  drive: Drive;
  isOpen: boolean;
  onClose: () => void;
  onUploaded: () => Promise<void>;
  onError: (cause: unknown) => void;
}

export function DriveUploadModal({
  drive,
  isOpen,
  onClose,
  onUploaded,
  onError
}: DriveUploadModalProps) {
  const [uploading, setUploading] = useState<UploadingState | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const canEdit = drive.role !== "viewer";

  if (!isOpen) return null;

  const handleUploadFiles = async (files: File[]) => {
    if (files.length === 0 || !canEdit || uploading !== null) return;
    try {
      for (const file of files) {
        setUploading({ name: file.name, fraction: 0 });
        await uploadDriveFile(drive.id, file, {
          onProgress: (fraction) => setUploading({ name: file.name, fraction })
        });
      }
      await onUploaded();
      onClose();
    } catch (err) {
      onError(err);
    } finally {
      setUploading(null);
    }
  };

  const handleDragOver = (e: DragEvent<HTMLDivElement>) => {
    if (!canEdit || uploading !== null) return;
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
    if (!canEdit || uploading !== null) return;
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(false);
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      void handleUploadFiles(Array.from(e.dataTransfer.files));
    }
  };

  return (
    <Modal
      title="Upload files"
      onClose={() => {
        if (uploading === null) {
          onClose();
        }
      }}
      secondaryAction={{
        label: "Cancel",
        onClick: onClose,
        disabled: uploading !== null
      }}
      maxWidth="md"
    >
      <div className="py-2 flex flex-col gap-3">
        <input
          aria-label={`Upload files to ${drive.name}`}
          className="sr-only"
          disabled={uploading !== null || !canEdit}
          multiple
          onChange={(event) => {
            const files = Array.from(event.target.files ?? []);
            event.target.value = "";
            void handleUploadFiles(files);
          }}
          ref={fileInputRef}
          type="file"
        />

        <div
          className={`rounded-xl border-2 border-dashed p-8 flex flex-col items-center justify-center text-center gap-3 transition-colors ${
            canEdit && uploading === null
              ? isDragging
                ? "border-neutral-900 dark:border-neutral-100 bg-muted/70 cursor-pointer"
                : "border-neutral-300 dark:border-neutral-700 hover:border-neutral-400 dark:hover:border-neutral-600 bg-background cursor-pointer"
              : "border-neutral-200 dark:border-neutral-800 bg-background cursor-default opacity-60"
          }`}
          onClick={() => {
            if (canEdit && uploading === null) {
              fileInputRef.current?.click();
            }
          }}
          onDragLeave={handleDragLeave}
          onDragOver={handleDragOver}
          onDrop={handleDrop}
          role="button"
          tabIndex={canEdit && uploading === null ? 0 : -1}
        >
          <div className="flex size-11 items-center justify-center rounded-full bg-muted text-neutral-600 dark:text-neutral-300">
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
          <div className="flex flex-col gap-2 p-3 rounded-lg bg-background border border-neutral-200 dark:border-neutral-800 text-caption">
            <div className="flex items-center justify-between text-neutral-700 dark:text-neutral-300">
              <span className="flex items-center gap-2 truncate font-medium">
                <LoaderIcon className="size-3.5 animate-spin text-neutral-500 dark:text-neutral-400 shrink-0" />
                Uploading {uploading.name}
              </span>
              <span className="shrink-0 font-medium tabular-nums ml-2">
                {Math.round(uploading.fraction * 100)}%
              </span>
            </div>
            <div className="h-1.5 w-full bg-tray rounded-full overflow-hidden">
              <div
                className="h-full bg-foreground rounded-full transition-all duration-150"
                style={{ width: `${Math.max(uploading.fraction * 100, 2)}%` }}
              />
            </div>
          </div>
        )}
      </div>
    </Modal>
  );
}
