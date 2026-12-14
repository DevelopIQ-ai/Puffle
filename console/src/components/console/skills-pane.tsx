"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  BookIcon,
  ChatIcon,
  ChevronDownIcon,
  CircleOffIcon,
  DownloadIcon,
  EllipsisIcon,
  ExternalLinkIcon,
  PencilIcon,
  PlayIcon,
  PlusIcon,
  TrashIcon,
  UploadIcon
} from "@/components/ui/icons";
import { ConfirmDialog } from "./confirm-dialog";
import { MarkdownDocument } from "./markdown-document";
import { SkillSetupPanel, SkillSetupStatus, useSkillSetup } from "./skill-setup";
import { PaneTop } from "./pane-header";
import { Modal } from "@/components/ui/modal";
import { ActionButton, buttonBase, buttonSizes, buttonVariants } from "@/components/ui/action-button";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { SidePanel, SidePanelBody, SidePanelHeader, SidePanelSection } from "@/components/ui/side-panel";
import { cn } from "@/lib/utils";
import { SearchBar } from "@/components/ui/search-bar";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger
} from "@/components/ui/dropdown-menu";
import { isSkillFileName, parseSkillFile, SKILL_FILE_ACCEPT, skillFileBody } from "@/lib/skill-import";
import { MarkdownImageLink } from "@/components/ai-elements/markdown-typography";
import { ApiError, deleteSkill, saveSkill, setSkillEnabled, type Skill, type SkillLimits } from "@/lib/console-api";

/**
 * What "Create with Puffle" opens the composer with. It ends mid-sentence on
 * purpose: the person finishes it with the skill they want, so the turn starts
 * from an explicit request, which is the only thing the `skill` tool creates on.
 */
const SKILL_AUTHORING_PROMPT =
  "Help me write a workspace skill. Ask me what the procedure is and when you should follow it, " +
  "one question at a time, and never guess at a step I have not given you. Once you have the whole " +
  "procedure, propose a short lowercase slug, a description that says when the skill applies rather " +
  "than what it does, and the full markdown, and create it only after I agree. The skill I want is: ";

export interface SkillsPaneProps {
  skills: Skill[];
  limits: SkillLimits;
  canManage: boolean;
  readOnlyReason?: string;
  onChanged: (skills: Skill[]) => void;
  /** Opens a new chat with a prompt waiting in the composer. */
  onStartChat?: (prompt: string) => void;
}

interface Draft {
  slug: string;
  description: string;
  markdown: string;
  /** The slug this draft is editing, or null when it is a new skill. */
  editing: string | null;
}

function blankDraft(): Draft {
  return { slug: "", description: "", markdown: "", editing: null };
}

