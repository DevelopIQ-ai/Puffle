"use client";

import { SourceIcon } from "@/components/console/source-icon";
import { useLinkPreview } from "@/components/console/use-link-preview";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Hint } from "@/components/ui/hint";
import { downloadImage } from "@/lib/image-download";
import { imageHttpUrl } from "@/lib/link-preview";
import { cn } from "@/lib/utils";
import { ChevronLeftIcon, ChevronRightIcon, DownloadIcon, ExternalLinkIcon, XIcon } from "@/components/ui/icons";
import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  type ComponentProps,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactEventHandler,
  type ReactNode,
  type RefObject
} from "react";
import { webSearchSourceHost } from "../../../../agent/lib/web-search-sources";

interface ImageViewerProps {
  alt: string;
  /** One line about the picture, drawn under it when it is open. */
  caption?: string;
  /** Extra classes for the thumbnail's button. */
  className?: string;
  onThumbnailError?: ReactEventHandler<HTMLImageElement>;
  /** Fires once the thumbnail has loaded and is ready to decode and paint. */
  onThumbnailLoad?: ReactEventHandler<HTMLImageElement>;
  referrerPolicy?: ComponentProps<"img">["referrerPolicy"];
  /** Where the picture came from, linked under it when it is open. */
  sourceUrl?: string;
  src: string;
  thumbnailClassName: string;
  thumbnailLoading?: "eager" | "lazy";
  /** A box held for the thumbnail before it loads. */
  thumbnailStyle?: CSSProperties;
}

/** One picture as the open viewer draws it. */
interface ViewedImage {
  alt: string;
  caption?: string;
  referrerPolicy?: ComponentProps<"img">["referrerPolicy"];
  sourceUrl?: string;
  src: string;
}

interface GalleryEntry {
  image: ViewedImage;
  thumbnail: RefObject<HTMLButtonElement | null>;
}

const GalleryContext = createContext<Set<GalleryEntry> | null>(null);

/**
 * Pictures inside share one viewer: opening any of them pages through all of
 * them, in the order they sit on the page.
 */
export function ImageGallery({ children }: { children: ReactNode }) {
  const [entries] = useState(() => new Set<GalleryEntry>());
  return <GalleryContext.Provider value={entries}>{children}</GalleryContext.Provider>;
}

function inPageOrder(entries: Iterable<GalleryEntry>): GalleryEntry[] {
  return [...entries]
    .filter((entry) => entry.thumbnail.current?.isConnected)
    .sort((a, b) => a.thumbnail.current!.compareDocumentPosition(b.thumbnail.current!) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1);
}

