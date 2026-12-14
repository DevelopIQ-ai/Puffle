"use client";

import { useEffect, useState } from "react";
import type { TableOfContents } from "fumadocs-core/toc";
import { useSupportEmail } from "@/lib/use-support-email";

export function ArticleToc({
  items,
  mobile = false,
}: {
  items: TableOfContents;
  mobile?: boolean;
}) {
  const [active, setActive] = useState("");
  const supportEmail = useSupportEmail();
  useEffect(() => {
    const observer = new IntersectionObserver(
      (entries) => {
        const visible = entries
          .filter((entry) => entry.isIntersecting)
          .sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top);
        if (visible[0]) setActive(`#${visible[0].target.id}`);
      },
      { rootMargin: "-90px 0px -65% 0px" },
    );
    items.forEach((item) => {
      const heading = document.getElementById(
        decodeURIComponent(item.url.slice(1)),
      );
      if (heading) observer.observe(heading);
    });
    return () => observer.disconnect();
  }, [items]);
  if (!items.length) return null;
  const links = (
    <nav aria-label={mobile ? "Article sections" : "On this page"}>
      {items.map((item) => (
        <a
          key={item.url}
          href={item.url}
          aria-current={active === item.url ? "location" : undefined}
          className={item.depth > 2 ? "docs-toc-nested" : undefined}
        >
          {item.title}
        </a>
      ))}
    </nav>
  );
  return mobile ? (
    <details className="docs-mobile-toc">
      <summary>On this page</summary>
      {links}
    </details>
  ) : (
    <aside className="docs-toc">
      <p>On this page</p>
      {links}
      <a className="docs-toc-support" href={`mailto:${supportEmail}`}>
        Something unclear? Let us know ↗
      </a>
    </aside>
  );
}
