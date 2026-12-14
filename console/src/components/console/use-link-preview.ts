"use client";

import type { LinkPreviewMetadata } from "@/lib/link-preview";
import { useEffect, useState } from "react";

interface RequestEntry {
  controller: AbortController;
  consumers: number;
  settled: boolean;
  promise: Promise<LinkPreviewMetadata | null>;
}

const requests = new Map<string, RequestEntry>();
const resolvedPreviews = new Map<string, LinkPreviewMetadata | null>();
const MAX_RESOLVED_PREVIEWS = 100;

function rememberResolvedPreview(url: string, preview: LinkPreviewMetadata | null): void {
  resolvedPreviews.delete(url);
  resolvedPreviews.set(url, preview);
  while (resolvedPreviews.size > MAX_RESOLVED_PREVIEWS) {
    resolvedPreviews.delete(resolvedPreviews.keys().next().value as string);
  }
}

function previewRequest(url: string): { promise: Promise<LinkPreviewMetadata | null>; release: () => void } {
  if (resolvedPreviews.has(url)) {
    return { promise: Promise.resolve(resolvedPreviews.get(url) ?? null), release: () => {} };
  }
  let entry = requests.get(url);
  if (entry === undefined) {
    const controller = new AbortController();
    entry = {
      controller,
      consumers: 0,
      settled: false,
      promise: fetch(`/api/link-preview?url=${encodeURIComponent(url)}`, {
        signal: controller.signal
      })
        .then(async (response) => {
          if (!response.ok) return null;
          const body = (await response.json()) as { ok: boolean; preview?: LinkPreviewMetadata };
          return body.ok ? body.preview ?? null : null;
        })
        .then((preview) => {
          rememberResolvedPreview(url, preview);
          return preview;
        })
        .catch(() => null)
        .finally(() => {
          entry!.settled = true;
          requests.delete(url);
        })
    };
    requests.set(url, entry);
  }
  entry.consumers += 1;
  let released = false;
  return {
    promise: entry.promise,
    release: () => {
      if (released) return;
      released = true;
      entry!.consumers -= 1;
      if (entry!.consumers === 0 && !entry!.settled) {
        entry!.controller.abort();
        requests.delete(url);
      }
    }
  };
}

/**
 * The page's title and favicon, fetched once per url through Puffle's preview
 * proxy and shared by every consumer that asks for the same url.
 */
export function useLinkPreview(url: string | undefined): LinkPreviewMetadata | null {
  const [preview, setPreview] = useState<LinkPreviewMetadata | null>(() =>
    url === undefined ? null : resolvedPreviews.get(url) ?? null
  );

  useEffect(() => {
    if (url === undefined) {
      setPreview(null);
      return;
    }
    const request = previewRequest(url);
    let active = true;
    void request.promise.then((value) => {
      if (active) setPreview(value);
    });
    return () => {
      active = false;
      request.release();
    };
  }, [url]);

  return preview;
}
