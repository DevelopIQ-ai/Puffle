"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import type { Components } from "streamdown";
import { MarkdownDocument } from "./markdown-document";

import {
  ApiError,
  decideMemoryProposal,
  decideMemoryProposalGroup,
  getMemoryExtractions,
  getMemoryFile,
  getMemoryProposals,
  getMemoryRevision,
  getMemoryTree,
  getOrganization,
  listConnections,
  MEMORY_FIRST_NOTE,
  memoryFileKey,
  prefetchMemoryFile,
  searchMemory,
  type ConnectionsResponse,
  type MemoryExtractionRun,
  type MemoryFile,
  type MemoryProposal,
  type MemoryPackageGroup,
  type MemoryPackageTree,
  type ExternalIntegration,
  type MemorySearchLine,
  type OrgDirectory,
  type OrgMember,
  type MemoryTreeEntry
} from "@/lib/console-api";
import { peekQuery } from "@/lib/query-cache";
import {
  AgentIcon,
  BookIcon,
  ChevronDownIcon,
  FileIcon,
  LinkIcon,
  SearchIcon,
  SettingsIcon,
  UserIcon
} from "@/components/ui/icons";
import { LazyDetails } from "@/components/ui/lazy-details";
import { Skeleton, SkeletonLine } from "@/components/ui/skeleton";
import { useToast } from "@/components/ui/toast-indicator";
import { PaneHeader } from "./pane-header";
import { pluginLogo } from "./connection-pane/data";
import { OwnerAvatar } from "./owner-avatar";
import { Hint } from "@/components/ui/hint";
import { memoryNavigation, type MemoryNavigationPackage } from "@/lib/memory-navigation";

/**
 * The org's memory as the agent keeps it: one package per resource (the
 * workspace, each person, each connected service, each automation), each an
 * `index.md` plus one typed note per topic. The sidebar lists the packages by
 * kind, the reader shows one note at a time rendered as a page, and the console
 * authors nothing itself: the background pass and the nightly review are the
 * editors. The one write a person makes here is a decision: a shared note the
 * background pass wants to keep waits at the top until a member approves it,
 * and the approval is what saves it.
 */

const MEMORY_SUBTITLE = "View the memories that puffle uses for your organization, people, plugins and agents.";

const GROUPS: { group: MemoryPackageGroup; heading: string; Icon: typeof BookIcon }[] = [
  { group: "org", heading: "Organization", Icon: SettingsIcon },
  { group: "user", heading: "Users", Icon: UserIcon },
  { group: "connection", heading: "Plugins", Icon: LinkIcon },
  { group: "agent", heading: "Agents", Icon: AgentIcon }
];

/** The note body without its frontmatter: the reader shows the page, not its metadata block. */
export function stripFrontmatter(content: string): string {
  const match = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/.exec(content);
  return match === null ? content : content.slice(match[0].length).replace(/^\s+/, "");
}

/**
 * `[label](slug.md)` inside a package resolves against that package, `folder/slug.md`
 * too. The renderer hands relative hrefs back as `./slug.md` or `/slug.md`, so a
 * single leading `./` or `/` is dropped before resolving.
 */
export function resolveNoteLink(packageLabel: string, href: string): string | null {
  const target = href.replace(/^(\.\/|\/)/, "").split("#")[0] ?? "";
  if (!target.endsWith(".md") || target.startsWith("/") || /^[a-z]+:/i.test(target) || target.includes("..")) return null;
  return `${packageLabel}/${target}`;
}

/**
 * Markdown ready for the reader: frontmatter dropped, and bare note links such as
 * `(deploys.md)` written as `(./deploys.md)` so the renderer treats them as relative
 * links instead of blocking them as unknown URLs.
 */
export function renderableMarkdown(content: string): string {
  return stripFrontmatter(content).replace(
    /\]\((?![a-z]+:|\/|\.\/|\.\.\/|#)([^)\s]+\.md(?:#[^)]*)?)\)/gi,
    "](./$1)"
  );
}

function byPath<T extends MemoryTreeEntry>(entries: T[]): T[] {
  return [...entries].sort((a, b) => a.path.localeCompare(b.path));
}

function fileName(path: string, packageLabel: string): string {
  return path.startsWith(`${packageLabel}/`) ? path.slice(packageLabel.length + 1) : path;
}

function formatUpdated(iso: string): string {
  const date = new Date(iso);
  const now = new Date();
  const sameYear = date.getFullYear() === now.getFullYear();
  return date.toLocaleDateString(undefined, sameYear ? { month: "short", day: "numeric" } : { month: "short", day: "numeric", year: "numeric" });
}

function formatRan(iso: string): string {
  const date = new Date(iso);
  const now = new Date();
  const sameDay = date.toDateString() === now.toDateString();
  return sameDay
    ? date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })
    : date.toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