export function ImageViewer({
  alt,
  caption,
  className,
  onThumbnailError,
  onThumbnailLoad,
  referrerPolicy,
  sourceUrl,
  src,
  thumbnailClassName,
  thumbnailLoading,
  thumbnailStyle
}: ImageViewerProps) {
  const gallery = useContext(GalleryContext);
  const thumbnailRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [pages, setPages] = useState<{ images: readonly ViewedImage[]; index: number }>({ images: [], index: 0 });
  const label = alt.trim() || "image";

  useEffect(() => {
    if (gallery === null) return;
    const entry: GalleryEntry = { image: { alt, caption, referrerPolicy, sourceUrl, src }, thumbnail: thumbnailRef };
    gallery.add(entry);
    return () => {
      gallery.delete(entry);
    };
  }, [alt, caption, gallery, referrerPolicy, sourceUrl, src]);

  const show = (next: boolean) => {
    setOpen(next);
    if (!next) return;
    const own: ViewedImage = { alt, caption, referrerPolicy, sourceUrl, src };
    const entries = gallery === null ? [] : inPageOrder(gallery);
    const index = entries.findIndex((entry) => entry.thumbnail === thumbnailRef);
    setPages(index === -1 ? { images: [own], index: 0 } : { images: entries.map((entry) => entry.image), index });
  };

  const step = (by: number) => setPages((current) => ({
    ...current,
    index: Math.min(Math.max(current.index + by, 0), current.images.length - 1)
  }));

  const closeOnBackdrop = (event: ReactMouseEvent<HTMLElement>) => {
    if (event.target === event.currentTarget) setOpen(false);
  };

  const shown = pages.images[pages.index] ?? { alt, caption, referrerPolicy, sourceUrl, src };
  const shownLabel = shown.alt.trim() || "image";
  const paged = pages.images.length > 1;

  return (
    <Dialog onOpenChange={show} open={open}>
      <DialogTrigger asChild>
        <Hint label="View full size">
          <button
            aria-label={`View ${label} at full size`}
            className={cn("my-1 block w-fit max-w-full cursor-zoom-in rounded-lg outline-none", className)}
            ref={thumbnailRef}
            type="button"
          >
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              alt={alt}
              className={thumbnailClassName}
              loading={thumbnailLoading}
              onError={onThumbnailError}
              onLoad={onThumbnailLoad}
              referrerPolicy={referrerPolicy}
              src={src}
              style={thumbnailStyle}
            />
          </button>
        </Hint>
      </DialogTrigger>
      <DialogContent
        aria-describedby={undefined}
        className="modal-plain top-0 left-0 flex h-dvh w-screen max-w-none translate-x-0 translate-y-0 flex-col gap-0 overflow-hidden rounded-none border-0 bg-black/80 p-0 shadow-none sm:max-w-none"
        onKeyDown={(event) => {
          if (!paged || (event.key !== "ArrowLeft" && event.key !== "ArrowRight")) return;
          event.preventDefault();
          step(event.key === "ArrowLeft" ? -1 : 1);
        }}
        showCloseButton={false}
      >
        <DialogTitle className="sr-only">{shownLabel}</DialogTitle>
        {/* Close comes first so opening focuses it rather than popping the download tooltip. */}
        <div className="absolute top-4 right-4 z-10 flex flex-row-reverse gap-2">
          <DialogClose asChild>
            <Button aria-label="Close" className={viewerButtonClassName} size="icon-lg" variant="ghost">
              <XIcon />
            </Button>
          </DialogClose>
          <Hint label="Download" side="bottom">
            <Button
              aria-label="Download image"
              className={viewerButtonClassName}
              onClick={() => void downloadImage(shown.src)}
              size="icon-lg"
              variant="ghost"
            >
              <DownloadIcon />
            </Button>
          </Hint>
        </div>
        {/* The dark space around the picture closes it, like the backdrop of any dialog. */}
        <div
          className="flex min-h-0 w-full flex-1 items-center justify-center px-4 pt-16 pb-3 sm:px-16"
          onClick={closeOnBackdrop}
        >
          <ZoomableImage
            alt={shown.alt}
            key={`${pages.index}:${shown.src}`}
            label={shownLabel}
            paged={paged}
            referrerPolicy={shown.referrerPolicy}
            src={shown.src}
          />
        </div>
        <ImageCaption caption={shown.caption} onClick={closeOnBackdrop} sourceUrl={shown.sourceUrl} />
        {paged && (
          <ImagePager count={pages.images.length} index={pages.index} onClick={closeOnBackdrop} onStep={step} />
        )}
      </DialogContent>
    </Dialog>
  );
}

const viewerButtonClassName = "rounded-full bg-white/10 text-white hover:bg-white/20 hover:text-white dark:hover:bg-white/20";
const pagerButtonClassName ="rounded-full text-white hover:bg-white/10 hover:text-white disabled:opacity-40 dark:hover:bg-white/10";

