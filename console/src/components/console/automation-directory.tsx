"use client";

import { memo, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { BlocksIcon, CheckIcon, PlusIcon } from "@/components/ui/icons";
import { useNearViewport } from "@/lib/use-near-viewport";
import { useSharedTick } from "@/lib/use-shared-tick";
import { cn } from "@/lib/utils";
import { ActionButton } from "@/components/ui/action-button";
import { Modal } from "@/components/ui/modal";
import { EmptyState } from "@/components/ui/empty-state";
import { Hint } from "@/components/ui/hint";
import { OverflowHint } from "@/components/ui/overflow-hint";
import { SearchBar } from "@/components/ui/search-bar";
import { FilterMenu, filterGroup } from "@/components/ui/filter-menu";
import { FieldLabel, MicroText, MutedText, SectionTitle } from "@/components/ui/typography";
import { ConnectorBrand } from "./connector-brand";
import { IntegrationLogo } from "./integration-logo";
import { OFFICIAL_PLUGINS } from "@/lib/official-plugins";
import {
  AUTOMATION_DIRECTORY,
  automationDirectoryCategories,
  searchAutomationDirectory,
  type AutomationDirectoryCategory,
  type AutomationDirectoryChoice,
  type AutomationDirectoryEntry,
  type AutomationDirectoryOption,
} from "@/lib/automation-directory";


/** What an "add" hands the form: the card and which option of each choice won. */
export type DirectoryPicks = Record<string, string>;

/** The plugins page's own name for a slug, so both screens call a service the same thing. */
export function directoryPluginName(slug: string): string {
  return (
    OFFICIAL_PLUGINS.find((plugin) => plugin.slug === slug)?.name ??
    slug.replace(/-api$/, "").replace(/[-_]/g, " ")
  );
}

/** What an option is called whether it is a shipped plugin or just a known service. */
function optionName(option: AutomationDirectoryOption): string {
  return option.plugin ? directoryPluginName(option.plugin) : option.label;
}

function OptionMark({ option }: { option: AutomationDirectoryOption }) {
  return (
    <span className="flex size-8 items-center justify-center rounded-full border border-[#E9E9E9] bg-background shadow-2xs dark:border-border [&>*]:size-[18px] [&>img]:rounded-[4px] [&>img]:object-contain">
      {option.plugin ? (
        <ConnectorBrand integration={option.plugin} name={directoryPluginName(option.plugin)} />
      ) : (
        <IntegrationLogo name={option.label} address={option.address ?? null} />
      )}
    </span>
  );
}

/** How often a choice's mark rotates to the next option. */
// Long enough to read one mark before it turns into the next, and long enough
// that the crossfade between them is most of what the eye sees moving.
const SOURCE_CYCLE_MS = 3600;

/** How long a sentence sits before the classifier is asked to rank the directory against it. */
const MATCH_DEBOUNCE_MS = 450;
/** The match endpoint's own ceiling, so the field cannot describe past it. */
const MAX_MATCH_QUERY_LENGTH = 500;

/** A search this long and wordy reads as a description, not a keyword. */
function looksLikeDescription(query: string): boolean {
  return query.trim().length >= 10 && query.trim().split(/\s+/).filter(Boolean).length >= 3;
}

/** A stable offset per card and choice so the marks never flip in lockstep. */
function cycleOffset(entryId: string, label: string): number {
  const text = `${entryId}:${label}`;
  let hash = 0;
  for (let index = 0; index < text.length; index += 1) {
    hash = (hash * 31 + text.charCodeAt(index)) % 997;
  }
  return hash;
}

/**
 * One mark for a swappable source: the logo rotates through the options every
 * few seconds and clicking it opens the picker, so a person sees the field is
 * theirs to choose before they ever press Add. Every mark on the page turns on
 * the same beat, because twenty of them turning at twenty different moments
 * reads as flicker; which option each one is showing at that beat is still its
 * own. Reduced-motion readers see a still mark instead.
 */
function ChoiceMark({
  choice,
  entry,
  onBrowse,
}: {
  choice: AutomationDirectoryChoice;
  entry: AutomationDirectoryEntry;
  onBrowse: () => void;
}) {
  const offset = cycleOffset(entry.id, choice.label);
  const markRef = useRef<HTMLButtonElement | null>(null);
  // With the catalog near a thousand cards, a mark only turns once it nears the
  // viewport, so off-screen cards stay idle. They all share one observer,
  // because hundreds of them is work the browser repeats on every scroll.
  const nearViewport = useNearViewport(markRef);
  const turning = nearViewport && choice.options.length > 1;
  const tick = useSharedTick(turning, SOURCE_CYCLE_MS);
  const option =
    choice.options[(tick + offset) % choice.options.length] ?? choice.options[0];
  // The one it is leaving stays until the next turn, fading out underneath the
  // one arriving. Without it the old mark simply vanishes and the new one fades
  // into the gap, which is the part that looked like a stutter.
  const leaving = useRef<typeof option | null>(null);
  const shown = useRef(option);
  if (shown.current !== option) {
    leaving.current = shown.current;
    shown.current = option;
  }
  return (
    <Hint label={`${choice.label}: ${choice.options.map(optionName).join(" or ")}`}>
    <button
      ref={markRef}
      aria-label={`${choice.label}: showing ${optionName(option)}. See all ${choice.options.length} options`}
      className="relative flex size-8 cursor-pointer rounded-full outline-offset-2 transition-transform hover:scale-110 focus-visible:outline-foreground"
      onClick={onBrowse}
      type="button"
    >
      {leaving.current !== null && leaving.current !== option && (
        <span
          aria-hidden
          className="absolute inset-0 flex size-8 animate-out fade-out fill-mode-forwards duration-700 ease-out motion-reduce:hidden"
          key={`leaving-${leaving.current.label}`}
        >
          <OptionMark option={leaving.current} />
        </span>
      )}
      <span
        key={option.label}
        className="flex size-8 animate-in fade-in duration-700 ease-out motion-reduce:animate-none"
      >
        <OptionMark option={option} />
      </span>
      <span
        aria-hidden
        className="absolute -bottom-0.5 -right-0.5 flex h-3.5 min-w-3.5 items-center justify-center rounded-full border border-[#E9E9E9] bg-card px-0.5 text-[9px] leading-none font-medium text-[#7A7979] dark:border-border dark:text-muted-foreground"
      >
        {choice.options.length}
      </span>
    </button>
    </Hint>
  );
}

/** The stack shows this many marks before the rest fold into a +N chip. */
const VISIBLE_MARKS = 4;

/**
 * The marks of the services a card leans on, drawn together as one tile so a
 * person reads what an automation touches before they read what it does. A
 * choice's options overlap in their own cluster: any one of them answers.
 * Past the visible cap the rest fold into a +N chip instead of crowding the
 * card; clicking it opens the same picker a mark would.
 */
function SourceMarks({
  entry,
  onBrowse,
}: {
  entry: AutomationDirectoryEntry;
  onBrowse: () => void;
}) {
  const uses = [
    entry.plugins.map(directoryPluginName).join(", "),
    ...(entry.choices ?? []).map(
      (choice) =>
        `${choice.label}: ${choice.options.map(optionName).join(" or ")}`,
    ),
  ]
    .filter((part) => part.length > 0)
    .join("; ");
  const marks: { key: string; choice?: AutomationDirectoryChoice; plugin?: string }[] = [
    ...entry.plugins.map((slug) => ({ key: `p:${slug}`, plugin: slug })),
    ...(entry.choices ?? []).map((choice) => ({ key: `c:${choice.label}`, choice })),
  ];
  const shown = marks.slice(0, VISIBLE_MARKS);
  const overflow = marks.length - shown.length;
  return (
    <span
      aria-label={`Uses ${uses}`}
      className="flex shrink-0 items-center self-start"
      role="img"
    >
      {shown.map((mark, index) => (
        <span
          key={mark.key}
          className={cn("flex", index > 0 && "-ml-1.5")}
          style={{ zIndex: shown.length - index + 1 }}
        >
          {mark.choice ? (
            <ChoiceMark choice={mark.choice} entry={entry} onBrowse={onBrowse} />
          ) : (
            <span className="flex size-8 items-center justify-center rounded-full border border-[#E9E9E9] bg-background shadow-2xs ring-2 ring-card dark:border-border dark:ring-card [&>span]:size-[18px]">
              <ConnectorBrand integration={mark.plugin!} name={directoryPluginName(mark.plugin!)} />
            </span>
          )}
        </span>
      ))}
      {overflow > 0 && (
        <button
          aria-label={`${overflow} more sources. See all options`}
          className="-ml-1.5 flex size-8 cursor-pointer items-center justify-center rounded-full border border-[#E9E9E9] bg-muted/60 text-chip text-[#7A7979] outline-offset-2 transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-foreground dark:border-border dark:text-muted-foreground"
          onClick={onBrowse}
          type="button"
        >
          +{overflow}
        </button>
      )}
    </span>
  );
}


/**
 * One card. Memoized, and given handlers that take the entry rather than
 * closing over it, so typing in the search box re-renders the cards whose
 * place in the list changed and leaves the rest alone.
 */
const DirectoryCard = memo(function DirectoryCard({
  entry,
  onAdd,
  onBrowseOptions,
  showCategory = false,
}: {
  entry: AutomationDirectoryEntry;
  onAdd: (entry: AutomationDirectoryEntry) => void;
  onBrowseOptions: (entry: AutomationDirectoryEntry) => void;
  showCategory?: boolean;
}) {
  return (
    <li className="flex">
      {/* The card identity and source marks share the top row; the summary
          below gets the whole width. */}
      <div className="group flex w-full flex-col rounded-[10px] border border-[#E9E9E9] bg-card p-4 shadow-2xs transition-colors hover:border-[#D4D4D4] hover:bg-muted/30 hover:shadow-xs dark:border-[var(--puffle-border-subtle)] dark:shadow-[var(--puffle-tile-shadow)] dark:hover:border-[var(--puffle-border-strong)]">
        <div className="flex min-w-0 items-start justify-between gap-3">
          <div className="min-w-0">
            {showCategory && (
              <span
                className="mb-0.5 block text-chip capitalize text-muted-foreground"
                data-testid="directory-card-category"
              >
                {entry.category}
              </span>
            )}
            <FieldLabel as="h3">{entry.name}</FieldLabel>
            <MutedText className="mt-0.5">{entry.cadence}</MutedText>
          </div>
          <SourceMarks entry={entry} onBrowse={() => onBrowseOptions(entry)} />
        </div>
        {/* Takes the room that is left, so the button below it sits on the
            floor of the card whatever the summary's length. */}
        <span className="mt-3 flex-1">
          <OverflowHint className="line-clamp-3" label={entry.summary}>
            <MutedText className="leading-relaxed">{entry.summary}</MutedText>
          </OverflowHint>
        </span>
        <div className="mt-3 flex items-center justify-end">
          <ActionButton
            aria-label={`Add ${entry.name}`}
            className="shrink-0"
            size="chip"
            variant="chip"
            onClick={() => onAdd(entry)}
          >
            <PlusIcon /> Add
          </ActionButton>
        </div>
      </div>
    </li>
  );
});

/**
 * The grid before its cards are in it. The directory is nearly a thousand
 * cards and drawing them costs a moment: this is what that moment looks like,
 * rather than the page waiting to appear at all.
 */
function DirectoryCardsWaiting() {
  return (
    <ul
      aria-busy
      aria-label="Loading the directory"
      className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,19rem),1fr))] gap-3"
    >
      {Array.from({ length: 6 }, (_, card) => (
        <li key={card}>
          <div className="flex w-full gap-3.5 rounded-[10px] border border-[#E9E9E9] bg-card p-4 shadow-2xs dark:border-[var(--puffle-border-subtle)] dark:shadow-[var(--puffle-tile-shadow)]">
            <span className="size-8 shrink-0 animate-pulse rounded-full bg-tray" />
            <div className="flex min-w-0 flex-1 flex-col gap-2">
              <span
                className="h-3 w-[45%] animate-pulse rounded-full bg-tray"
                style={{ animationDelay: `${card * 90}ms` }}
              />
              <span className="h-2.5 w-[30%] animate-pulse rounded-full bg-muted dark:bg-muted/70" />
              <span className="mt-1 h-2.5 w-full animate-pulse rounded-full bg-muted dark:bg-muted/70" />
              <span className="h-2.5 w-[70%] animate-pulse rounded-full bg-muted dark:bg-muted/70" />
            </div>
          </div>
        </li>
      ))}
    </ul>
  );
}
/**
 * The picker a card with choices opens: one option per source, picked before
 * the form opens so the automation knows which services to read.
 */