function SkillDialog({
  busy,
  draft,
  error,
  limits,
  onCancel,
  onChange,
  onSave
}: {
  busy: boolean;
  draft: Draft;
  error: string | null;
  limits: SkillLimits;
  onCancel: () => void;
  onChange: (draft: Draft) => void;
  onSave: () => void;
}) {
  const name = useRef<HTMLInputElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);

  const creating = draft.editing === null;
  const valid =
    draft.slug.trim().length > 0 &&
    draft.description.trim().length > 0 &&
    draft.markdown.trim().length > 0;

  useEffect(() => {
    name.current?.focus();
  }, []);

  const handleFileUpload = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;

    const lowerName = file.name.toLowerCase();
    const isMdOrTxt =
      lowerName.endsWith(".md") ||
      lowerName.endsWith(".txt") ||
      file.type === "text/markdown" ||
      file.type === "text/plain";

    if (!isMdOrTxt) {
      setFileError("Only .md and .txt files are supported.");
      event.target.value = "";
      return;
    }

    setFileError(null);
    const reader = new FileReader();
    reader.onload = (e) => {
      const text = (e.target?.result as string) ?? "";
      const prefix = draft.markdown.trim().length > 0 ? `${draft.markdown.trimEnd()}\n\n` : "";
      onChange({
        ...draft,
        markdown: prefix + text
      });
    };
    reader.readAsText(file);
    event.target.value = "";
  };

  return (
    <Modal
      brand={false}
      className="!max-w-[640px]"
      dividers={false}
      error={fileError ?? error}
      maxWidth="xl"
      onClose={onCancel}
      onDismissError={() => setFileError(null)}
      primaryAction={{
        disabled: busy || !valid,
        label: creating ? "Create" : "Save changes",
        loading: busy,
        loadingLabel: "Saving...",
        onClick: () => {
          if (valid && !busy) onSave();
        }
      }}
      secondaryAction={{
        disabled: busy,
        label: "Cancel",
        onClick: onCancel
      }}
      title={creating ? "Create a skill" : "Edit skill"}
    >
      <form
        className="flex flex-col gap-3 py-0.5"
        onSubmit={(event) => {
          event.preventDefault();
          if (valid && !busy) onSave();
        }}
      >
        <input
          accept=".md,.txt,text/markdown,text/plain"
          className="hidden"
          onChange={handleFileUpload}
          ref={fileInputRef}
          type="file"
        />

        {/* Skill Name */}
        <div className="flex flex-col gap-1.5">
          <label className="text-item-title text-puffle" htmlFor="skill-slug">
            Skill name
          </label>
          <input
            className="w-full h-9 px-3 rounded-lg border border-neutral-200 dark:border-[var(--puffle-border)] bg-background text-neutral-900 dark:text-white font-mono text-body placeholder:text-neutral-400 dark:placeholder:text-neutral-600 focus:outline-none focus:border-neutral-400 dark:focus:border-[var(--puffle-border-strong)] focus:ring-0 focus-visible:ring-0 transition-colors disabled:opacity-50"
            disabled={!creating || busy}
            id="skill-slug"
            onChange={(event) => onChange({ ...draft, slug: event.target.value })}
            placeholder="weekly-status-report"
            ref={name}
            required
            value={draft.slug}
          />
        </div>

        {/* Description */}
        <div className="flex flex-col gap-1.5">
          <label className="text-item-title text-puffle" htmlFor="skill-description">
            Description
          </label>
          <div className="relative">
            <textarea
              className="w-full h-[64px] px-3 py-2 rounded-lg border border-neutral-200 dark:border-[var(--puffle-border)] bg-background text-neutral-900 dark:text-white text-body leading-relaxed placeholder:text-neutral-400 dark:placeholder:text-neutral-600 focus:outline-none focus:border-neutral-400 dark:focus:border-[var(--puffle-border-strong)] focus:ring-0 focus-visible:ring-0 transition-colors resize-none disabled:opacity-50"
              disabled={busy}
              id="skill-description"
              maxLength={limits.description}
              onChange={(event) => onChange({ ...draft, description: event.target.value })}
              placeholder="Generate weekly status reports from recent work. Use when asked for updates or progress summaries."
              required
              value={draft.description}
            />
          </div>
        </div>

        {/* SKILL.md Content Editor Block */}
        <div className="flex flex-col gap-1.5">
          <label className="sr-only" htmlFor="skill-markdown">
            SKILL.md content
          </label>
          <div className="rounded-lg border border-neutral-200 dark:border-[var(--puffle-border-subtle)] bg-background overflow-hidden flex flex-col transition-colors focus-within:border-neutral-400 dark:focus-within:border-[var(--puffle-border-strong)] focus-within:ring-0">
            {/* Affordance header */}
            <div className="flex items-center justify-end px-3 py-1.5 border-b border-neutral-200/60 dark:border-[var(--puffle-border-subtle)] bg-muted/40">
              <button
                className="flex items-center gap-1 text-chip text-neutral-500 hover:text-neutral-900 dark:text-neutral-400 dark:hover:text-white transition-colors cursor-pointer select-none py-0.5 px-1.5 rounded hover:bg-muted"
                onClick={() => fileInputRef.current?.click()}
                type="button"
              >
                <PlusIcon className="size-3" />
                <span>Add file</span>
              </button>
            </div>

            {/* Code editor textarea */}
            <div className="relative flex flex-1 min-h-[220px]">
              <textarea
                className="w-full h-full min-h-[220px] p-3 bg-transparent text-neutral-900 dark:text-neutral-200 font-mono text-body leading-relaxed placeholder:text-neutral-400 dark:placeholder:text-neutral-600 focus:outline-none resize-y disabled:opacity-50"
                disabled={busy}
                id="skill-markdown"
                maxLength={limits.markdown}
                onChange={(event) => onChange({ ...draft, markdown: event.target.value })}
                placeholder={"1  Summarize my recent work in three sections: wins, blockers, and next steps. Keep the tone professional but not stiff..."}
                required
                rows={10}
                value={draft.markdown}
              />
            </div>
          </div>
        </div>
      </form>
    </Modal>
  );
}

