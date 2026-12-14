"use client";

import { Hint } from "@/components/ui/hint";
import { isPdf, renderPdfFirstPage } from "@/lib/pdf-preview";
import { FileIcon, FileTextIcon, PlayIcon, XIcon } from "@/components/ui/icons";
import { useEffect, useState, type ReactNode } from "react";

/** The card is size-24, 96 CSS pixels; a PDF's page is drawn at that width. */
const CARD_SIZE = 96;

interface AttachmentCardProps {
  readonly file: { readonly filename?: string; readonly mediaType: string; readonly url: string };
  readonly onRemove: () => void;
  /** Upload progress or a failure, drawn over the card. */
  readonly status?: ReactNode;
}

type AttachmentKind = "image" | "video" | "pdf" | "file";

function attachmentKind(mediaType: string, filename?: string): AttachmentKind {
  if (mediaType.startsWith("image/")) return "image";
  if (mediaType.startsWith("video/")) return "video";
  return isPdf(mediaType, filename) ? "pdf" : "file";
}

/** The short type shown on the card: the file's extension, else its kind. */
function typeBadge(kind: AttachmentKind, filename?: string): string | null {
  if (kind === "pdf") return "PDF";
  if (kind === "video") return "Video";
  if (kind === "image") return null;
  const extension = /\.([a-z0-9]{1,5})$/i.exec(filename ?? "")?.[1];
  return extension === undefined ? "File" : extension.toUpperCase();
}

const NAMES: Record<AttachmentKind, string> = {
  file: "Attached file",
  image: "Attached image",
  pdf: "Attached PDF",
  video: "Attached video"
};

/**
 * One attachment in the composer, all at one size: a preview where there is
 * one (an image, a video's first frame, a PDF's first page), otherwise the
 * file's icon and name. The full name shows on hover.
 */
export function AttachmentCard({ file, onRemove, status }: AttachmentCardProps) {
  const kind = attachmentKind(file.mediaType, file.filename);
  const name = file.filename?.trim() || NAMES[kind];
  const badge = typeBadge(kind, file.filename);

  return (
    <div className="group relative size-24 shrink-0">
      <Hint label={name}>
        <div className="relative size-full overflow-hidden rounded-lg border border-border bg-muted/40">
          <AttachmentPreview kind={kind} name={name} url={file.url} />
          {badge !== null && (
            <span className="absolute bottom-1.5 left-1.5 rounded bg-black/60 px-1.5 py-0.5 text-[10px] leading-none font-medium text-white">
              {badge}
            </span>
          )}
          {status}
        </div>
      </Hint>
      <Hint label="Remove">
        <button
          aria-label={`Remove ${name}`}
          className="absolute -top-1.5 -right-1.5 cursor-pointer rounded-full border border-border bg-background p-0.5 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100 hover:text-foreground focus-visible:opacity-100 [@media(hover:none)]:opacity-100"
          onClick={onRemove}
          type="button"
        >
          <XIcon className="size-3" />
        </button>
      </Hint>
    </div>
  );
}

function AttachmentPreview({ kind, name, url }: { kind: AttachmentKind; name: string; url: string }) {
  if (kind === "image") {
    // Blob and data urls, so next/image would only add a loader in the way.
    // eslint-disable-next-line @next/next/no-img-element
    return <img alt={name} className="size-full object-cover" src={url} />;
  }
  if (kind === "video") {
    return (
      <>
        <video className="size-full object-cover" muted playsInline preload="metadata" src={url} />
        <span aria-hidden className="pointer-events-none absolute inset-0 flex items-center justify-center">
          <span className="flex size-7 items-center justify-center rounded-full bg-black/55 text-white">
            <PlayIcon className="size-3.5 fill-current" />
          </span>
        </span>
      </>
    );
  }
  if (kind === "pdf") return <PdfPreview name={name} url={url} />;
  return <FilePlaceholder name={name} />;
}

/** A PDF's first page, or its icon and name while the page draws or when it cannot be drawn. */
function PdfPreview({ name, url }: { name: string; url: string }) {
  const [page, setPage] = useState<{ url: string; image: string } | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    let drawn: string | null = null;
    renderPdfFirstPage(url, CARD_SIZE, controller.signal).then((image) => {
      if (controller.signal.aborted) {
        URL.revokeObjectURL(image);
        return;
      }
      drawn = image;
      setPage({ image, url });
    }, () => undefined);
    return () => {
      controller.abort();
      if (drawn !== null) URL.revokeObjectURL(drawn);
    };
  }, [url]);

  if (page?.url !== url) return <FilePlaceholder icon="text" name={name} />;
  // eslint-disable-next-line @next/next/no-img-element
  return <img alt={`First page of ${name}`} className="size-full bg-white object-cover object-top" src={page.image} />;
}

function FilePlaceholder({ icon = "file", name }: { icon?: "file" | "text"; name: string }) {
  const Icon = icon === "text" ? FileTextIcon : FileIcon;
  return (
    <div className="flex size-full flex-col items-center justify-center gap-1.5 px-2 pb-5 text-muted-foreground">
      <Icon aria-hidden className="size-6 shrink-0" />
      <span className="w-full truncate text-center text-caption text-foreground">{name}</span>
    </div>
  );
}