/** Previous and next under the picture, with where it sits in the set. */
function ImagePager({ count, index, onClick, onStep }: {
  count: number;
  index: number;
  onClick: (event: ReactMouseEvent<HTMLElement>) => void;
  onStep: (by: number) => void;
}) {
  return (
    <div className="flex h-12 w-full shrink-0 items-start justify-center gap-3 pb-4" onClick={onClick}>
      <Button aria-label="Previous image" className={pagerButtonClassName} disabled={index === 0} onClick={() => onStep(-1)} size="icon" variant="ghost">
        <ChevronLeftIcon />
      </Button>
      <p aria-live="polite" className="flex h-8 items-center text-body text-white/80 tabular-nums">
        {index + 1} of {count}
      </p>
      <Button aria-label="Next image" className={pagerButtonClassName} disabled={index === count - 1} onClick={() => onStep(1)} size="icon" variant="ghost">
        <ChevronRightIcon />
      </Button>
    </div>
  );
}

const ZOOM_SCALE = 2;
/** How far a press may travel before it is a drag rather than a click. */
const DRAG_THRESHOLD = 4;

interface View {
  scale: number;
  x: number;
  y: number;
}

interface Drag {
  moved: boolean;
  originX: number;
  originY: number;
  pointerId: number;
  startX: number;
  startY: number;
}

const RESTING: View = { scale: 1, x: 0, y: 0 };

/**
 * The offset along one axis that keeps a scaled picture in view: while it is
 * larger than the window its edges never come inside the window, and while it
 * is smaller it never leaves it.
 */
function clampOffset(offset: number, size: number, center: number, viewport: number): number {
  const fromStart = size / 2 - center;
  const fromEnd = viewport - center - size / 2;
  return Math.min(Math.max(offset, Math.min(fromStart, fromEnd)), Math.max(fromStart, fromEnd));
}

function clampView(view: View, box: DOMRect): View {
  const centerX = box.left + box.width / 2;
  const centerY = box.top + box.height / 2;
  return {
    scale: view.scale,
    x: clampOffset(view.x, box.width * view.scale, centerX, window.innerWidth),
    y: clampOffset(view.y, box.height * view.scale, centerY, window.innerHeight)
  };
}

/**
 * The open picture. A click zooms in on the point under the cursor and another
 * click zooms back out; while zoomed, holding the button down drags the
 * picture around.
 */