/**
 * Your org's skills: procedures Puffle loads on demand when a request matches
 * the description. Each one is exposed as a generated virtual SKILL.md while
 * the editable row stays in the tenant's PostgreSQL database.
 */
export function SkillsPane({ skills, limits, canManage, readOnlyReason, onChanged, onStartChat }: SkillsPaneProps) {
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [staleRevision, setStaleRevision] = useState<number | null>(null);
  const [sourceUrl, setSourceUrl] = useState<string | null>(null);
  const [sourceError, setSourceError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  // The skill shown in the side panel. It outlives `panelOpen` so the panel
  // can slide out with its content still in it.
  const [panelSlug, setPanelSlug] = useState<string | null>(null);
  const [panelOpen, setPanelOpen] = useState(false);
  const panelSkill = panelSlug === null ? undefined : skills.find((skill) => skill.slug === panelSlug);
  const importInput = useRef<HTMLInputElement | null>(null);
  const closeDraft = useCallback(() => setDraft(null), []);

  // A skill answers to its name and to what it is for, so both are searched.
  const needle = query.trim().toLowerCase();
  const matches = useMemo(
    () =>
      needle.length === 0
        ? skills
        : skills.filter(
            (skill) =>
              skill.slug.toLowerCase().includes(needle) || skill.description.toLowerCase().includes(needle)
          ),
    [needle, skills]
  );

  const handleError = (cause: unknown) => {
    if (cause instanceof ApiError) {
      if (cause.status === 409 && cause.details?.error === "stale_revision") {
        setStaleRevision((cause.details?.currentRevision as number) ?? null);
        setError("Another editor saved before you. Reload to get the latest version, then re-apply your changes.");
        return;
      }
      setError(cause.message);
    } else {
      setError(String(cause));
    }
  };

  const run = (work: Promise<Skill[]>) => {
    setBusy(true);
    setError(null);
    setStaleRevision(null);
    void work
      .then((next) => {
        onChanged(next);
        setDraft(null);
      })
      .catch(handleError)
      .finally(() => setBusy(false));
  };

  const save = (next: Draft) => {
    if (!canManage) return;
    const slug = next.slug.trim();
    if (next.editing === null && skills.some((skill) => skill.slug === slug)) {
      setError(`A skill named ${slug} already exists. Edit that one, or pick another name.`);
      return;
    }
    const original = next.editing !== null ? skills.find((skill) => skill.slug === next.editing) : undefined;
    // Editing content must preserve an existing skill's availability.
    run(saveSkill({ slug, description: next.description, markdown: next.markdown, enabled: original?.enabled ?? true }, original?.revision ?? 0));
  };

  /**
   * Opens the editor on a SKILL.md somebody already wrote, here or in another
   * agent. It lands in the dialog rather than saving straight away, because a
   * file's name and description are worth reading before the org gets them.
   */
  const importFile = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (file === undefined || !canManage) return;
    if (!isSkillFileName(file.name)) {
      setError("A skill file has to be .md or .txt.");
      return;
    }
    const reader = new FileReader();
    reader.onerror = () => setError(`${file.name} could not be read.`);
    reader.onload = (loaded) => {
      const parsed = parseSkillFile(file.name, String(loaded.target?.result ?? ""));
      if (parsed.markdown.trim().length === 0) {
        setError(`${file.name} has nothing in it.`);
        return;
      }
      setError(null);
      setDraft({ ...parsed, editing: null });
    };
    reader.readAsText(file);
  };

  const removeSkill = (slug: string) => {
    if (!canManage) return;
    const skill = skills.find((s) => s.slug === slug);
    setDeleting(null);
    run(deleteSkill(slug, skill?.revision));
  };

  const toggleEnabled = (skill: Skill) => {
    if (!canManage) return;
    run(setSkillEnabled(skill.slug, !skill.enabled, skill.revision));
  };

  const download = (skill: Skill) => {
    const href = URL.createObjectURL(new Blob([skill.content], { type: "text/markdown;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = href;
    link.download = "SKILL.md";
    document.body.append(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(href), 0);
  };

  return (
    <div className="content" data-testid="skills-page">
      {/* One picker behind the Add menu, so "Upload skill" opens the OS dialog
          on the click itself rather than a step later. */}
      <input
        accept={SKILL_FILE_ACCEPT}
        className="hidden"
        onChange={importFile}
        ref={importInput}
        type="file"
      />

      <PaneTop
        action={
          canManage && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <ActionButton aria-label="Add a skill" data-tour="skills-add" disabled={draft !== null} variant="primary">
                  <PlusIcon /> Add <ChevronDownIcon className="!size-3 opacity-70" />
                </ActionButton>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" sideOffset={6}>
                {onStartChat && <DropdownMenuItem onClick={() => { setSourceUrl(""); setSourceError(null); }}>
                  <PlusIcon /><span>Import from URL</span>
                </DropdownMenuItem>}
                <DropdownMenuItem onClick={() => importInput.current?.click()}>
                  <UploadIcon />
                  <span>Upload skill</span>
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => setDraft(blankDraft())}>
                  <PencilIcon />
                  <span>Create a skill</span>
                </DropdownMenuItem>
                {onStartChat !== undefined && (
                  <DropdownMenuItem onClick={() => onStartChat(SKILL_AUTHORING_PROMPT)}>
                    <ChatIcon />
                    <span>Create with Puffle</span>
                  </DropdownMenuItem>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          )
        }
        subtitle={
          canManage
            ? "Teach Puffle repeatable workflows it should follow for specific kinds of requests."
            : "Your org's skills are shown read-only. Ask an admin or someone with the org:config:manage permission to make changes."
        }
        title="Skills"
        search={skills.length > 0
          ? <SearchBar aria-label="Search skills" onChange={(event) => setQuery(event.target.value)} text="Search" value={query} />
          : undefined}
      />

      {error !== null && (
        <p className="composer-error">
          {error}
          {staleRevision !== null && (
            <>
              {" "}
              <button className="button small" onClick={() => window.location.reload()} type="button">
                Reload
              </button>
            </>
          )}
        </p>
      )}

      {skills.length === 0 ? (
        <div className="empty-box skills-empty" data-tour="skills-empty">
          <span aria-hidden className="skills-empty-icon"><BookIcon /></span>
          <p className="empty-title">No skills yet</p>
          <p className="empty-text">
            {canManage
              ? "Create a playbook for a task your team handles repeatedly, such as following up on a quote or preparing a weekly report."
              : "No skills have been configured for this org."}
          </p>
          {canManage && <button className="button primary" data-tour="skills-create" onClick={() => setDraft(blankDraft())} type="button">Create skill</button>}
        </div>
      ) : matches.length === 0 ? (
        <div className="empty-box skills-empty">
          <span aria-hidden className="skills-empty-icon"><BookIcon /></span>
          <p className="empty-title">No skills match</p>
          <p className="empty-text">No skill here is named or described as &quot;{query.trim()}&quot;.</p>
        </div>
      ) : (
        <div className="card-list">
          {matches.map((skill) => (
            <article className="card relative" key={skill.slug}>
              {/* The whole card opens the skill; the menu sits above this button. */}
              <button
                aria-label={`Open ${skill.slug}`}
                className="absolute inset-0 cursor-pointer rounded-[inherit] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--border-strong)]"
                onClick={() => { setPanelSlug(skill.slug); setPanelOpen(true); }}
                type="button"
              />
              <div className="card-head">
                <span className="card-icon">
                  <BookIcon />
                </span>
                <h2 className="card-name text-item-title text-puffle" data-tour="skill-card" data-tour-label={skill.slug}>{skill.slug}</h2>
                {!skill.enabled && <span className="ml-2 rounded-full bg-chip-fill px-2 py-0.5 text-caption text-puffle-muted">Disabled</span>}
                {canManage && (
                  <div className="card-tools relative z-10 !ml-auto">
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <button
                          aria-label={`Actions for ${skill.slug}`}
                          className="flex size-7 items-center justify-center rounded-md text-puffle-muted hover:text-puffle dark:hover:text-white hover:bg-chip-fill data-[state=open]:bg-muted data-[state=open]:text-puffle transition-colors focus:outline-none cursor-pointer"
                          disabled={busy}
                          type="button"
                        >
                          <EllipsisIcon className="size-4" />
                        </button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end" sideOffset={4}>
                        <DropdownMenuItem
                          aria-label={`Edit ${skill.slug}`}
                          onClick={() =>
                            setDraft({
                              slug: skill.slug,
                              description: skill.description,
                              markdown: skill.markdown,
                              editing: skill.slug
                            })
                          }
                        >
                          <PencilIcon />
                          <span>Edit</span>
                        </DropdownMenuItem>

                        <DropdownMenuItem
                          aria-label={`${skill.enabled ? "Disable" : "Enable"} ${skill.slug}`}
                          onClick={() => toggleEnabled(skill)}
                        >
                          {skill.enabled ? <CircleOffIcon /> : <PlayIcon />}
                          <span>{skill.enabled ? "Disable" : "Enable"}</span>
                        </DropdownMenuItem>

                        <DropdownMenuItem
                          aria-label={`Delete ${skill.slug}`}
                          onClick={() => setDeleting(skill.slug)}
                          variant="destructive"
                        >
                          <TrashIcon />
                          <span>Delete</span>
                        </DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </div>
                )}
              </div>

              {/* Two lines at most, and room for two always, so every card is one height. */}
              <p className="line-clamp-2 min-h-[36px] text-body text-puffle-muted">{skill.description}</p>
            </article>
          ))}
        </div>
      )}

      {panelSkill && (
        <SidePanel open={panelOpen} onOpenChange={setPanelOpen}>
          <SkillPanel
            busy={busy}
            canManage={canManage}
            key={panelSkill.slug}
            onDownload={() => download(panelSkill)}
            onStartChat={onStartChat}
            skill={panelSkill}
          />
        </SidePanel>
      )}

      {sourceUrl !== null && canManage && <Modal title="Import a skill" onClose={() => setSourceUrl(null)}>
        <form className="flex flex-col gap-3" onSubmit={event => {
          event.preventDefault();
          try {
            const url = new URL(sourceUrl.trim());
            if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) throw new Error();
            setSourceUrl(null); onStartChat?.(`Get this skill for me: ${url.href}`);
          } catch { setSourceError("Enter a public HTTPS GitHub repository or Markdown URL without credentials."); }
        }}>
          <label className="field">Repository or Markdown URL
            <input className="field-input" type="url" required maxLength={1000} value={sourceUrl} onChange={event => setSourceUrl(event.target.value)} placeholder="https://github.com/owner/repository" />
          </label>
          <p>Puffle will inspect the skill and guide you through any required connections.</p>
          {sourceError && <p role="alert">{sourceError}</p>}
          <button className="button primary" type="submit">Continue with Puffle</button>
        </form>
      </Modal>}
      {deleting !== null && (
        <ConfirmDialog
          busy={busy}
          confirmLabel="Delete skill"
          onCancel={() => setDeleting(null)}
          onConfirm={() => removeSkill(deleting)}
          title={`Delete ${deleting}?`}
        >
          <p>Puffle will stop using this skill immediately.</p>
          <p>Its previous versions remain in history and can be recovered later.</p>
        </ConfirmDialog>
      )}

      {draft !== null && canManage && (
        <SkillDialog
          busy={busy}
          draft={draft}
          error={error}
          limits={limits}
          onCancel={closeDraft}
          onChange={setDraft}
          onSave={() => save(draft)}
        />
      )}
    </div>
  );
}

/**
 * One skill in the side panel: what it is and where it came from, its setup,
 * and its SKILL.md. Setup opens in the same panel, with a way back here.
 */
function SkillPanel({ skill, canManage, busy, onStartChat, onDownload }: {
  skill: Skill; canManage: boolean; busy: boolean; onStartChat?: (prompt: string) => void; onDownload: () => void;
}) {
  const [view, setView] = useState<"details" | "setup">("details");
  const setup = useSkillSetup(skill.slug, canManage, { enabled: skill.source !== undefined, active: view === "setup" });
  if (view === "setup") {
    return <SkillSetupPanel canManage={canManage} name={skill.slug} onBack={() => setView("details")} onStartChat={onStartChat} state={setup} />;
  }
  const source = skill.source;
  return (
    <>
      <SidePanelHeader description={skill.description} mark={<BookIcon />} title={skill.slug} />
      <SidePanelBody>
        {source && (
          <SidePanelSection
            action={
              <a className={cn(buttonBase, buttonVariants.outline, buttonSizes.sm)} href={source.url} rel="noopener noreferrer" target="_blank">
                View source <ExternalLinkIcon aria-hidden />
              </a>
            }
            title="Source"
          >
            <dl className="grid grid-cols-[120px_minmax(0,1fr)] gap-x-4 gap-y-2.5 rounded-[10px] border border-[var(--border)] px-4 py-3.5">
              <dt className="text-body text-puffle-muted">Type</dt>
              <dd className="text-body text-puffle">{source.kind === "github" ? "Repository skill" : "Imported Markdown skill"}</dd>
              {source.commit && <>
                <dt className="text-body text-puffle-muted">Revision</dt>
                <dd className="font-mono text-body text-puffle">{source.commit.slice(0, 7)}</dd>
              </>}
              {source.kind === "github" && skill.executable !== true && <>
                <dt className="text-body text-puffle-muted">Execution</dt>
                <dd className="text-body text-puffle">Reinstall required for execution</dd>
              </>}
            </dl>
          </SidePanelSection>
        )}
        {source && (
          <SidePanelSection title="Setup">
            <div className="flex items-center justify-between gap-3 rounded-[10px] border border-[var(--border)] px-4 py-3">
              <SkillSetupStatus state={setup} />
              <ActionButton onClick={() => { setView("setup"); void setup.refresh(); }} size="sm">Set up</ActionButton>
            </div>
          </SidePanelSection>
        )}
        <SkillFile busy={busy} onDownload={onDownload} skill={skill} />
      </SidePanelBody>
    </>
  );
}

/** An imported skill is someone else's Markdown, so its images stay links. */
const SKILL_PREVIEW_COMPONENTS = { img: MarkdownImageLink };

/**
 * The generated SKILL.md. It reads as formatted Markdown by default, with the
 * exact file one click away.
 */
function SkillFile({ skill, busy, onDownload }: { skill: Skill; busy: boolean; onDownload: () => void }) {
  const body = useMemo(() => skillFileBody(skill.content), [skill.content]);
  const [view, setView] = useState<"preview" | "raw">("preview");
  const raw = view === "raw" || body === "";
  return (
    <SidePanelSection
      action={
        <>
          {body !== "" && (
            <SegmentedControl
              className="h-8"
              label="Skill file view"
              onChange={setView}
              options={[{ value: "preview", label: "Preview" }, { value: "raw", label: "Raw" }]}
              value={view}
            />
          )}
          <ActionButton aria-label={`Download ${skill.path}`} disabled={busy} onClick={onDownload} size="sm">
            <DownloadIcon aria-hidden /> Download
          </ActionButton>
        </>
      }
      meta={<span className="font-mono">{skill.path}</span>}
      title="Skill file"
    >
      <div className="overflow-hidden rounded-[10px] border border-[var(--border)]">
        {raw
          ? <pre className="skill-file-content">{skill.content}</pre>
          : <MarkdownDocument className="skill-file-preview" components={SKILL_PREVIEW_COMPONENTS}>{body}</MarkdownDocument>}
      </div>
    </SidePanelSection>
  );
}