function runTone(run: MemoryExtractionRun): "failed" | "saved" | "proposed" | "quiet" {
  if (run.status === "failed") return "failed";
  if (run.status === "written") return run.written.length > 0 ? "saved" : "proposed";
  return "quiet";
}

function runLabel(run: MemoryExtractionRun): string {
  if (run.status === "failed") return "Failed";
  if (run.status === "written") return run.written.length > 0 ? "Saved" : "Awaiting approval";
  return run.gate !== null && run.reason !== null && run.reason.startsWith("nothing durable") ? "Nothing to keep" : "Skipped";
}

/** What one pass did, in the words a member would use; the gate score stays in the tooltip. */
function runDetail(run: MemoryExtractionRun): string {
  const parts: string[] = [];
  if (run.written.length > 0) parts.push(run.written.join(", "));
  if (run.proposed.length > 0) parts.push(run.proposed.join(", "));
  for (const refusal of run.refused) parts.push(`${refusal.path}: ${refusal.detail}`);
  if (run.seededPluginSlugs.length > 0) parts.push(`verified ${run.seededPluginSlugs.map(slug => `connections/${slug}`).join(", ")}`);
  if (parts.length > 0) return parts.join("; ");
  if (run.status === "failed") return run.reason ?? "the pass did not finish";
  return "";
}

function runTitle(run: MemoryExtractionRun): string | undefined {
  const parts: string[] = [];
  if (run.reason !== null) parts.push(run.reason);
  if (run.gate !== null) parts.push(`gate ${run.gate.toFixed(2)}`);
  if (run.observedPluginSlugs.length > 0) parts.push(`observed plugins: ${run.observedPluginSlugs.join(", ")}`);
  if (run.eligibleSharedPluginSlugs.length > 0) parts.push(`shared eligible: ${run.eligibleSharedPluginSlugs.join(", ")}`);
  return parts.length === 0 ? undefined : parts.join(". ");
}

type ConnectedPlugin = Pick<ExternalIntegration, "slug" | "label" | "displayUrl">;

/** The plugins chats can use, plus GitHub when an account is linked. */
function connectedPluginsFrom({ external, github }: ConnectionsResponse): ConnectedPlugin[] {
  const plugins: ConnectedPlugin[] = external.status === "ready"
    ? external.integrations.filter(plugin => plugin.connections.some(connection => connection.invocationEnabled !== false))
    : [];
  return github?.accounts.length && !plugins.some(plugin => plugin.slug === "github")
    ? [...plugins, { slug: "github", label: "GitHub" }]
    : plugins;
}

/** The note Memory opens with: the organization's index, else the first note it has. */
function firstNote(tree: readonly MemoryPackageTree[]): { path: string; packageLabel: string } | undefined {
  const first = tree.find((pkg) => pkg.group === "org") ?? tree[0];
  const index = first?.entries.find((entry) => entry.path === `${first.label}/index.md`) ?? first?.entries[0];
  return first === undefined || index === undefined ? undefined : { path: index.path, packageLabel: first.label };
}

/** What the last visit read, so a revisit paints it at once while every read runs again. */
function cachedMemory() {
  const tree = peekQuery<MemoryPackageTree[]>(["memory"]);
  const first = tree === undefined ? undefined : firstNote(tree);
  const connections = peekQuery<ConnectionsResponse>(["connections"]);
  return {
    tree: tree ?? null,
    first,
    file: first === undefined ? null : peekQuery<MemoryFile>(memoryFileKey(first.path)) ?? null,
    connections,
    members: peekQuery<OrgDirectory>(["organization"])?.members ?? [],
    proposals: peekQuery<MemoryProposal[]>(["memory", "proposals"]) ?? [],
    runs: peekQuery<MemoryExtractionRun[]>(["memory", "extractions"]) ?? []
  };
}

