"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { CheckIcon, ChevronLeftIcon, ChevronRightIcon, CircleAlertIcon, LoaderIcon, PencilIcon, XIcon } from "@/components/ui/icons";
import type { TranscriptAnswer as InputResponse, TranscriptToolPart as EveDynamicToolPart } from "@/lib/transcript-message";
import { ActionButton } from "@/components/ui/action-button";
import { IconButton } from "@/components/ui/icon-button";
import { Input } from "@/components/ui/input";
import { describeInputResponse, sanitizedInputRequest } from "@/lib/clarifying-questions";
import { cn } from "@/lib/utils";
import { CHAT_CARD_ROW, CHAT_CARD_SURFACE, ChatCardFooter } from "./chat-card";

type QuestionAnswer = Pick<InputResponse, "optionId" | "text">;

type QuestionDeck = {
  /** Whether each question in the deck has an answer, in order. */
  readonly answered: readonly boolean[];
  readonly current: number;
  readonly total: number;
  /** The forward button: sends from the last question or once every question has an answer, otherwise moves on. */
  readonly onNext: () => void;
  /** A chosen option. With `advance` (Enter) it also moves on, or submits where the forward button would and the option was already chosen. */
  readonly onPick: (optionId: string, advance: boolean) => void;
  /** Moves between questions without sending. */
  readonly onStep: (offset: 1 | -1) => void;
};

const LARGE_OPTION_THRESHOLD = 24;
const VISIBLE_OPTION_LIMIT = 50;
/** Past this many options the list scrolls instead of growing the card. */
const SCROLL_OPTION_THRESHOLD = 5;
/** Five 32px rows plus the four 2px gaps between them, so the list ends cleanly between rows. */
const OPTION_LIST_MAX_HEIGHT = SCROLL_OPTION_THRESHOLD * 32 + (SCROLL_OPTION_THRESHOLD - 1) * 2;
/** One line of the answer field: the 18px `text-body` line plus 3px padding above and below. */
const ANSWER_FIELD_HEIGHT = 24;
const ANSWER_FIELD_MAX_HEIGHT = 144;

/** A bordered choice row, used by the chat form fields. */
export const ROW = "flex min-h-[42px] w-full items-center rounded-[8px] border px-3 transition-colors";
export const ROW_IDLE = "border-border";
export const ROW_CHOSEN = "border-primary-700 bg-primary-700/10";
/** A borderless row of the card, tinted on hover and on keyboard focus. */
const OPTION_ROW = "-mx-2 flex min-h-8 items-center gap-2.5 rounded-[8px] px-2 transition-colors hover:bg-[var(--hover)]";

function inputRequest(part: EveDynamicToolPart) {
  const request = part.toolMetadata?.eve?.inputRequest;
  return request?.kind === "question" ? sanitizedInputRequest(request) : undefined;
}

type QuestionRequest = NonNullable<ReturnType<typeof inputRequest>>;

function hasAnswer(answer: QuestionAnswer | undefined): boolean {
  return answer?.optionId !== undefined || Boolean(answer?.text?.trim());
}

/** Whether the caret sits at one end of a text field with nothing selected. */
function caretAt(field: HTMLInputElement | HTMLTextAreaElement, edge: "start" | "end"): boolean {
  if (field.selectionStart !== field.selectionEnd) return false;
  return field.selectionStart === (edge === "start" ? 0 : field.value.length);
}

/**
 * A parked turn can request several answers in one batch. Keep the questions
 * distinct for Eve, but present them as one focused, keyboard-navigable deck
 * instead of piling several large cards into the chat.
 */
