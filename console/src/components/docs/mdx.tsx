import { PublicLink as Link } from "@/components/public-link";
import type { MDXComponents } from "mdx/types";
import type { ComponentProps } from "react";
import { InfoIcon } from "@/components/ui/icons";
import { CopyPrompt } from "./copy-prompt";

function Heading({ id, children, ...props }: ComponentProps<"h2">) {
  return (
    <h2 id={id} {...props}>
      {children}
      {id && (
        <a
          className="docs-heading-anchor"
          href={`#${id}`}
          aria-label={`Link to ${typeof children === "string" ? children : "section"}`}
        >
          #
        </a>
      )}
    </h2>
  );
}

export const mdxComponents: MDXComponents = {
  h2: Heading,
  a: ({ href, children, ...props }) =>
    href?.startsWith("/") ? (
      <Link href={href} {...props}>
        {children}
      </Link>
    ) : (
      <a href={href} {...props}>
        {children}
      </a>
    ),
  table: (props) => (
    <div className="docs-table-scroll">
      <table {...props} />
    </div>
  ),
  CopyPrompt,
  Callout: ({
    children,
    title = "Good to know",
  }: {
    children: React.ReactNode;
    title?: string;
  }) => (
    <aside className="docs-callout">
      <InfoIcon size={17} />
      <div>
        <strong>{title}</strong>
        {children}
      </div>
    </aside>
  ),
};
