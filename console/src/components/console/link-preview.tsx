"use client";

import { LinkIcon } from "@/components/ui/icons";
import {
  bareHttpAnchorUrl,
  cleanHttpUrlCandidate,
  httpUrlMatches,
  imageHttpUrl,
  linkAddress,
  linkPillLabel
} from "@/lib/link-preview";
import { cn } from "@/lib/utils";
import { ImageViewer } from "@/components/console/image-viewer";
import { integrationLogoKey, knownIntegrationLogo, loadIntegrationLogo, subscribeIntegrationLogo } from "@/lib/integration-logo-loader";
import { useCallback, useEffect, useState, type ComponentProps, type ReactNode } from "react";
import { Hint } from "@/components/ui/hint";

/**
 * The site's own logo, found once per site the way a plugin's is: its icon
 * files first, then the icon its homepage declares. So a page behind a sign-in,
 * such as a GitHub pull request list, still shows GitHub's mark.
 */
export function useSiteLogo(url: string): { src: string | null | undefined; failed: (src: string) => void } {
  const key = integrationLogoKey(url);
  const [found, setFound] = useState<{ key: string | null; src: string | null | undefined }>(() => ({ key, src: undefined }));
  useEffect(() => {
    let live = true;
    const unsubscribe = subscribeIntegrationLogo(key, () => {
      if (live) setFound({ key, src: knownIntegrationLogo(key) });
    });
    void loadIntegrationLogo(key).then((src) => { if (live) setFound({ key, src }); });
    return () => {
      live = false;
      unsubscribe();
    };
  }, [key]);
  const failed = useCallback((src: string) => {
    void loadIntegrationLogo(key, { failedSrc: src }).then((next) => setFound({ key, src: next }));
  }, [key]);
  return { src: found.key === key ? found.src : key === null ? null : undefined, failed };
}

/** The site's logo, or a plain link glyph until it loads or when it has none. */
function LinkLogo({ url }: { url: string }) {
  const { src, failed } = useSiteLogo(url);
  if (src === null || src === undefined) return <LinkIcon aria-hidden className="link-pill-logo opacity-60" />;
  return (
    // A plain img, as the plugin logos are: the icon is the site's own file or one Puffle proxies.
    // eslint-disable-next-line @next/next/no-img-element
    <img alt="" aria-hidden="true" className="link-pill-logo object-cover" onError={() => failed(src)} referrerPolicy="no-referrer" src={src} />
  );
}

/**
 * What a link pill shows, in a message or in the composer: the site's logo and
 * a short name for the link. The short name is drawn, not written, so the text
 * underneath stays the link as it was typed: that is what selecting and
 * copying the message takes, what finding the message by its words matches,
 * and what a screen reader reads.
 */
export function LinkPillFace({ label, text, url }: { label?: string; text?: string; url: string }) {
  return (
    <span className="link-pill-face">
      <LinkLogo url={url} />
      <span className="link-pill-label" data-label={label ?? linkPillLabel(url)}>
        <span className="link-pill-text">{text ?? url}</span>
      </span>
    </span>
  );
}

/** A link in a message, as a pill that opens it in a new tab and names the whole address on hover. */
export function LinkChip({ label, text, url }: { label?: string; text?: string; url: string }) {
  return (
    <Hint href={url} label={linkAddress(url)} variant="link">
      <a className="link-pill" href={url} rel="noopener noreferrer" target="_blank">
        <LinkPillFace label={label} text={text} url={url} />
      </a>
    </Hint>
  );
}

/** A picture the model linked to, shown inline and opened in a dialog. */
export function InlineImage({ alt, url }: { alt: string; url: string }) {
  const [failed, setFailed] = useState(false);
  if (failed) return <LinkChip label={alt} text={alt} url={url} />;
  return (
    <ImageViewer
      alt={alt}
      caption={alt === url ? undefined : alt}
      onThumbnailError={() => setFailed(true)}
      referrerPolicy="no-referrer"
      sourceUrl={url}
      src={url}
      thumbnailClassName="max-h-80 max-w-full rounded-lg border border-border/70 object-contain"
      thumbnailLoading="lazy"
    />
  );
}

export function AssistantImage({ alt, src }: ComponentProps<"img">) {
  const url = typeof src === "string" ? cleanHttpUrlCandidate(src) : null;
  if (url === null) return null;
  return <InlineImage alt={alt ?? ""} url={url} />;
}

export function AssistantLink({ children, className, href, ...props }: ComponentProps<"a">) {
  const display = typeof children === "string" ? children : undefined;
  const url = bareHttpAnchorUrl(href, display);
  if (url !== null && imageHttpUrl(url) !== null) {
    return <InlineImage alt={url} url={url} />;
  }
  if (url === null) {
    const isTargetBlank = href?.startsWith("/") || href?.startsWith("http");
    return (
      <a
        target={isTargetBlank ? "_blank" : undefined}
        rel={isTargetBlank ? "noopener noreferrer" : undefined}
        {...props}
        className={cn(
          "text-foreground font-medium underline decoration-foreground/35 hover:decoration-foreground underline-offset-4 transition-colors",
          className
        )}
        href={href}
      >
        {children}
      </a>
    );
  }
  return <LinkChip text={display} url={url} />;
}

export const assistantMarkdownComponents = { a: AssistantLink, img: AssistantImage };

export function UserText({ text }: { text: string }) {
  const matches = httpUrlMatches(text);
  if (matches.length === 0) return <span className="whitespace-pre-wrap">{text}</span>;
  const pieces: ReactNode[] = [];
  let cursor = 0;
  for (const [index, match] of matches.entries()) {
    if (match.start > cursor) {
      pieces.push(
        <span className="whitespace-pre-wrap" key={`text-${index}`}>
          {text.slice(cursor, match.start)}
        </span>
      );
    }
    pieces.push(
      <LinkChip key={`link-${index}`} text={match.display} url={match.url} />
    );
    cursor = match.end;
  }
  if (cursor < text.length) {
    pieces.push(
      <span className="whitespace-pre-wrap" key="text-end">
        {text.slice(cursor)}
      </span>
    );
  }
  return <span>{pieces}</span>;
}
