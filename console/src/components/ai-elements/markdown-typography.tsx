"use client";

import { cn } from "@/lib/utils";
import type { ComponentProps, HTMLAttributes } from "react";
import type { Streamdown } from "streamdown";

type StreamdownComponents = NonNullable<ComponentProps<typeof Streamdown>["components"]>;
type ExtraProps = { node?: unknown };

export type HeadingProps = HTMLAttributes<HTMLHeadingElement> & ExtraProps;
export type ParagraphProps = HTMLAttributes<HTMLParagraphElement> & ExtraProps;
export type BlockquoteProps = HTMLAttributes<HTMLQuoteElement> & ExtraProps;
export type ListProps = HTMLAttributes<HTMLUListElement> & ExtraProps;
export type OrderedListProps = HTMLAttributes<HTMLOListElement> & ExtraProps;
export type ListItemProps = HTMLAttributes<HTMLLIElement> & ExtraProps;
export type AnchorProps = ComponentProps<"a"> & ExtraProps;
export type HrProps = HTMLAttributes<HTMLHRElement> & ExtraProps;
export type TextProps = HTMLAttributes<HTMLElement> & ExtraProps;
export type ImageProps = ComponentProps<"img"> & ExtraProps;

export const MarkdownH1 = ({
  className,
  node: _node,
  ...props
}: HeadingProps) => (
  <h1
    className={cn(
      "mt-6 mb-2 text-chat-heading text-foreground first:mt-0",
      className
    )}
    {...props}
  />
);

export const MarkdownH2 = ({
  className,
  node: _node,
  ...props
}: HeadingProps) => (
  <h2
    className={cn(
      "mt-6 mb-2 text-chat-heading text-foreground first:mt-0",
      className
    )}
    {...props}
  />
);

export const MarkdownH3 = ({
  className,
  node: _node,
  ...props
}: HeadingProps) => (
  <h3
    className={cn(
      "mt-5 mb-1.5 text-chat-heading text-foreground first:mt-0",
      className
    )}
    {...props}
  />
);

export const MarkdownH4 = ({
  className,
  node: _node,
  ...props
}: HeadingProps) => (
  <h4
    className={cn(
      "mt-4 mb-1 text-chat font-medium text-foreground first:mt-0",
      className
    )}
    {...props}
  />
);

export const MarkdownH5 = ({
  className,
  node: _node,
  ...props
}: HeadingProps) => (
  <h5
    className={cn(
      "mt-4 mb-1 text-chat font-medium text-foreground first:mt-0",
      className
    )}
    {...props}
  />
);

export const MarkdownH6 = ({
  className,
  node: _node,
  ...props
}: HeadingProps) => (
  <h6
    className={cn(
      "mt-4 mb-1 text-chat font-medium text-foreground first:mt-0",
      className
    )}
    {...props}
  />
);

export const MarkdownP = ({
  className,
  node: _node,
  ...props
}: ParagraphProps) => (
  <p
    className={cn(
      "mb-4 text-chat text-foreground last:mb-0 [&:has(+ul)]:mb-2 [&:has(+ol)]:mb-2",
      className
    )}
    {...props}
  />
);

export const MarkdownBlockquote = ({
  className,
  node: _node,
  ...props
}: BlockquoteProps) => (
  <blockquote
    className={cn(
      "my-3 rounded-r-lg border-l-2 border-primary/70 bg-muted/25 px-4 py-2 text-chat text-muted-foreground",
      className
    )}
    {...props}
  />
);

export const MarkdownUl = ({
  className,
  node: _node,
  ...props
}: ListProps) => (
  <ul
    className={cn(
      "my-2 ml-5 list-outside list-disc space-y-0.5 text-chat text-foreground marker:text-muted-foreground [&_ul]:mt-1.5 [&_ul]:mb-1 [&_ul]:ml-6 [&_ol]:mt-1.5 [&_ol]:mb-1 [&_ol]:ml-10",
      className
    )}
    {...props}
  />
);

export const MarkdownOl = ({
  className,
  node: _node,
  ...props
}: OrderedListProps) => (
  <ol
    className={cn(
      "my-2 ml-10 list-outside list-decimal space-y-0.5 text-chat text-foreground marker:text-muted-foreground [&_ol]:mt-1.5 [&_ol]:mb-1 [&_ol]:ml-10 [&_ul]:mt-1.5 [&_ul]:mb-1 [&_ul]:ml-6",
      className
    )}
    {...props}
  />
);

export const MarkdownLi = ({
  className,
  node: _node,
  ...props
}: ListItemProps) => (
  <li
    className={cn(
      "py-0.5 pl-2 text-chat text-foreground [&>p:first-child]:mt-0 [&>p:last-child]:mb-0",
      className
    )}
    {...props}
  />
);

export const MarkdownHr = ({
  className,
  node: _node,
  ...props
}: HrProps) => (
  <hr
    className={cn("my-4 border-t border-border", className)}
    {...props}
  />
);

export const MarkdownA = ({
  className,
  node: _node,
  ...props
}: AnchorProps) => (
  <a
    className={cn(
      "font-medium text-primary underline decoration-primary/40 underline-offset-4 transition-colors hover:decoration-primary",
      className
    )}
    rel="noopener noreferrer"
    target="_blank"
    {...props}
  />
);

export const MarkdownStrong = ({
  className,
  node: _node,
  ...props
}: TextProps) => (
  <strong
    className={cn("font-semibold text-foreground", className)}
    {...props}
  />
);

export const MarkdownEm = ({
  className,
  node: _node,
  ...props
}: TextProps) => (
  <em
    className={cn("italic text-foreground/90", className)}
    {...props}
  />
);

export const MarkdownInlineCode = ({
  className,
  node: _node,
  ...props
}: TextProps) => (
  <code
    className={cn(
      "rounded-[4px] bg-black/[0.06] px-[3px] [font-family:'SF_Mono','Roboto_Mono',ui-monospace,SFMono-Regular,Menlo,Consolas,monospace] text-[calc(1em-1px)] font-normal text-inherit dark:bg-white/[0.05]",
      className
    )}
    {...props}
  />
);

export const MarkdownImg = ({
  className,
  node: _node,
  alt,
  ...props
}: ImageProps) => (
  // eslint-disable-next-line @next/next/no-img-element
  <img
    alt={alt ?? ""}
    className={cn("my-2.5 max-w-full rounded-lg object-contain", className)}
    {...props}
  />
);

/**
 * An image as a link to it instead of the picture, for Markdown nobody here
 * wrote: rendering it would make the viewer's browser contact the image's
 * host without a click.
 */
export const MarkdownImageLink = ({ src, alt }: ImageProps) =>
  typeof src === "string" && src !== ""
    ? <MarkdownA href={src}>{alt || "Image"}</MarkdownA>
    : <span>{alt}</span>;

export const markdownTypographyComponents: StreamdownComponents = {
  h1: MarkdownH1,
  h2: MarkdownH2,
  h3: MarkdownH3,
  h4: MarkdownH4,
  h5: MarkdownH5,
  h6: MarkdownH6,
  p: MarkdownP,
  blockquote: MarkdownBlockquote,
  ul: MarkdownUl,
  ol: MarkdownOl,
  li: MarkdownLi,
  hr: MarkdownHr,
  a: MarkdownA,
  strong: MarkdownStrong,
  em: MarkdownEm,
  inlineCode: MarkdownInlineCode,
  img: MarkdownImg,
};
