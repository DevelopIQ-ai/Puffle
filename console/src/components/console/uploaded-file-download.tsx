"use client";

import { useEffect, useRef, useState, type MouseEvent } from "react";
import { PauseIcon, PlayIcon } from "@/components/ui/icons";
import { Hint } from "@/components/ui/hint";
import { resolveSessionToken, type SessionToken } from "@/lib/session-auth";
import { driveFileLink } from "@/lib/console-api";
import { selfhostIdentity } from "@/lib/identity-flag";
import type { DriveFileAttachmentReference } from "../../../../agent/lib/file-upload-contract";

const PLAYABLE_VIDEO = new Set(["video/mp4", "video/webm"]);

/** Downloads use the selected workspace's bearer, including cookie-isolated Previews. */
export function DriveFileDownload({ file }: { readonly file: DriveFileAttachmentReference }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function download(event: MouseEvent<HTMLAnchorElement>): Promise<void> {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const frame = document.createElement("iframe");
      frame.hidden = true;
      frame.title = "File download";
      document.body.appendChild(frame);
      try {
        const link = document.createElement("a");
        link.href = await driveFileLink(file.driveId, file.name);
        link.target = frame.name = `file-download-${crypto.randomUUID()}`;
        document.body.appendChild(link);
        try { link.click(); } finally { link.remove(); }
      } finally {
        setTimeout(() => frame.remove(), 60_000);
      }
    } catch { setError("This file could not be downloaded. Try again or refresh your sign-in."); }
    finally { setBusy(false); }
  }
  return <span>
    <Hint label={file.filename}>
      <a className="inline-block max-w-xs truncate align-bottom text-muted-foreground text-page-subtitle underline" href="#"
        aria-disabled={busy} onClick={(event) => { void download(event); }}>{file.filename}</a>
    </Hint>
    {error !== null && <span role="alert" className="ml-2 text-page-subtitle text-destructive">{error}</span>}
  </span>;
}