function SourcePicker({
  entry,
  onCancel,
  onPick,
}: {
  entry: AutomationDirectoryEntry;
  onCancel: () => void;
  onPick: (picks: DirectoryPicks) => void;
}) {
  const [picks, setPicks] = useState<DirectoryPicks>(() =>
    Object.fromEntries(
      (entry.choices ?? []).map((choice) => [choice.label, choice.options[0]?.label ?? ""]),
    ),
  );
  const choices = entry.choices ?? [];
  return (
    <Modal
      className="sm:max-w-md"
      description="Pick what this agent reads from. You can change it in the form afterwards."
      layout="stack"
      onClose={onCancel}
      title={entry.name}
    >
        <div className="mt-2 flex flex-col gap-4">
          {choices.map((choice: AutomationDirectoryChoice) => (
            <fieldset key={choice.label}>
              <FieldLabel as="legend" className="capitalize">
                {choice.label}
              </FieldLabel>
              <div className="mt-2 flex flex-wrap gap-2">
                {choice.options.map((option) => {
                  const selected = picks[choice.label] === option.label;
                  return (
                    <button
                      key={option.label}
                      aria-pressed={selected}
                      className={cn(
                        "flex items-center gap-2 rounded-[8px] border px-3 py-2 text-body transition-colors",
                        selected
                          ? "border-foreground/60 bg-muted/60 font-medium text-foreground"
                          : "border-[#E9E9E9] bg-card text-[#7A7979] hover:text-foreground dark:border-border dark:text-muted-foreground",
                      )}
                      onClick={() =>
                        setPicks((current) => ({ ...current, [choice.label]: option.label }))
                      }
                      type="button"
                    >
                      <span className="flex size-5 items-center justify-center [&>span]:size-5">
                        {option.plugin ? (
                          <ConnectorBrand
                            integration={option.plugin}
                            name={directoryPluginName(option.plugin)}
                          />
                        ) : (
                          <IntegrationLogo name={option.label} address={option.address ?? null} />
                        )}
                      </span>
                      {optionName(option)}
                      {selected && <CheckIcon className="size-3.5" />}
                    </button>
                  );
                })}
              </div>
            </fieldset>
          ))}
        </div>
        <div className="mt-4 flex justify-end gap-2">
          <ActionButton variant="outline" onClick={onCancel}>
            Cancel
          </ActionButton>
          <ActionButton variant="primary" onClick={() => onPick(picks)}>
            <PlusIcon /> Add agent
          </ActionButton>
        </div>
    </Modal>
  );
}