export function ClarifyingQuestionDeck({
  answered,
  disabled,
  isCollapsed,
  onCollapse,
  onExpand,
  onRespond,
  parts,
  sending
}: {
  readonly answered: ReadonlyMap<string, InputResponse>;
  readonly disabled?: boolean;
  readonly isCollapsed?: boolean;
  readonly onCollapse?: () => void;
  readonly onExpand?: () => void;
  readonly onRespond: (responses: readonly InputResponse[]) => Promise<void>;
  readonly parts: readonly EveDynamicToolPart[];
  readonly sending?: readonly EveDynamicToolPart[];
}) {
  const questions = useMemo(
    () => parts.filter((part) => inputRequest(part) !== undefined),
    [parts]
  );
  const [activeRequestId, setActiveRequestId] = useState<string | null>(null);
  const [answers, setAnswers] = useState<ReadonlyMap<string, QuestionAnswer>>(() => new Map());
  const [submitted, setSubmitted] = useState(false);
  const [submissionError, setSubmissionError] = useState<string | null>(null);
  const submittingRef = useRef(false);
  const activeIndex = Math.max(0, questions.findIndex((part) => inputRequest(part)?.requestId === activeRequestId));
  const activePart = questions[activeIndex];
  const activeRequest = activePart === undefined ? undefined : inputRequest(activePart);
  const answeredIn = (current: ReadonlyMap<string, QuestionAnswer>) => questions.map((part) => {
    const request = inputRequest(part);
    return request !== undefined && hasAnswer(current.get(request.requestId));
  });

  useEffect(() => {
    if (activeRequestId !== null && questions.some((part) => inputRequest(part)?.requestId === activeRequestId)) return;
    setActiveRequestId(inputRequest(questions[0])?.requestId ?? null);
  }, [activeRequestId, questions]);

  if (activePart === undefined || activeRequest === undefined) return null;

  const goTo = (index: number) => setActiveRequestId(inputRequest(questions[index])?.requestId ?? null);
  const step = (offset: 1 | -1) => goTo(Math.min(questions.length - 1, Math.max(0, activeIndex + offset)));
  const answer = (next: QuestionAnswer) => {
    setAnswers((current) => new Map(current).set(activeRequest.requestId, next));
  };
  /** The last question, or a deck with every answer in, sends; a skipped question goes out unanswered. */
  const sendsFrom = (current: ReadonlyMap<string, QuestionAnswer>) => activeIndex === questions.length - 1 || answeredIn(current).every(Boolean);
  const next = (current = answers) => {
    if (sendsFrom(current)) void submit(current);
    else goTo(activeIndex + 1);
  };
  /** A pick never sends by itself: Submit, or a second Enter on the chosen option, sends. */
  const pick = (optionId: string, advance: boolean) => {
    const previous = answers.get(activeRequest.requestId);
    const current = new Map(answers).set(activeRequest.requestId, { optionId });
    setAnswers(current);
    if (!advance) return;
    if (!sendsFrom(current)) goTo(activeIndex + 1);
    else if (previous?.optionId === optionId) void submit(current);
  };
  const submit = async (current: ReadonlyMap<string, QuestionAnswer>) => {
    if (submittingRef.current) return;
    submittingRef.current = true;
    setSubmitted(true);
    setSubmissionError(null);
    const responses = questions.flatMap((part): InputResponse[] => {
      const request = inputRequest(part);
      if (request === undefined) return [];
      const answer = current.get(request.requestId);
      return answer === undefined ? [{ requestId: request.requestId }] : [{ requestId: request.requestId, ...answer, ...(answer.text === undefined ? {} : { text: answer.text.trim() }) }];
    });
    try {
      await onRespond(responses);
    } catch (cause: unknown) {
      setSubmitted(false);
      setSubmissionError(cause instanceof Error ? cause.message : "Could not send your answers.");
    } finally {
      submittingRef.current = false;
    }
  };

  if (submitted || (sending?.length ?? 0) > 0) return null;

  return (
    <ClarifyingQuestion
      answered={answered.get(activeRequest.requestId)}
      deck={{
        answered: answeredIn(answers),
        current: activeIndex + 1,
        onNext: () => next(),
        onPick: pick,
        onStep: step,
        total: questions.length
      }}
      disabled={disabled || submitted}
      draft={answers.get(activeRequest.requestId)}
      error={submissionError}
      isCollapsed={isCollapsed}
      onCollapse={onCollapse}
      onDraftChange={answer}
      onExpand={onExpand}
      onRespond={onRespond}
      part={activePart}
      sending={sending?.some((part) => inputRequest(part)?.requestId === activeRequest.requestId)}
    />
  );
}

