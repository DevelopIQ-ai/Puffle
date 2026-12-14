"use client";

import { PuffleMark } from "@/components/puffle-mark";
import { PublicLink as Link } from "@/components/public-link";
import { usePathname, useRouter } from "next/navigation";
import { createContext, useContext, useEffect, useState } from "react";
import {
  ArrowUpRightIcon,
  BookIcon,
  ChevronRightIcon,
  HelpIcon,
  MenuIcon,
  MoonIcon,
  SearchIcon,
  SunIcon,
} from "@/components/ui/icons";
import { Command } from "cmdk";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DOCS_GROUPS,
  searchDocs,
  type DocsLink,
  type DocsSearchEntry,
} from "@/lib/docs/navigation";
import { useTheme } from "@/lib/theme";

const SearchContext = createContext<() => void>(() => {});
export function DocsSearchButton({ large = false }: { large?: boolean }) {
  const open = useContext(SearchContext);
  return (
    <button
      className={`docs-search-button${large ? " docs-search-large" : ""}`}
      onClick={open}
    >
      <SearchIcon size={large ? 18 : 15} />
      <span>
        {large
          ? "Search guides, plugins, and more..."
          : "Search documentation..."}
      </span>
      <kbd>⌘ K</kbd>
    </button>
  );
}

function DocsNav({ pages, close }: { pages: DocsLink[]; close?: () => void }) {
  const pathname = usePathname();
  return (
    <nav className="docs-nav" aria-label="Documentation">
      {DOCS_GROUPS.map((group) => (
        <div className="docs-nav-group" key={group}>
          <p>{group}</p>
          {pages
            .filter((page) => page.group === group)
            .map((page) => (
              <Link
                key={page.url}
                href={page.url}
                onClick={close}
                aria-current={pathname === page.url ? "page" : undefined}
                className={
                  page.url.split("/").length > 3 ? "docs-nav-nested" : undefined
                }
              >
                {page.title}
                {pathname === page.url && <ChevronRightIcon size={13} />}
              </Link>
            ))}
        </div>
      ))}
    </nav>
  );
}