/**
 * The automations Puffle ships, ready to add: a directory of agents, each with
 * its own standing instructions and trigger. Adding one opens the ordinary new
 * automation form with the card's sources picked, so nothing is created until
 * the person choosing it says where it should go.
 */
export function AutomationDirectory({
  onAdd,
}: {
  onAdd: (entry: AutomationDirectoryEntry, picks: DirectoryPicks) => void;
}) {
  const [search, setSearch] = useState("");
  const [category, setCategory] = useState<AutomationDirectoryCategory | "all">("all");
  const [picking, setPicking] = useState<AutomationDirectoryEntry | null>(null);
  const [ranked, setRanked] = useState<{ query: string; ids: string[] } | null>(null);
  const [matching, setMatching] = useState(false);
  const matchSeq = useRef(0);
  const categories = useMemo(() => automationDirectoryCategories(), []);
  const entryById = useMemo(
    () => new Map(AUTOMATION_DIRECTORY.map((entry) => [entry.id, entry])),
    [],
  );

  useEffect(() => {
    const query = search.trim();
    if (!looksLikeDescription(query)) {
      setRanked(null);
      setMatching(false);
      return;
    }
    const seq = (matchSeq.current += 1);
    const timer = setTimeout(async () => {
      setMatching(true);
      try {
        const response = await fetch("/api/agents/directory-match", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ query }),
        });
        const payload = (await response.json().catch(() => null)) as
          | { ids?: unknown }
          | null;
        if (matchSeq.current !== seq) return;
        const ids =
          response.ok && payload && Array.isArray(payload.ids)
            ? payload.ids.filter(
                (id): id is string =>
                  typeof id === "string" && entryById.has(id),
              )
            : [];
        setRanked(ids.length > 0 ? { query, ids } : null);
      } catch {
        if (matchSeq.current === seq) setRanked(null);
      } finally {
        if (matchSeq.current === seq) setMatching(false);
      }
    }, MATCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [search, entryById]);
  const counts = useMemo(() => {
    const byCategory = new Map<string, number>();
    for (const entry of AUTOMATION_DIRECTORY) {
      byCategory.set(entry.category, (byCategory.get(entry.category) ?? 0) + 1);
    }
    return byCategory;
  }, []);
  // The box keeps up with the typing; the grid, which is the expensive part,
  // catches up a beat later instead of being rebuilt on every keystroke.
  const searched = useDeferredValue(search);
  const visible = useMemo(() => {
    const rankedActive = ranked !== null && ranked.query === searched.trim();
    const ordered = rankedActive
      ? ranked.ids
          .map((id) => entryById.get(id))
          .filter(
            (entry): entry is AutomationDirectoryEntry => entry !== undefined,
          )
      : searchAutomationDirectory(searched);
    return ordered.filter(
      (entry) => category === "all" || entry.category === category,
    );
  }, [searched, category, ranked, entryById]);

  /** How many of a category are shown before it says how many more there are. */
  const PER_CATEGORY = 6;
  /**
   * With nothing searched and nothing filtered, the directory reads as its
   * categories: six from each, and the way into the rest of that one. A search
   * or a chosen category is a question about the whole directory, so those
   * answer with one list instead.
   */
  const sections = useMemo(() => {
    if (searched.trim().length > 0 || category !== "all") return null;
    return categories
      .map((name) => ({
        name,
        entries: AUTOMATION_DIRECTORY.filter((entry) => entry.category === name),
      }))
      .filter((section) => section.entries.length > 0);
  }, [searched, category, categories]);

  /**
   * Whether the cards have had their turn to render. The first paint is the
   * page itself and the shape of the grid; the cards, which are many, come in
   * the frame after it. Pressing Directory then opens the page at once instead
   * of holding the click while a thousand of them are drawn.
   */
  /**
   * The sections asked to show everything they have. Opening one keeps the
   * page as it is, so the rest of the directory stays where it was and the
   * filter still says all of it is on screen.
   */
  const [opened, setOpened] = useState<readonly string[]>([]);
  const [cardsReady, setCardsReady] = useState(false);
  useEffect(() => {
    const frame = requestAnimationFrame(() => setCardsReady(true));
    return () => cancelAnimationFrame(frame);
  }, []);

  // Kept the same between renders, so the memoized cards are not handed a new
  // function on every keystroke and re-rendered for it.
  const addEntry = useCallback(
    (entry: AutomationDirectoryEntry) => {
      if ((entry.choices ?? []).length > 0) setPicking(entry);
      else onAdd(entry, {});
    },
    [onAdd],
  );

  return (
    <section aria-label="Agents directory" className="flex-1">
      {/* Search takes the width, and the categories are one menu at the end of
          the row: there are too many of them to stand in a column of their own
          beside the cards. */}
      <div className="mb-5 flex flex-wrap items-center gap-3">
        <div className="min-w-56 flex-1">
          <SearchBar
            aria-label="Search the agents directory"
            maxLength={MAX_MATCH_QUERY_LENGTH}
            onChange={(event) => setSearch(event.target.value)}
            text="Search"
            type="search"
            value={search}
          />
        </div>
        {categories.length > 1 && (
          <FilterMenu
            groups={[filterGroup<AutomationDirectoryCategory | "all">({
              label: "Category",
              options: [
                { value: "all", label: "All categories", count: AUTOMATION_DIRECTORY.length },
                ...categories.map((item) => ({ value: item, label: `${item.charAt(0).toUpperCase()}${item.slice(1)}`, count: counts.get(item) ?? 0 })),
              ],
              value: category,
              onValueChange: setCategory,
              defaultValue: "all",
            })]}
            label="Filter by category"
          />
        )}
      </div>
      <div>
        <div className="min-w-0">
          {!cardsReady ? (
            <DirectoryCardsWaiting />
          ) : visible.length === 0 ? (
            <EmptyState
              description="Try a different search, or build it yourself with a new agent."
              icon={<BlocksIcon />}
              title="Nothing in the directory matches"
            />
          ) : sections !== null ? (
            <div className="flex flex-col gap-8">
              {sections.map((section) => (
                // A section off screen is not laid out or painted at all until
                // it comes near, which is what keeps a page of this many cards
                // smooth under the finger. The size hint stops the scrollbar
                // jumping as each one is measured for the first time.
                <section
                  aria-labelledby={`directory-${section.name}`}
                  className="[content-visibility:auto] [contain-intrinsic-size:auto_420px]"
                  key={section.name}
                >
                  <SectionTitle as="h3" className="mb-2 capitalize" id={`directory-${section.name}`}>
                    {section.name}
                    {/* The dot separates them, so one space either side of it
                        is all the room it needs. */}
                    <MicroText as="span" className="font-normal">{` · ${section.entries.length}`}</MicroText>
                  </SectionTitle>
                  <ul className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,19rem),1fr))] gap-3">
                    {(opened.includes(section.name)
                      ? section.entries
                      : section.entries.slice(0, PER_CATEGORY)
                    ).map((entry) => (
                      <DirectoryCard
                        key={entry.id}
                        entry={entry}
                        onAdd={addEntry}
                        onBrowseOptions={setPicking}
                      />
                    ))}
                  </ul>
                  {section.entries.length > PER_CATEGORY && (
                    <ActionButton
                      className="mt-2 px-0"
                      onClick={() =>
                        setOpened((current) =>
                          current.includes(section.name)
                            ? current.filter((name) => name !== section.name)
                            : [...current, section.name],
                        )
                      }
                      size="sm"
                      variant="text"
                    >
                      {opened.includes(section.name)
                        ? "Show fewer"
                        : `Show all ${section.entries.length}`}
                    </ActionButton>
                  )}
                </section>
              ))}
            </div>
          ) : (
            <>
              {category !== "all" && (
                <SectionTitle as="h3" className="mb-2 capitalize">
                  {category}
                  <MicroText as="span" className="font-normal">{` · ${visible.length}`}</MicroText>
                </SectionTitle>
              )}
            <ul className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,19rem),1fr))] gap-3">
              {visible.map((entry) => (
                <DirectoryCard
                  key={entry.id}
                  entry={entry}
                  onAdd={addEntry}
                  onBrowseOptions={setPicking}
                  showCategory={searched.trim().length > 0 && category === "all"}
                />
              ))}
            </ul>
            </>
          )}
          {/* Only when there is something to say: the matches for a search,
              or how much of the directory is being shown. The whole catalog
              needs no sentence under it. */}
          {ranked !== null && ranked.query === searched.trim() ? (
            <MutedText className="mt-6">
              {`Found ${visible.length} of ${AUTOMATION_DIRECTORY.length} for "${ranked.query}".`}
            </MutedText>
          ) : matching ? (
            <MutedText className="mt-6">Finding the best matches...</MutedText>
          ) : sections === null && visible.length !== AUTOMATION_DIRECTORY.length ? (
            <MutedText className="mt-6">
              {`Showing ${visible.length} of ${AUTOMATION_DIRECTORY.length}.`}
            </MutedText>
          ) : null}
        </div>
      </div>
      {picking && (
        <SourcePicker
          entry={picking}
          onCancel={() => setPicking(null)}
          onPick={(picks) => {
            const entry = picking;
            setPicking(null);
            onAdd(entry, picks);
          }}
        />
      )}
    </section>
  );
}