type ClarifyingQuestionProps = {
  /** The answer this browser already sent, while eve's resolution is still on its way. */
  readonly answered?: InputResponse;
  /** A focused, multi-question deck keeps each answer distinct until submit. */
  readonly deck?: QuestionDeck;
  readonly disabled?: boolean;
  readonly draft?: QuestionAnswer;
  readonly error?: string | null;
  readonly onDraftChange?: (answer: QuestionAnswer) => void;
  /** Whether `answered` is still on its way to eve, when the chat sent it rather than this card. */
  readonly sending?: boolean;
  readonly part: EveDynamicToolPart;
  readonly onRespond: (responses: readonly InputResponse[]) => Promise<void>;
  readonly isCollapsed?: boolean;
  readonly onCollapse?: () => void;
  readonly onExpand?: () => void;
};

export function ClarifyingQuestion(props: ClarifyingQuestionProps) {
  const request = inputRequest(props.part);
  if (request === undefined) return null;
  // Keyed by request so the highlight, filter and focus start fresh on every
  // question instead of carrying over from the one before it.
  return <QuestionCard {...props} key={request.requestId} request={request} />;
}

function QuestionCard({
  answered,
  deck,
  disabled,
  draft,
  error: externalError,
  onDraftChange,
  request,
  onRespond,
  sending: delivering = false,
  isCollapsed: controlledCollapsed,
  onCollapse,
  onExpand
}: ClarifyingQuestionProps & { readonly request: QuestionRequest }) {
  const options = request.options ?? [];
  const canUseFreeform = request.allowFreeform === true || options.length === 0;
  const drafting = deck !== undefined;
  const settled = !drafting && answered !== undefined;
  const [text, setText] = useState("");
  const [sending, setSending] = useState<QuestionAnswer | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selectedIndex, setSelectedIndex] = useState(() => {
    const chosenId = (drafting ? draft : answered)?.optionId;
    const chosenIndex = options.findIndex((option) => option.id === chosenId);
    if (chosenIndex >= 0) return chosenIndex;
    return draft?.text ? options.length : 0;
  });
  const [optionFilter, setOptionFilter] = useState("");
  const [submitted, setSubmitted] = useState(false);
  const [internalCollapsed, setInternalCollapsed] = useState(false);
  const sectionRef = useRef<HTMLElement>(null);
  const filterRef = useRef<HTMLInputElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const isCollapsed = controlledCollapsed ?? internalCollapsed;
  const busy = sending !== null || delivering;
  const chosen = drafting ? draft : sending ?? answered;
  const chosenLabel = chosen === undefined ? undefined : describeInputResponse(options, chosen);
  const locked = disabled || busy || settled || submitted;
  const hidden = submitted || delivering || settled;
  const chosenOptionId = chosen?.optionId;
  const answerText = drafting ? draft?.text ?? "" : text;
  /** The forward button fills once there is an answer to carry. */
  const answerReady = chosenOptionId !== undefined || answerText.trim().length > 0;
  /** Whether a deck's forward button sends: from the last question, or once every question has an answer. */
  const sends = deck !== undefined && (deck.current === deck.total || deck.answered.every(Boolean));
  const forward = deck === undefined
    ? { label: "Submit", name: "Submit answer" }
    : sends
      ? { label: "Submit", name: "Submit answers" }
      : answerReady
        ? { label: "Next", name: "Next question" }
        : { label: "Skip", name: "Skip question" };

  const handleCollapse = useCallback(() => {
    onCollapse?.();
    if (controlledCollapsed === undefined) setInternalCollapsed(true);
  }, [controlledCollapsed, onCollapse]);

  const handleExpand = useCallback(() => {
    onExpand?.();
    if (controlledCollapsed === undefined) setInternalCollapsed(false);
  }, [controlledCollapsed, onExpand]);

  const hasLargeOptionSet = options.length > LARGE_OPTION_THRESHOLD;
  const scrollsOptions = options.length > SCROLL_OPTION_THRESHOLD;
  const matchingOptionEntries = useMemo(() => {
    const query = optionFilter.trim().toLocaleLowerCase();
    return options.flatMap((option, index) => (
      query.length === 0 || option.label.toLocaleLowerCase().includes(query)
        ? [{ index, option }]
        : []
    ));
  }, [optionFilter, options]);
  const visibleOptionEntries = useMemo(
    () => matchingOptionEntries.slice(0, VISIBLE_OPTION_LIMIT),
    [matchingOptionEntries]
  );

  const respond = async (answer: QuestionAnswer): Promise<void> => {
    if (locked) return;
    setSending(answer);
    setError(null);
    setSubmitted(true);
    try {
      await onRespond([{ requestId: request.requestId, ...answer }]);
    } catch (cause: unknown) {
      setSubmitted(false);
      setError(cause instanceof Error ? cause.message : "Could not send your answer.");
    } finally {
      setSending(null);
    }
  };

  const submit = (): void => {
    const answer = text.trim();
    if (answer.length > 0) {
      void respond({ text: answer });
    } else if (selectedIndex >= 0 && selectedIndex < options.length) {
      void respond({ optionId: options[selectedIndex].id });
    } else {
      handleCollapse();
    }
  };

  /** A deck keeps every typed draft, and its forward button sends once nothing is left unanswered. */
  const advance = (): void => {
    if (deck === undefined) submit();
    else deck.onNext();
  };

  /** A chosen option: a lone question sends it, a deck keeps it until Submit. */
  const pick = (optionId: string, thenAdvance: boolean): void => {
    if (locked) return;
    if (deck === undefined) void respond({ optionId });
    else deck.onPick(optionId, thenAdvance);
  };

  /** Moves real focus to a stop: an option button, or the answer field (index `options.length`). */
  const focusStop = (index: number): void => {
    if (index === options.length) {
      const field = inputRef.current;
      if (field === null) return;
      field.focus();
      field.setSelectionRange(field.value.length, field.value.length);
      return;
    }
    sectionRef.current?.querySelector<HTMLElement>(`[data-option-index="${index}"]`)?.focus();
  };

  /** Moves the highlight one stop, and real focus with it unless the person is typing in the filter. */
  const moveSelection = (direction: 1 | -1, moveFocus: boolean): void => {
    const stops = [
      ...visibleOptionEntries.map((entry) => entry.index),
      ...(canUseFreeform ? [options.length] : [])
    ];
    if (stops.length === 0) return;
    const position = stops.indexOf(selectedIndex);
    const next = position === -1
      ? stops[direction === 1 ? 0 : stops.length - 1]
      : stops[(position + direction + stops.length) % stops.length];
    setSelectedIndex(next);
    if (moveFocus) focusStop(next);
    else sectionRef.current?.querySelector(`[data-option-index="${next}"]`)?.scrollIntoView({ block: "nearest" });
  };

  /**
   * One window listener drives the card, so the keys work whether focus is on
   * an option, in the answer field, or nowhere at all. A key pressed anywhere
   * else on the page belongs to whatever has focus there and is left alone.
   */
  const handleKey = (event: KeyboardEvent): void => {
    if (event.defaultPrevented || event.isComposing || locked || isCollapsed || hidden) return;
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const section = sectionRef.current;
    const target = event.target;
    if (section === null || !(target instanceof HTMLElement)) return;
    const onPage = target === document.body || target === document.documentElement;
    if (!onPage && !section.contains(target)) return;
    const field = target === inputRef.current ? inputRef.current : null;
    const filter = target === filterRef.current ? filterRef.current : null;
    const onOption = target.dataset.optionIndex !== undefined;

    switch (event.key) {
      case "ArrowLeft":
      case "ArrowRight": {
        if (deck === undefined || filter !== null) return;
        if (field !== null && !caretAt(field, event.key === "ArrowLeft" ? "start" : "end")) return;
        event.preventDefault();
        deck.onStep(event.key === "ArrowLeft" ? -1 : 1);
        return;
      }
      case "ArrowUp":
      case "ArrowDown": {
        if (options.length === 0) return;
        // An empty answer field always passes the keys on; a typed answer
        // keeps them for moving the caret until it reaches the edge.
        if (field !== null && !caretAt(field, event.key === "ArrowUp" ? "start" : "end")) return;
        event.preventDefault();
        moveSelection(event.key === "ArrowDown" ? 1 : -1, filter === null);
        return;
      }
      case "Escape": {
        event.preventDefault();
        if (filter !== null && filter.value.length > 0) setOptionFilter("");
        else handleCollapse();
        return;
      }
      case "Enter": {
        // Enter on a footer button keeps its own meaning, and the answer field
        // handles its own Enter.
        if (event.shiftKey || !(onPage || target === section || onOption || filter !== null)) return;
        // A focused option is the one Enter answers with, even when the
        // pointer has since highlighted another.
        const index = onOption ? Number(target.dataset.optionIndex) : selectedIndex;
        if (index < 0 || index >= options.length) return;
        event.preventDefault();
        setSelectedIndex(index);
        pick(options[index].id, true);
        return;
      }
      default: {
        if (field !== null || filter !== null || !/^[1-9]$/.test(event.key)) return;
        // The number shown on an option is its shortcut, filtered or not.
        const entry = visibleOptionEntries.find((candidate) => candidate.index === Number(event.key) - 1);
        if (entry === undefined) return;
        event.preventDefault();
        setSelectedIndex(entry.index);
        pick(entry.option.id, false);
      }
    }
  };

  // Reattached after every render so the listener always sees this render's state.
  useLayoutEffect(() => {
    window.addEventListener("keydown", handleKey);
    return () => window.removeEventListener("keydown", handleKey);
  });

  // The card takes focus the moment it opens, even while it waits for the turn
  // to finish, so focus never sits on the page in between. A control the person
  // is using elsewhere keeps its focus; the composer this card replaces is
  // hidden in the same commit, so it never counts.
  useEffect(() => {
    const section = sectionRef.current;
    if (section === null) return;
    const active = document.activeElement;
    const usingElsewhere = active instanceof HTMLElement && active !== document.body && !section.contains(active)
      && (typeof active.checkVisibility !== "function" || active.checkVisibility());
    if (usingElsewhere) return;
    if (locked) section.focus({ preventScroll: true });
    else focusStop(selectedIndex);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hidden, isCollapsed]);

  // Once the card can be used, focus moves from the card onto its highlighted
  // choice. Focus the person put somewhere else stays where they put it.
  useEffect(() => {
    if (locked || sectionRef.current === null || document.activeElement !== sectionRef.current) return;
    focusStop(selectedIndex);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [locked]);

  useEffect(() => {
    if (!hasLargeOptionSet || visibleOptionEntries.length === 0) return;
    // The answer field's stop is never filtered out, so the highlight may rest there.
    if (selectedIndex === options.length || visibleOptionEntries.some((entry) => entry.index === selectedIndex)) return;
    setSelectedIndex(visibleOptionEntries[0].index);
  }, [hasLargeOptionSet, options.length, selectedIndex, visibleOptionEntries]);

  // Size the answer field from its value, so it also shrinks back when the value
  // is replaced by choosing an option.
  useLayoutEffect(() => {
    const field = inputRef.current;
    if (field === null) return;
    field.style.height = `${ANSWER_FIELD_HEIGHT}px`;
    if (field.value.length > 0) {
      field.style.height = `${Math.min(Math.max(field.scrollHeight, ANSWER_FIELD_HEIGHT), ANSWER_FIELD_MAX_HEIGHT)}px`;
    }
  }, [answerText, hidden, isCollapsed]);

  if (hidden) return null;

  if (isCollapsed) {
    return (
      <div
        aria-busy={busy}
        aria-label="Clarifying question"
        className={cn(CHAT_CARD_SURFACE, CHAT_CARD_ROW, "mb-2 w-full justify-between")}
        data-goal-request-id={request.requestId}
        data-state={busy ? "sending" : settled ? "answered" : disabled ? "disabled" : "open"}
        role="region"
      >
        <span className="flex min-w-0 items-center gap-2 text-item-title text-puffle">
          {busy && <LoaderIcon aria-hidden="true" className="size-3.5 shrink-0 animate-spin text-puffle-muted" />}
          {settled && !busy && <CheckIcon aria-hidden="true" className="size-3.5 shrink-0 text-puffle-muted" />}
          <span className="truncate">
            {busy
              ? "Sending your answer..."
              : settled
                ? "Answered"
                : deck !== undefined && deck.total > 1
                  ? `Puffle asked ${deck.total} questions`
                  : request.prompt}
          </span>
        </span>
        {/* A sending or answered bar is only a status, so it offers nothing to open. */}
        {!busy && !settled && (
          <ActionButton disabled={locked} onClick={handleExpand} size="chip" variant="chip">
            Answer
          </ActionButton>
        )}
      </div>
    );
  }

  return (
    <section
      aria-busy={busy}
      aria-label="Clarifying question"
      // Focusable from code and by a click on its background, never by Tab, so
      // focus stays in the card until the person moves it out.
      className={cn(CHAT_CARD_SURFACE, "w-full px-4 pt-4 pb-3 outline-none")}
      data-goal-request-id={request.requestId}
      data-state={busy ? "sending" : settled ? "answered" : disabled ? "disabled" : "open"}
      ref={sectionRef}
      tabIndex={-1}
    >
      <CardHeader
        disabled={locked}
        onCollapse={handleCollapse}
        onStep={deck?.onStep}
        position={deck !== undefined && deck.total > 1 ? { current: deck.current, total: deck.total } : undefined}
        title={request.prompt}
      />

      {options.length > 0 && (
        <div aria-label={request.prompt} className={cn("flex flex-col gap-1.5", scrollsOptions ? "mb-2" : "mb-0.5")} role="group">
          {hasLargeOptionSet && (
            <label className="mb-1.5 flex flex-col gap-1.5 text-caption text-puffle-muted">
              Filter choices
              <Input
                aria-label="Filter choices"
                className="text-puffle"
                onChange={(event) => setOptionFilter(event.target.value)}
                placeholder={`Search ${options.length} choices`}
                ref={filterRef}
                type="search"
                value={optionFilter}
              />
            </label>
          )}
          {/* The rows reach into the card's padding, so their indicators line up with the title. */}
          <div
            className={cn(
              "-mx-2 flex flex-col gap-0.5 px-2",
              scrollsOptions && "overflow-y-auto overscroll-none"
            )}
            style={scrollsOptions ? { maxHeight: `${OPTION_LIST_MAX_HEIGHT}px` } : undefined}
          >
            {visibleOptionEntries.map(({ option, index }) => {
              const selected = selectedIndex === index;
              const chosenOption = chosenOptionId === option.id;
              return (
                <button
                  aria-pressed={chosenOption}
                  aria-selected={selected}
                  className={cn(
                    OPTION_ROW,
                    "cursor-pointer py-1.5 text-left outline-none focus-visible:bg-[var(--hover)] focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-puffle-muted/40 disabled:pointer-events-none disabled:opacity-50",
                    // While typing in the filter, focus stays there, so the highlight shows on its own.
                    hasLargeOptionSet && selected && "bg-[var(--hover)]"
                  )}
                  data-option-index={index}
                  disabled={locked}
                  key={option.id}
                  onClick={() => {
                    setSelectedIndex(index);
                    pick(option.id, false);
                  }}
                  onFocus={() => setSelectedIndex(index)}
                  onMouseEnter={() => setSelectedIndex(index)}
                  type="button"
                >
                  {/* A radio mark: one choice per question, filled in the composer's send blue with a tick once chosen. */}
                  {chosenOption ? (
                    // Disc and tick in one drawing share a pixel grid, so the tick stays centred at any zoom.
                    <svg aria-hidden="true" className="size-4 shrink-0 text-primary-700" viewBox="0 0 16 16">
                      <circle cx="8" cy="8" fill="currentColor" r="8" />
                      <path d="M4.75 7.85 6.9 10 11.25 5.6" fill="none" stroke="white" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.6" />
                    </svg>
                  ) : (
                    <span aria-hidden="true" className="size-4 shrink-0 rounded-full border border-puffle-muted/60" />
                  )}
                  <span className="min-w-0 flex-1 break-words text-body text-puffle">{option.label}</span>
                </button>
              );
            })}
            {visibleOptionEntries.length === 0 && (
              <p className="py-1.5 text-body text-puffle-muted">No choices match that filter.</p>
            )}
          </div>
        </div>
      )}

      {canUseFreeform && (
        <form
          className={cn(OPTION_ROW, "cursor-text items-start py-1 focus-within:bg-[var(--hover)]")}
          onMouseDown={(event) => {
            // The whole row reads as the field, so a press on its padding or the
            // pencil focuses the field too.
            if (event.target === inputRef.current || locked) return;
            event.preventDefault();
            focusStop(options.length);
          }}
          onSubmit={(event) => {
            event.preventDefault();
            advance();
          }}
        >
          {/* The pencil takes the radio's slot and turns blue once there is a typed answer, like a filled radio. */}
          <span aria-hidden="true" className={cn("flex h-6 w-4 shrink-0 items-center justify-center transition-colors", answerText.trim().length > 0 ? "text-primary-700" : "text-muted-foreground")}>
            <PencilIcon className="size-3.5" />
          </span>
          <textarea
            aria-label="Write your answer"
            className="min-w-0 flex-1 resize-none overflow-y-auto border-0 bg-transparent px-0 py-[3px] text-body text-puffle outline-none placeholder:text-muted-foreground focus:ring-0 disabled:opacity-50"
            disabled={locked}
            onChange={(event) => {
              if (drafting) onDraftChange?.({ text: event.target.value });
              else setText(event.target.value);
              setSelectedIndex(options.length);
            }}
            onFocus={() => setSelectedIndex(options.length)}
            onKeyDown={(event) => {
              if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
              event.preventDefault();
              advance();
            }}
            placeholder="Write your answer"
            ref={inputRef}
            rows={1}
            style={{ height: `${ANSWER_FIELD_HEIGHT}px` }}
            value={answerText}
          />
        </form>
      )}

      {busy && <p aria-live="polite" className="px-1 pt-2 text-caption text-puffle-muted">Sending{chosenLabel === undefined ? "" : ` "${chosenLabel}"`}...</p>}
      {settled && !busy && <p aria-live="polite" className="px-1 pt-2 text-caption text-puffle-muted">{chosenLabel === undefined ? "Answer sent." : `You chose "${chosenLabel}".`} Puffle is continuing...</p>}

      <ChatCardFooter
        className="pt-2"
        start={(externalError ?? error) !== null && (
          <p className="flex min-w-0 items-center gap-1.5 text-body text-destructive" role="alert">
            <CircleAlertIcon aria-hidden="true" className="size-3.5 shrink-0" />
            {externalError ?? error}
            <span className="text-puffle-muted">Try again.</span>
          </p>
        )}
      >
        {/* One forward button: Skip, then Next once answered, and Submit where it sends (a deck may send skipped questions). */}
        <ActionButton
          aria-label={forward.name}
          disabled={locked || (deck === undefined && !answerReady)}
          onClick={advance}
          size="chip"
          variant={answerReady || sends || deck === undefined ? "primary" : "outline"}
        >
          {forward.label}
        </ActionButton>
      </ChatCardFooter>
    </section>
  );
}