function ZoomableImage({ alt, label, paged, referrerPolicy, src }: {
  alt: string;
  label: string;
  /** Leaves room for the pager under the picture. */
  paged: boolean;
  referrerPolicy?: ComponentProps<"img">["referrerPolicy"];
  src: string;
}) {
  const imageRef = useRef<HTMLImageElement>(null);
  /** The picture's box at rest, measured when it zooms in. */
  const restingBox = useRef<DOMRect | null>(null);
  const drag = useRef<Drag | null>(null);
  const draggedSincePress = useRef(false);
  const [view, setView] = useState<View>(RESTING);
  const [dragging, setDragging] = useState(false);
  const zoomed = view.scale > 1;

  // The resting box no longer describes the picture once the window changes.
  useEffect(() => {
    if (!zoomed) return;
    const reset = () => setView(RESTING);
    window.addEventListener("resize", reset);
    return () => window.removeEventListener("resize", reset);
  }, [zoomed]);

  const toggleZoom = (event: ReactMouseEvent<HTMLButtonElement>) => {
    // The click that ends a drag leaves the zoom where it is.
    if (draggedSincePress.current && event.detail !== 0) {
      draggedSincePress.current = false;
      return;
    }
    if (zoomed) {
      setView(RESTING);
      return;
    }
    const image = imageRef.current;
    if (image === null) return;
    const box = image.getBoundingClientRect();
    restingBox.current = box;
    const centerX = box.left + box.width / 2;
    const centerY = box.top + box.height / 2;
    // A keyboard press has no pointer position, so it zooms on the middle.
    const pointX = event.detail === 0 ? centerX : event.clientX;
    const pointY = event.detail === 0 ? centerY : event.clientY;
    // Scaling about the centre moves the point under the cursor by
    // (scale - 1) times its distance from the centre; the offset moves it back.
    setView(clampView({
      scale: ZOOM_SCALE,
      x: (centerX - pointX) * (ZOOM_SCALE - 1),
      y: (centerY - pointY) * (ZOOM_SCALE - 1)
    }, box));
  };

  const startDrag = (event: ReactPointerEvent<HTMLButtonElement>) => {
    draggedSincePress.current = false;
    if (!zoomed || event.button !== 0) return;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    drag.current = {
      moved: false,
      originX: view.x,
      originY: view.y,
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY
    };
  };

  const moveDrag = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const current = drag.current;
    const box = restingBox.current;
    if (current === null || box === null || current.pointerId !== event.pointerId) return;
    const deltaX = event.clientX - current.startX;
    const deltaY = event.clientY - current.startY;
    if (!current.moved && Math.hypot(deltaX, deltaY) < DRAG_THRESHOLD) return;
    if (!current.moved) {
      current.moved = true;
      setDragging(true);
    }
    setView(clampView({ scale: ZOOM_SCALE, x: current.originX + deltaX, y: current.originY + deltaY }, box));
  };

  const endDrag = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const current = drag.current;
    if (current === null || current.pointerId !== event.pointerId) return;
    draggedSincePress.current = current.moved;
    drag.current = null;
    setDragging(false);
  };

  return (
    <button
      aria-label={zoomed ? `Zoom out of ${label}` : `Zoom in on ${label}`}
      aria-pressed={zoomed}
      className={cn(
        "block max-w-full rounded-lg outline-none",
        zoomed ? (dragging ? "cursor-grabbing" : "cursor-grab") : "cursor-zoom-in",
        zoomed && "touch-none"
      )}
      onClick={toggleZoom}
      onPointerCancel={endDrag}
      onPointerDown={startDrag}
      onPointerMove={moveDrag}
      onPointerUp={endDrag}
      type="button"
    >
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        alt={alt}
        className={cn(
          paged ? "max-h-[calc(100dvh-11.5rem)]" : "max-h-[calc(100dvh-8.5rem)]",
          "max-w-[calc(100vw-2rem)] rounded-lg object-contain select-none will-change-transform sm:max-w-[calc(100vw-8rem)]",
          !dragging && "transition-transform duration-200 ease-out"
        )}
        // At rest it drags out like any picture, to a folder or another app; zoomed, a drag pans it.
        draggable={!zoomed}
        ref={imageRef}
        referrerPolicy={referrerPolicy}
        src={src}
        style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})` }}
      />
    </button>
  );
}

/**
 * What the picture is and where it came from, under it: the site's icon and
 * domain, then the caption, or the source page's own title when there is no
 * caption. The whole line opens the source.
 */
function ImageCaption({ caption, onClick, sourceUrl }: {
  caption?: string;
  onClick: (event: ReactMouseEvent<HTMLElement>) => void;
  sourceUrl?: string;
}) {
  // An image file has no title of its own to fetch, only its host.
  const page = sourceUrl !== undefined && imageHttpUrl(sourceUrl) === null ? sourceUrl : undefined;
  const preview = useLinkPreview(page);
  const text = caption?.trim() || preview?.title;
  if (sourceUrl === undefined && !text) return <div aria-hidden className="h-10 shrink-0" onClick={onClick} />;

  return (
    <div className="relative z-10 flex h-10 w-full shrink-0 items-start justify-center px-4 pb-4 text-body text-white/80" onClick={onClick}>
      {sourceUrl === undefined ? (
        <p className="truncate">{text}</p>
      ) : (
        <a
          className="inline-flex max-w-full items-center gap-2 rounded-md outline-none transition-colors hover:text-white"
          href={sourceUrl}
          rel="noopener noreferrer"
          target="_blank"
        >
          <SourceIcon className="shrink-0" host={webSearchSourceHost(sourceUrl)} />
          <span className="min-w-0 truncate">
            {webSearchSourceHost(sourceUrl)}
            {text ? ` · ${text}` : ""}
          </span>
          <ExternalLinkIcon aria-hidden className="size-3.5 shrink-0" />
        </a>
      )}
    </div>
  );
}