export function UploadedFileDownload({ id, sessionId, filename: initialFilename, mediaType: initialMediaType, getToken }: {
  readonly id: string;
  readonly sessionId?: string;
  readonly filename?: string;
  readonly mediaType?: string;
  readonly getToken?: SessionToken;
}) {
  const query = sessionId === undefined ? "" : `?sessionId=${encodeURIComponent(sessionId)}`;
  const path = `/api/chats/files/${encodeURIComponent(id)}`;
  const [filename, setFilename] = useState(initialFilename ?? "Attached file");
  const [mediaType, setMediaType] = useState<string | null>(initialMediaType ?? null);
  const [busy, setBusy] = useState(false);
  const [previewReady, setPreviewReady] = useState(false);
  // A chip with no caller-supplied filename renders nothing until the metadata
  // GET settles, so a reload never flashes "Attached file" or an empty box.
  const [metaReady, setMetaReady] = useState(initialFilename !== undefined);
  const [frameReady, setFrameReady] = useState(false);
  const [flash, setFlash] = useState<"play" | "pause" | null>(null);
  const flashTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const downloading = useRef(false);
  const downloadFrame = useRef<HTMLIFrameElement | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [previewFailed, setPreviewFailed] = useState(false);
  const downloadError = "This file could not be downloaded. Try again or refresh your sign-in.";
  const previewError = "This video could not be played. Try again or refresh your sign-in.";
  const playable = mediaType !== null && PLAYABLE_VIDEO.has(mediaType);
  const visibleError = error ?? (playable && previewFailed ? previewError : null);

  useEffect(() => () => { downloadFrame.current?.remove(); }, []);

  useEffect(() => {
    setFilename(initialFilename ?? "Attached file");
    setMediaType(initialMediaType ?? null);
    if (initialFilename !== undefined) setMetaReady(true);
    if (initialFilename !== undefined && initialMediaType !== undefined) return;
    const controller = new AbortController();
    void (async () => {
      const bearer = selfhostIdentity || getToken === undefined ? null : await resolveSessionToken(getToken);
      const response = await fetch(`${path}${query}`, {
        cache: "no-store", credentials: "include", signal: controller.signal,
        headers: bearer === null ? {} : { authorization: `Bearer ${bearer}` }
      });
      const value = response.ok ? await response.json() as { filename?: unknown; mediaType?: unknown } : null;
      if (controller.signal.aborted) return;
      if (typeof value?.filename === "string") setFilename(value.filename);
      if (typeof value?.mediaType === "string") setMediaType(value.mediaType);
      setMetaReady(true);
    })().catch(() => {
      if (!controller.signal.aborted) setMetaReady(true);
    });
    return () => controller.abort();
  }, [path, query, initialFilename, initialMediaType, getToken]);

  async function download(event: MouseEvent<HTMLAnchorElement>): Promise<void> {
    event.preventDefault();
    if (downloading.current) return;
    downloading.current = true;
    setBusy(true);
    setError(null);
    try {
      if (!selfhostIdentity) {
        const bearer = getToken === undefined ? null : await resolveSessionToken(getToken);
        const response = await fetch(`${path}/download${query}`, {
          method: "POST", cache: "no-store", credentials: "include",
          headers: bearer === null ? {} : { authorization: `Bearer ${bearer}` }
        });
        if (!response.ok) throw new Error("download refused");
      }
      if (downloadFrame.current === null) {
        const frame = document.createElement("iframe");
        frame.name = `file-download-${crypto.randomUUID()}`;
        frame.hidden = true;
        frame.title = "File download";
        // A refused GET renders JSON here instead of navigating away from chat
        // or saving an error as a file. Successful attachment responses are
        // handled directly by the browser's download manager.
        frame.addEventListener("load", () => {
          try {
            if (frame.contentWindow?.location.href !== "about:blank") setError(downloadError);
          } catch { setError(downloadError); }
        });
        document.body.appendChild(frame);
        downloadFrame.current = frame;
      }
      const link = document.createElement("a");
      link.href = `${path}/download${query}`;
      link.target = downloadFrame.current.name;
      document.body.appendChild(link);
      try { link.click(); } finally { link.remove(); }
    } catch {
      setError(downloadError);
    } finally {
      downloading.current = false;
      setBusy(false);
    }
  }

  /**
   * The media cookie is minted before playback so cookie-isolated Previews
   * serve the repeated Range requests a `<video>` element makes. It is minted
   * on mount rather than once the media type resolves, so a playable file's
   * player does not serialize a second round trip behind the metadata GET;
   * an unresolved type counts as possibly playable, a known non-video is
   * never minted. Callers whose normal session already reaches the route
   * lose nothing by minting it too.
   */
  useEffect(() => {
    if (previewReady || (mediaType !== null && !playable)) return;
    if (selfhostIdentity) {
      setPreviewReady(true);
      return;
    }
    const controller = new AbortController();
    void (async () => {
      const bearer = getToken === undefined ? null : await resolveSessionToken(getToken);
      const response = await fetch(`${path}/preview${query}`, {
        method: "POST", cache: "no-store", credentials: "include", signal: controller.signal,
        headers: bearer === null ? {} : { authorization: `Bearer ${bearer}` }
      });
      if (!response.ok) throw new Error("preview refused");
      if (!controller.signal.aborted) setPreviewReady(true);
    })().catch(() => {
      if (!controller.signal.aborted) setPreviewFailed(true);
    });
    return () => controller.abort();
  }, [mediaType, playable, previewReady, path, query, getToken]);

  useEffect(() => () => { if (flashTimer.current !== null) clearTimeout(flashTimer.current); }, []);

  /** Briefly stamps which action a click just took, since there are no controls. */
  function togglePlayer(event: MouseEvent<HTMLVideoElement>): void {
    const player = event.currentTarget;
    const action = player.paused ? "play" : "pause";
    if (action === "play") void player.play(); else player.pause();
    setFlash(action);
    if (flashTimer.current !== null) clearTimeout(flashTimer.current);
    flashTimer.current = setTimeout(() => { flashTimer.current = null; setFlash(null); }, 700);
  }

  if (!metaReady) return null;

  return <span>
    <Hint label={filename}>
      <a className="inline-block max-w-xs truncate align-bottom text-muted-foreground text-page-subtitle underline" download href={`${path}/download${query}`}
        aria-disabled={busy} onClick={(event) => { void download(event); }}>{filename}</a>
    </Hint>
    {playable && previewReady &&
      // The player stays unmounted visually until its first frame is decoded:
      // rendered earlier it would flash a metadata-less box at the wrong size.
      <span className="relative mt-2 w-fit max-w-sm" style={frameReady ? { display: "block" } : { display: "none" }}>
        <video className="block max-h-64 max-w-sm cursor-pointer rounded-md" preload="metadata"
          title="Click to play or pause"
          src={`${path}/preview${query}`}
          onLoadedData={() => setFrameReady(true)}
          onError={() => setPreviewFailed(true)}
          onClick={togglePlayer} />
        {flash !== null &&
          <span className="pointer-events-none absolute inset-0 flex items-center justify-center">
            <span className="flex size-12 items-center justify-center rounded-full bg-black/60 text-white">
              {flash === "play" ? <PlayIcon className="size-6" /> : <PauseIcon className="size-6" />}
            </span>
          </span>}
      </span>}
    {visibleError !== null && <span role="alert" className="ml-2 text-page-subtitle text-destructive">{visibleError}</span>}
  </span>;
}