export function DocsShell({
  pages,
  children,
  standalone = false,
}: {
  standalone?: boolean;
  pages: DocsLink[];
  children: React.ReactNode;
}) {
  const [searchOpen, setSearchOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [entries, setEntries] = useState<DocsSearchEntry[] | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [retry, setRetry] = useState(0);
  const { theme, toggleTheme } = useTheme();
  const router = useRouter();

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setSearchOpen((open) => !open);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  useEffect(() => {
    if (!searchOpen || entries) return;
    const controller = new AbortController();
    setLoadError(false);
    fetch("/docs/search-index.json", { signal: controller.signal })
      .then((response) => {
        if (!response.ok) throw new Error("Search unavailable");
        return response.json() as Promise<DocsSearchEntry[]>;
      })
      .then(setEntries)
      .catch(() => {
        if (!controller.signal.aborted) setLoadError(true);
      });
    return () => controller.abort();
  }, [searchOpen, entries, retry]);
  const results = entries ? searchDocs(entries, query) : [];
  const go = (url: string) => {
    setSearchOpen(false);
    setQuery("");
    router.push(url);
  };
  return (
    <SearchContext.Provider value={() => setSearchOpen(true)}>
      <div className={`docs-site${standalone ? " docs-standalone" : ""}`}>
        <a className="docs-skip" href="#docs-content">
          Skip to content
        </a>
        <header className="docs-header">
          <div className="docs-brand">
            <Link href="/" aria-label="Puffle home">
              <PuffleMark width={24} height={24} style={{ objectFit: "contain" }} />
              <span>Puffle</span>
            </Link>
            <span className="docs-brand-divider" />
            <Link href="/docs" className="docs-brand-label">
              Docs
            </Link>
          </div>
          <div className="docs-header-search">
            <DocsSearchButton />
          </div>
          <div className="docs-header-actions">
            <button
              className="docs-icon-button docs-mobile-search"
              onClick={() => setSearchOpen(true)}
              aria-label="Search documentation"
            >
              <SearchIcon size={17} />
            </button>
            <Link className="docs-open-app" href="https://app.puffle.ai">
              Open Puffle <ArrowUpRightIcon size={14} />
            </Link>
            <button
              className="docs-icon-button"
              onClick={toggleTheme}
              aria-label={
                theme === "dark"
                  ? "Switch to light mode"
                  : "Switch to dark mode"
              }
            >
              {theme === "dark" ? <SunIcon size={17} /> : <MoonIcon size={17} />}
            </button>
            {!standalone && (
              <button
                className="docs-icon-button docs-menu-button"
                onClick={() => setMenuOpen(true)}
                aria-label="Open documentation navigation"
              >
                <MenuIcon size={19} />
              </button>
            )}
          </div>
        </header>
        <div className="docs-frame">
          {!standalone && (
            <aside className="docs-sidebar">
              <DocsNav pages={pages} />
              <Link className="docs-sidebar-help" href="/docs/support">
                <HelpIcon size={16} /> Need a hand? <ArrowUpRightIcon size={13} />
              </Link>
            </aside>
          )}
          <main className="docs-main">
            {children}
            <footer className="docs-footer">
              <Link href="/">Puffle</Link>
              <span>A little help goes a long way.</span>
              <a href="https://puffle.ai/privacy">Privacy policy</a>
              <a href="https://puffle.ai/terms-of-service">Terms of service</a>
              <Link href="/docs/support">
                Support <ArrowUpRightIcon size={12} />
              </Link>
            </footer>
          </main>
        </div>
        <Dialog open={menuOpen} onOpenChange={setMenuOpen}>
          <DialogContent className="modal-plain docs-mobile-dialog">
            <DialogTitle>Documentation</DialogTitle>
            <DialogDescription className="sr-only">
              Find a guide by topic.
            </DialogDescription>
            <DocsNav pages={pages} close={() => setMenuOpen(false)} />
          </DialogContent>
        </Dialog>
        <Dialog open={searchOpen} onOpenChange={setSearchOpen}>
          <DialogContent className="modal-plain docs-search-dialog" showCloseButton={false}>
            <DialogTitle className="sr-only">Search documentation</DialogTitle>
            <DialogDescription className="sr-only">
              Search guides and jump to a matching section.
            </DialogDescription>
            <Command shouldFilter={false} className="docs-command">
              <div className="docs-command-input">
                <SearchIcon size={19} />
                <Command.Input
                  value={query}
                  onValueChange={setQuery}
                  placeholder="What are you looking for?"
                  aria-label="Search guides"
                />
                <button
                  onClick={() => setSearchOpen(false)}
                  aria-label="Close search"
                >
                  <kbd>Esc</kbd>
                </button>
              </div>
              <Command.List aria-label="Search results">
                {loadError ? (
                  <div className="docs-search-state">
                    <strong>Search couldn’t load.</strong>
                    <p>You can still browse every guide in the sidebar.</p>
                    <button onClick={() => setRetry((value) => value + 1)}>
                      Try again
                    </button>
                  </div>
                ) : !entries ? (
                  <div className="docs-search-state" role="status">
                    Loading guides...
                  </div>
                ) : !query.trim() ? (
                  <Command.Group heading="Good places to start">
                    {pages
                      .filter((page) =>
                        [
                          "/docs/quickstart",
                          "/docs/plugins",
                          "/docs/agents",
                          "/docs/troubleshooting",
                        ].includes(page.url),
                      )
                      .map((page) => (
                        <Command.Item
                          key={page.url}
                          value={page.url}
                          onSelect={() => go(page.url)}
                        >
                          <BookIcon size={17} />
                          <div>
                            <strong>{page.title}</strong>
                            <span>{page.description}</span>
                          </div>
                          <ChevronRightIcon size={14} />
                        </Command.Item>
                      ))}
                  </Command.Group>
                ) : results.length ? (
                  <Command.Group heading={`${results.length} results`}>
                    {results.map((entry) => (
                      <Command.Item
                        key={entry.url}
                        value={entry.url}
                        onSelect={() => go(entry.url)}
                      >
                        <BookIcon size={17} />
                        <div>
                          <strong>
                            {entry.title}
                            {entry.section && (
                              <span className="docs-result-section">
                                {" "}
                                / {entry.section}
                              </span>
                            )}
                          </strong>
                          <span>{entry.content.slice(0, 150)}</span>
                        </div>
                        <ChevronRightIcon size={14} />
                      </Command.Item>
                    ))}
                  </Command.Group>
                ) : (
                  <div className="docs-search-state">
                    <strong>No guides found for “{query}”.</strong>
                    <p>Try a tool name, “permissions”, or “connection”.</p>
                    <button onClick={() => go("/docs/plugins")}>
                      Browse plugins
                    </button>
                    <button onClick={() => go("/docs/support")}>
                      Get help
                    </button>
                  </div>
                )}
              </Command.List>
              <div className="docs-search-footer">
                <span>↑ ↓ to navigate</span>
                <span>↵ to open</span>
                <span>Searches public guides only</span>
              </div>
            </Command>
          </DialogContent>
        </Dialog>
      </div>
    </SearchContext.Provider>
  );
}
