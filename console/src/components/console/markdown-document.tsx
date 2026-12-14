"use client";

import type { ReactNode } from "react";
import { Streamdown, type Components, type ControlsConfig } from "streamdown";
import { cn } from "@/lib/utils";

/** A link in a document opens beside the console rather than replacing it. */
const DocumentLink: NonNullable<Components["a"]> = ({ href, children }) => (
  <a href={href} rel="noopener noreferrer" target="_blank">{children}</a>
);

/** A document is read, not exported piece by piece: copy stays, downloads go. */
const DOCUMENT_CONTROLS: ControlsConfig = {
  code: { copy: true, download: false },
  table: { copy: true, download: false, fullscreen: false },
  mermaid: { copy: true, download: false, fullscreen: false, panZoom: false },
  image: false
};

/**
 * Markdown read as a page rather than a chat message: a Memory note or a
 * skill's SKILL.md. The look lives in `.markdown-doc` in console.css, so
 * every document reads the same. `components` replaces how single elements
 * render, such as note links that open another note.
 */
export function MarkdownDocument({ children, components, className }: {
  children: string;
  components?: Components;
  className?: string;
}): ReactNode {
  return (
    <div className={cn("markdown-doc", className)}>
      <Streamdown components={{ a: DocumentLink, ...components }} controls={DOCUMENT_CONTROLS} linkSafety={{ enabled: false }}>
        {children}
      </Streamdown>
    </div>
  );
}