export function MemoryPane() {
  const [cached] = useState(cachedMemory);
  const [tree, setTree] = useState<MemoryPackageTree[] | null>(cached.tree);
  const [connectedPlugins, setConnectedPlugins] = useState<ConnectedPlugin[]>(() =>
    cached.connections === undefined ? [] : connectedPluginsFrom(cached.connections)
  );
  const [pluginsLoading, setPluginsLoading] = useState(cached.connections === undefined);
  const [pluginsError, setPluginsError] = useState(cached.connections?.external.status === "failed");
  const [members, setMembers] = useState<OrgMember[]>(cached.members);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [results, setResults] = useState<MemorySearchLine[] | null>(null);
  const [selectedPackage, setSelectedPackage] = useState<string | null>(cached.first?.packageLabel ?? null);
  /** The one package whose files are listed in the sidebar; opening another closes it. */
  const [expanded, setExpanded] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(cached.first?.path ?? null);
  const [file, setFile] = useState<MemoryFile | null>(cached.file);
  const [fileError, setFileError] = useState<string | null>(null);
  const [shownRevision, setShownRevision] = useState<{ revision: number; content: string } | null>(null);
  const { showToast } = useToast();
  const [proposals, setProposals] = useState<MemoryProposal[]>(cached.proposals);
  const [proposalNotes, setProposalNotes] = useState<Record<string, string>>({});
  const [deciding, setDeciding] = useState<string | null>(null);
  const [runs, setRuns] = useState<MemoryExtractionRun[]>(cached.runs);
  const navigation = useMemo(() => memoryNavigation(tree ?? [], connectedPlugins), [tree, connectedPlugins]);

  useEffect(() => {
    let live = true;
    void listConnections().then((connections) => {
      if (!live) return;
      setConnectedPlugins(connectedPluginsFrom(connections));
      setPluginsError(connections.external.status === "failed");
    }).catch(() => { if (live) setPluginsError(true); })
      .finally(() => { if (live) setPluginsLoading(false); });
    return () => { live = false; };
  }, []);

  // A person's package is named for their user id, so their picture comes from
  // the organization's member list. Without it they keep their initials.
  useEffect(() => {
    let live = true;
    void getOrganization()
      .then((organization) => { if (live) setMembers(organization.members); })
      .catch(() => undefined);
    return () => { live = false; };
  }, []);

  // Only the note asked for last may fill the reader, so a slow earlier answer
  // cannot replace it or report its error against the wrong path.
  const opened = useRef(0);
  // Only the tree asked for last may replace the sidebar, so the mount's read
  // cannot undo the newer one an approval made while it was out.
  const treeRead = useRef(0);
  const open = useCallback((path: string, packageLabel?: string, read?: Promise<MemoryFile>) => {
    opened.current += 1;
    const request = opened.current;
    setSelected(path);
    if (packageLabel !== undefined) setSelectedPackage(packageLabel);
    // The note as it was last read, if it was, while it is read again.
    setFile(peekQuery<MemoryFile>(memoryFileKey(path)) ?? null);
    setFileError(null);
    setShownRevision(null);
    void (read ?? getMemoryFile(path))
      .then((next) => {
        if (opened.current === request) setFile(next);
      })
      .catch((cause: unknown) => {
        if (opened.current === request) setFileError(cause instanceof Error ? cause.message : String(cause));
      });
  }, []);

  const refreshProposals = useCallback(() => {
    void getMemoryProposals()
      .then(setProposals)
      .catch(() => setProposals([]));
    void getMemoryExtractions()
      .then(setRuns)
      .catch(() => setRuns([]));
  }, []);

  useEffect(refreshProposals, [refreshProposals]);

  const decide = useCallback(
    (proposal: MemoryProposal, decision: "approve" | "reject") => {
      setDeciding(proposal.proposalId);
      void decideMemoryProposal(proposal.proposalId, decision)
        .then(async (result) => {
          const note =
            result.status === "approved" ? "Saved."
            : result.status === "rejected" ? "Discarded."
            : result.status === "stale" ? `Not saved: ${result.detail ?? "the note changed since this was proposed."}`
            : "Already decided.";
          setProposalNotes((notes) => ({ ...notes, [proposal.path]: note }));
          if (result.status === "approved") {
            const request = ++treeRead.current;
            const next = await getMemoryTree();
            if (treeRead.current === request) setTree(next);
            if (selected === proposal.path) open(proposal.path);
          }
          refreshProposals();
        })
        .catch((cause: unknown) => {
          const detail = cause instanceof ApiError && typeof cause.details?.detail === "string" ? cause.details.detail : null;
          setProposalNotes((notes) => ({
            ...notes,
            [proposal.path]: detail === null ? (cause instanceof Error ? cause.message : String(cause)) : `Not saved yet: ${detail}`
          }));
        })
        .finally(() => setDeciding(null));
    },
    [open, refreshProposals, selected]
  );

  const decidePackage = useCallback((proposal: MemoryProposal, decision: "approve" | "reject") => {
    if (proposal.proposalGroupId === null) return decide(proposal, decision);
    setDeciding(proposal.proposalGroupId);
    void decideMemoryProposalGroup(proposal.proposalGroupId, decision)
      .then((result) => {
        const note = result.status === "not_pending"
          ? result.finalStatus === "approved" ? "Package was already saved."
            : result.finalStatus === "rejected" ? "Package was already discarded."
              : "Package was already decided."
          : result.status === "stale" ? "Package was out of date and was not applied."
            : decision === "approve" ? "Package saved." : "Package discarded.";
        setProposalNotes(notes => ({ ...notes, [proposal.path]: note }));
        refreshProposals();
      })
      .catch((cause: unknown) => {
        const detail = cause instanceof ApiError && typeof cause.details?.detail === "string" ? cause.details.detail : null;
        setProposalNotes(notes => ({ ...notes, [proposal.path]: detail === null ? (cause instanceof Error ? cause.message : String(cause)) : `Not saved yet: ${detail}` }));
      })
      .finally(() => setDeciding(null));
  }, [decide, refreshProposals]);

  useEffect(() => {
    let live = true;
    // The note Memory almost always opens with is read beside the tree, not after it.
    const firstRead = getMemoryFile(MEMORY_FIRST_NOTE);
    firstRead.catch(() => undefined);
    const openedBefore = opened.current;
    const request = ++treeRead.current;
    void getMemoryTree()
      .then((next) => {
        if (!live) return;
        if (treeRead.current === request) setTree(next);
        const first = firstNote(next);
        // A note picked from the last visit's tree while this one loaded stays open.
        if (first !== undefined && opened.current === openedBefore) {
          open(first.path, first.packageLabel, first.path === MEMORY_FIRST_NOTE ? firstRead : undefined);
        }
      })
      .catch((cause: unknown) => {
        if (live) setError(cause instanceof Error ? cause.message : String(cause));
      });
    return () => {
      live = false;
    };
  }, [open]);

  const openPackage = useCallback(
    (pkg: MemoryNavigationPackage) => {
      setSearch("");
      const index = pkg.entries.find((entry) => entry.path === `${pkg.label}/index.md`) ?? pkg.entries[0];
      if (index !== undefined) {
        open(index.path, pkg.label);
        return;
      }
      opened.current += 1;
      setSelectedPackage(pkg.label);
      setSelected(null);
      setFile(null);
      setFileError(null);
      setShownRevision(null);
    },
    [open]
  );

  // A row opens and closes its file list; reading happens when a file is picked.
  // A package with nothing in it has no files to list, so it shows its empty state.
  const togglePackage = useCallback(
    (pkg: MemoryNavigationPackage) => {
      setExpanded((open) => (open === pkg.label ? null : pkg.label));
      if (pkg.entries.length === 0) openPackage(pkg);
    },
    [openPackage]
  );

  const showRevision = useCallback((path: string, revision: number, current: number) => {
    if (revision === current) {
      setShownRevision(null);
      return;
    }
    void getMemoryRevision(path, revision)
      .then((content) => setShownRevision({ revision, content }))
      .catch((cause: unknown) => setFileError(cause instanceof Error ? cause.message : String(cause)));
  }, []);

  useEffect(() => {
    const needle = search.trim();
    if (needle.length === 0) {
      setResults(null);
      return;
    }
    let live = true;
    const timer = setTimeout(() => {
      void searchMemory(needle)
        .then((lines) => {
          if (live) setResults(lines);
        })
        .catch((cause: unknown) => {
          if (live) setError(cause instanceof Error ? cause.message : String(cause));
        });
    }, 200);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [search]);

  const current = useMemo(() => navigation.find((pkg) => pkg.label === selectedPackage) ?? null, [navigation, selectedPackage]);
  /** A plugin package is named for its slug, so its logo is the plugin's own. */
  const logoFor = useCallback((pkg: MemoryNavigationPackage) => {
    const slug = pkg.label.slice("connections/".length);
    const address = connectedPlugins.find((plugin) => plugin.slug === slug)?.displayUrl;
    return pluginLogo(slug, pkg.title, address);
  }, [connectedPlugins]);
  const currentEntry = current?.entries.find(entry => entry.path === selected);

  // A link to a sibling note opens it in this reader; anything else stays a plain link.
  const components = useMemo<Components>(
    () => ({
      a: ({ href, children }) => {
        const path = current === null || typeof href !== "string" ? null : resolveNoteLink(currentEntry?.packageLabel ?? current.label, href);
        if (path === null) {
          return (
            <a href={href} target="_blank" rel="noopener noreferrer">
              {children}
            </a>
          );
        }
        return (
          <a
            href={href}
            className="memory-note-link"
            onClick={(event: MouseEvent<HTMLAnchorElement>) => {
              event.preventDefault();
              if (current !== null) open(path, current.entries.some(entry => entry.path === path) ? current.label : currentEntry?.packageLabel ?? current.label);
            }}
          >
            {children}
          </a>
        );
      }
    }),
    [current, currentEntry, open]
  );

  const copyMarkdown = useCallback(() => {
    const content = shownRevision?.content ?? file?.content;
    if (content === undefined) return;
    void navigator.clipboard.writeText(content).then(
      () => showToast("Markdown copied", "success"),
      () => showToast("Failed to copy markdown", "error")
    );
  }, [file, shownRevision, showToast]);

  if (error !== null) {
    return (
      <div className="content memory-pane">
        <p className="composer-error" role="alert">
          {error}
        </p>
      </div>
    );
  }
  // Only the tree holds the page back; a note on its way is a skeleton in the reader.
  if (tree === null) return <MemoryPaneSkeleton />;

  const fileCount = tree.reduce((sum, pkg) => sum + pkg.entries.length, 0);
  const packageFor = (path: string) => tree.find((pkg) => path.startsWith(`${pkg.label}/`));

  return (
    <div className="content memory-pane" data-testid="memory-pane">
      <PaneHeader title="Memory" subtitle={MEMORY_SUBTITLE} tour="memory-header" />

      <div className="memory-layout">
        <aside className="memory-side" aria-label="Packages">
          <label className="nav-search memory-side-search">
            <SearchIcon className="nav-search-icon" />
            <input
              className="nav-search-input"
              type="search"
              placeholder="Search memories"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              aria-label="Search memory"
            />
          </label>
          <div className="memory-side-scroll">
            {GROUPS.map(({ group, heading, Icon }) => {
              const packages = navigation.filter((pkg) => pkg.group === group);
              if (packages.length === 0 && group !== "connection") return null;
              return (
                <div key={group} className="memory-side-group">
                  <h3 className="memory-side-heading">{heading}</h3>
                  {group === "connection" && pluginsLoading ? <p className="memory-pane-dim">Loading plugins...</p> : null}
                  {group === "connection" && pluginsError ? <p className="memory-pane-dim">Connected plugins could not be loaded.</p> : null}
                  {group === "connection" && packages.length === 0 && !pluginsLoading && !pluginsError ? <p className="memory-pane-dim">No connected plugins.</p> : null}
                  <ul className="memory-side-list">
                    {packages.map((pkg) => {
                      const isOpen = expanded === pkg.label;
                      return (
                        <li key={pkg.label}>
                          <button
                            type="button"
                            className={`memory-side-item${pkg.label === selectedPackage && results === null ? " active" : ""}${isOpen ? " open" : ""}`}
                            onClick={() => togglePackage(pkg)}
                            aria-expanded={pkg.entries.length > 0 ? isOpen : undefined}
                          >
                            <span className="memory-side-lead">
                              <span className="memory-side-mark">
                                {group === "connection" ? (
                                  <span aria-hidden className="memory-side-logo">{logoFor(pkg)}</span>
                                ) : group === "user" ? (
                                  <OwnerAvatar
                                    ariaLabel={pkg.title}
                                    className="memory-side-avatar"
                                    imageUrl={members.find((member) => `users/${member.userId}` === pkg.label)?.imageUrl ?? null}
                                    name={pkg.title}
                                  />
                                ) : (
                                  <Icon className="memory-side-icon" />
                                )}
                              </span>
                              <ChevronDownIcon aria-hidden="true" className="memory-side-chevron" />
                            </span>
                            <span className="memory-side-title">
                              {pkg.title}
                              {pkg.you ? <span className="memory-side-you"> (You)</span> : null}
                            </span>
                          </button>
                          {isOpen && pkg.entries.length > 0 ? (
                            <ul className="memory-side-files" aria-label={`Files in ${pkg.title}`}>
                              {byPath(pkg.entries).map((entry) => {
                                const reading = entry.path === selected && results === null;
                                return (
                                  <li key={entry.path}>
                                    <Hint label={entry.description ?? undefined}>
                                      <button
                                        type="button"
                                        className={`memory-side-file${reading ? " active" : ""}`}
                                        onClick={() => {
                                          setSearch("");
                                          open(entry.path, pkg.label);
                                        }}
                                        onPointerEnter={reading ? undefined : () => prefetchMemoryFile(entry.path)}
                                        aria-current={reading ? "true" : undefined}
                                      >
                                        <FileIcon aria-hidden="true" className="memory-side-file-icon" />
                                        <span className="memory-side-title">
                                          {fileName(entry.path, entry.packageLabel)}
                                          {entry.personal && group === "connection" ? " (Private)" : ""}
                                        </span>
                                      </button>
                                    </Hint>
                                  </li>
                                );
                              })}
                            </ul>
                          ) : null}
                        </li>
                      );
                    })}
                  </ul>
                </div>
              );
            })}
          </div>
        </aside>

        <section className="memory-main" aria-label="Note">
          {results === null && (proposals.length > 0 || Object.keys(proposalNotes).length > 0) ? (
            <details className="memory-drawer memory-approvals" aria-label="Waiting for approval" data-testid="memory-proposals">
              <summary>
                {proposals.length > 0 ? <span className="memory-drawer-count">{proposals.length}</span> : null}
                <span className="memory-drawer-title">
                  {proposals.length === 0 ? "Approvals" : proposals.length === 1 ? "note waiting for your approval" : "notes waiting for your approval"}
                </span>
                <span className="memory-pane-dim memory-drawer-hint">Shared memory Puffle wants to keep. Nothing is saved until someone approves it.</span>
                <span className="memory-drawer-cta">Review</span>
              </summary>
              <div className="memory-drawer-body">
              <ul className="memory-proposal-list">
                {proposals.map((proposal) => {
                  const pkg = packageFor(proposal.path);
                  return (
                    <li key={proposal.proposalId} className="memory-proposal" data-testid="memory-proposal">
                      <div className="memory-proposal-head">
                        <span className="memory-main-file mono">{proposal.path}</span>
                        <span className="memory-pane-dim">
                          {proposal.expectedRevision === null ? "new note" : `replaces revision ${proposal.expectedRevision}`}, {formatUpdated(proposal.proposedAt)}
                          {proposal.proposalGroupId !== null ? ", grouped with this package's extraction" : ""}
                        </span>
                      </div>
                      <div className="memory-proposal-row">
                        <p className="memory-proposal-reason">{proposal.reason}</p>
                        <div className="memory-main-actions">
                        {pkg !== undefined && tree.some((entry) => entry.entries.some((file) => file.path === proposal.path)) ? (
                          <button type="button" className="memory-pane-link" onClick={() => open(proposal.path, pkg.label)}>
                            Current note
                          </button>
                        ) : null}
                        <button
                          type="button"
                          className="memory-copy"
                          disabled={deciding !== null}
                          onClick={() => decide(proposal, "reject")}
                        >
                          Discard
                        </button>
                        <button
                          type="button"
                          className="memory-copy strong"
                          disabled={deciding !== null}
                          onClick={() => decide(proposal, "approve")}
                        >
                          {deciding === proposal.proposalId ? "Saving" : "Approve"}
                        </button>
                        {proposal.proposalGroupId !== null ? <button
                          type="button"
                          className="memory-copy strong"
                          disabled={deciding !== null}
                          onClick={() => decidePackage(proposal, "approve")}
                        >
                          {deciding === proposal.proposalGroupId ? "Saving package" : "Approve package"}
                        </button> : null}
                        </div>
                      </div>
                      <LazyDetails className="memory-history memory-proposal-preview" summary="What would be kept">
                        <MarkdownDocument>{renderableMarkdown(proposal.content)}</MarkdownDocument>
                      </LazyDetails>
                      {proposalNotes[proposal.path] !== undefined ? <p className="memory-warning">{proposalNotes[proposal.path]}</p> : null}
                    </li>
                  );
                })}
              </ul>
              {Object.entries(proposalNotes)
                .filter(([path]) => !proposals.some((proposal) => proposal.path === path))
                .map(([path, note]) => (
                  <p key={path} className="memory-pane-dim">
                    <span className="mono">{path}</span>: {note}
                  </p>
                ))}
              </div>
            </details>
          ) : null}
          {/* Recent activity sits at the top, under approvals, where it is seen. */}
          {results === null && runs.length > 0 ? (
            <LazyDetails
              className="memory-drawer memory-activity"
              aria-label="Recent memory passes"
              data-testid="memory-extractions"
              summary={<>
                <span className="memory-drawer-title">Recent activity</span>
                <span className="memory-pane-dim memory-drawer-hint">
                  {(() => {
                    const failed = runs.filter((run) => run.status === "failed").length;
                    const last = runs[0];
                    return `${runs.length} ${runs.length === 1 ? "pass" : "passes"}${failed > 0 ? `, ${failed} failed` : ""}${last === undefined ? "" : `, last ${runLabel(last).toLowerCase()} at ${formatRan(last.ranAt)}`}`;
                  })()}
                </span>
                <span className="memory-drawer-cta">Show</span>
              </>}
            >
              <div className="memory-drawer-body">
                <p className="memory-pane-dim">After each reply Puffle checks the turn for anything worth keeping.</p>
                <ul className="memory-run-list">
                  {runs.map((run) => (
                    <Hint key={`${run.sessionId}:${run.turnId}`} label={runTitle(run)}>
                      <li
                        className={`memory-run memory-run-${run.status}`}
                        data-testid="memory-extraction"
                      >
                        <span className={`memory-run-status memory-run-status-${runTone(run)}`}>{runLabel(run)}</span>
                        <span className="memory-pane-dim">{formatRan(run.ranAt)}</span>
                        <span className="memory-run-detail">{runDetail(run)}</span>
                      </li>
                    </Hint>
                  ))}
                </ul>
              </div>
            </LazyDetails>
          ) : null}
          {results !== null ? (
            <div className="memory-results">
              <div className="memory-main-bar">
                <span className="memory-main-file">
                  {results.length} {results.length === 1 ? "match" : "matches"} for &ldquo;{search.trim()}&rdquo;
                </span>
              </div>
              {results.length === 0 ? (
                <p className="memory-pane-none">No line in any note contains that text.</p>
              ) : (
                <ul className="memory-results-list">
                  {results.map((line) => {
                    const pkg = packageFor(line.path);
                    return (
                      <li key={`${line.path}:${line.line}`}>
                        <button
                          type="button"
                          className="memory-result"
                          onClick={() => {
                            setSearch("");
                            open(line.path, pkg?.label);
                          }}
                          onPointerEnter={() => prefetchMemoryFile(line.path)}
                        >
                          <span className="memory-result-where">
                            {pkg?.title ?? line.path} <span className="memory-pane-dim mono">{pkg ? fileName(line.path, pkg.label) : ""}:{line.line}</span>
                          </span>
                          <span className="memory-result-text">{line.text}</span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          ) : current?.group === "connection" && current.entries.length === 0 ? (
            <div className="empty-box">
              <span aria-hidden className="memory-plugin-logo">{logoFor(current)}</span>
              <p className="empty-title">{current.title} memory</p>
              <p className="empty-text">Nothing remembered for this plugin yet. Puffle learns useful workflows as you use it. Shared notes appear after approval.</p>
            </div>
          ) : fileCount === 0 ? (
            <div className="empty-box">
              <BookIcon className="skills-empty-icon" />
              <p className="empty-title">Nothing remembered yet</p>
              <p className="empty-text">Puffle writes notes here while it works with you.</p>
            </div>
          ) : selected === null || current === null ? (
            <p className="memory-pane-none">Pick a memory on the left to read it.</p>
          ) : (
            <>
              <div className="memory-main-bar">
                <span className="memory-main-file">
                  {fileName(selected, currentEntry?.packageLabel ?? current.label)}
                  {currentEntry?.personal && current.group === "connection" ? " (Private)" : ""}
                </span>
                {file !== null ? (
                  <div className="memory-main-actions">
                    <span className="memory-pane-dim">Last updated {formatUpdated(file.updatedAt)}</span>
                    <button type="button" className="memory-copy" onClick={copyMarkdown}>
                      Copy markdown
                    </button>
                  </div>
                ) : fileError === null ? <MemoryActionsSkeleton /> : null}
              </div>

              {fileError !== null ? (
                <p className="composer-error" role="alert">
                  {fileError}
                </p>
              ) : file === null ? (
                <MemoryNoteSkeleton label="Loading note..." />
              ) : (
                <article className="memory-article">
                  {currentEntry?.personal && current.group === "connection" ? <p className="memory-pane-dim">Your private preferences for {current.title}. Only you can see this note.</p> : null}
                  {shownRevision !== null ? (
                    <p className="memory-earlier">
                      Showing revision {shownRevision.revision} of {file.revision}.{" "}
                      <button type="button" className="memory-pane-link" onClick={() => setShownRevision(null)}>
                        Back to current
                      </button>
                    </p>
                  ) : null}
                  <MarkdownDocument components={components}>
                    {renderableMarkdown(shownRevision?.content ?? file.content)}
                  </MarkdownDocument>
                  {current.entries
                    .find((entry) => entry.path === selected)
                    ?.warnings.map((warning) => (
                      <p key={warning} className="memory-warning">
                        {warning}
                      </p>
                    ))}
                  {file.revisions.length > 1 ? (
                    <details className="memory-history">
                      <summary>History ({file.revisions.length} revisions)</summary>
                      <ul className="memory-history-list">
                        {file.revisions.map((rev) => (
                          <li key={rev.revision}>
                            <button
                              type="button"
                              className={`memory-pane-link${(shownRevision?.revision ?? file.revision) === rev.revision ? " strong" : ""}`}
                              onClick={() => showRevision(file.path, rev.revision, file.revision)}
                            >
                              r{rev.revision}
                            </button>{" "}
                            <span className="memory-pane-dim">
                              {rev.actor}, {new Date(rev.writtenAt).toLocaleString()}: {rev.reason}
                            </span>
                          </li>
                        ))}
                      </ul>
                    </details>
                  ) : null}
                </article>
              )}
            </>
          )}
        </section>
      </div>
    </div>
  );
}

/** The widths the skeleton's rows cycle through, so it reads as names rather than a grid. */
const SKELETON_NAMES = ["w-[120px]", "w-[92px]", "w-[136px]", "w-[78px]", "w-[108px]", "w-[64px]"];
const SKELETON_GROUPS = [1, 3, 5, 3];

/**
 * Memory while it loads, drawn in Memory's own shape: the real header, then the
 * package list and the reader as placeholders, so the page does not change
 * shape when the notes arrive. The console shell shows the same drawing before
 * the workspace connects, so the two waits look like one.
 */
export function MemoryPaneSkeleton() {
  let row = 0;
  return (
    <div className="content memory-pane" data-slot="page-skeleton">
      <p className="sr-only" role="status">Loading memory...</p>
      <PaneHeader title="Memory" subtitle={MEMORY_SUBTITLE} />
      <div aria-hidden className="memory-layout pointer-events-none">
        <aside className="memory-side">
          {/* No search icon yet: a real control in the skeleton reads as ready
              when nothing is. It arrives with the search box itself. */}
          <div className="nav-search memory-side-search">
            <Skeleton className="h-2.5 w-[104px]" />
          </div>
          <div className="memory-side-scroll">
            {SKELETON_GROUPS.map((count, group) => (
              <div className="memory-side-group" key={group}>
                <div className="px-[10px] pb-1">
                  <SkeletonLine line={18} className="h-2.5 w-[76px]" delay={group * 80} />
                </div>
                {Array.from({ length: count }, () => {
                  const index = row++;
                  return (
                    <div className="memory-side-item" key={index}>
                      <Skeleton className="size-4 rounded-[4px]" delay={index * 50} />
                      <SkeletonLine line={20} className={`h-3 ${SKELETON_NAMES[index % SKELETON_NAMES.length]}`} delay={index * 50} />
                    </div>
                  );
                })}
              </div>
            ))}
          </div>
        </aside>
        <section className="memory-main">
          <div className="memory-main-bar">
            <Skeleton className="h-3 w-[72px]" />
            <MemoryActionsSkeleton />
          </div>
          <MemoryNoteSkeleton />
        </section>
      </div>
    </div>
  );
}

/** The reader bar's date and copy button while a note is on its way. */
function MemoryActionsSkeleton() {
  return (
    <div aria-hidden className="memory-main-actions">
      <Skeleton className="h-3 w-[112px]" delay={60} />
      <Skeleton className="h-[28px] w-[118px] rounded-[7px]" delay={60} />
    </div>
  );
}

/** One note while it loads, in the shape of a page; `label` announces the wait when nothing else does. */
function MemoryNoteSkeleton({ label }: { label?: string }) {
  return (
    <div className="memory-article flex flex-col gap-2.5">
      {label === undefined ? null : <p className="sr-only" role="status">{label}</p>}
      <SkeletonLine line={22} className="h-4 w-[160px]" />
      <SkeletonLine line={20} className="h-3 w-[92%]" delay={60} />
      <SkeletonLine line={20} className="h-3 w-[78%]" delay={120} />
      <div className="mt-4">
        <SkeletonLine line={20} className="h-3.5 w-[110px]" delay={180} />
      </div>
      {["w-[70%]", "w-[84%]", "w-[58%]", "w-[76%]"].map((width, line) => (
        <div className="flex items-center gap-2.5 pl-1" key={width}>
          <Skeleton className="size-1.5 rounded-full" delay={240 + line * 60} />
          <SkeletonLine line={20} className={`h-3 ${width}`} delay={240 + line * 60} />
        </div>
      ))}
    </div>
  );
}