/** The card's title row: the question, then the deck's pager and the collapse button. */
function CardHeader({
  disabled,
  onCollapse,
  onStep,
  position,
  title
}: {
  readonly disabled?: boolean;
  readonly onCollapse: () => void;
  readonly onStep?: (offset: 1 | -1) => void;
  readonly position?: { readonly current: number; readonly total: number };
  readonly title: string;
}) {
  return (
    <div className="mb-3 flex items-start justify-between gap-3">
      <h3 className="min-w-0 break-words text-item-title text-puffle">{title}</h3>
      {/* Full-size hit targets pulled into the title's line and the card's padding, so the last glyph lines up with the footer button. */}
      <div className="-my-1 -mr-1.5 flex shrink-0 items-center gap-0.5">
        {position !== undefined && onStep !== undefined && (
          <>
            <IconButton aria-label="Previous question" className="text-puffle/80 disabled:pointer-events-none disabled:opacity-35 [&_svg]:size-4" disabled={disabled || position.current === 1} onClick={() => onStep(-1)}>
              <ChevronLeftIcon />
            </IconButton>
            <div
              aria-label={`Question ${position.current} of ${position.total}`}
              aria-valuemax={position.total}
              aria-valuemin={1}
              aria-valuenow={position.current}
              className="text-caption tabular-nums text-puffle-muted"
              role="progressbar"
            >
              {position.current}/{position.total}
            </div>
            <IconButton aria-label="Following question" className="text-puffle/80 disabled:pointer-events-none disabled:opacity-35 [&_svg]:size-4" disabled={disabled || position.current === position.total} onClick={() => onStep(1)}>
              <ChevronRightIcon />
            </IconButton>
          </>
        )}
        <IconButton aria-label="Collapse question" className="ml-2 text-puffle/80 [&_svg]:size-4" disabled={disabled} onClick={onCollapse}>
          <XIcon />
        </IconButton>
      </div>
    </div>
  );
}
