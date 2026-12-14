"use client";

import { PuffleMark } from "@/components/puffle-mark";
import { useIdentityAuth, useIdentitySignOut, useIdentityUser } from "@/lib/identity";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { type Channel, listChannels } from "@/lib/console-api";
import { ChatIcon, PencilIcon } from "@/components/ui/icons";
import { SlackMark } from "./brand-icons";
import { ConnectorIconPair } from "./connector-icon-pair";
import { cn } from "@/lib/utils";
import { Spinner } from "@/components/ui/spinner";
import { PuffleLoadingScreen } from "@/components/puffle-loading";

// ============================================================================
// Animation Timing Constants (all values in milliseconds)
// Tunable sequence constants for easy adjustment without touching logic.
// ============================================================================
export const SLACK_ANIMATION_CONFIG = {
  /** Initial pause before Puffle starts working on reply 1 */
  INITIAL_PAUSE_MS: 800,
  /** Pause between header pulsing and word streaming */
  PRE_STREAM_PAUSE_MS: 300,
  /** Minimum delay per chunk during word streaming */
  STREAM_CHUNK_DELAY_MIN_MS: 80,
  /** Maximum delay per chunk during word streaming */
  STREAM_CHUNK_DELAY_MAX_MS: 120,
  /** Number of words per stream chunk (2-4 words) */
  STREAM_CHUNK_MIN_WORDS: 2,
  STREAM_CHUNK_MAX_WORDS: 4,
  /** Settle pause after reply 1 before Max's second message */
  POST_REPLY_1_PAUSE_MS: 1500,
  /** Pause before Max's second message reveals */
  USER_MESSAGE_2_PAUSE_MS: 600,
  /** Pause after Max's second message before Puffle reply 2 starts pulsing/streaming */
  PRE_REPLY_2_PAUSE_MS: 400,
  /** Duration to hold the completed 4-message thread at the end */
  LOOP_HOLD_DURATION_MS: 4000,
  /** Smooth cross-fade duration when resetting the loop */
  RESET_FADE_DURATION_MS: 400,
  /** Duration of message fade/slide entrance transition */
  MESSAGE_ENTRANCE_MS: 300,
  /** Pulse transition duration for header indicator */
  PULSE_CYCLE_DURATION_MS: 1200
} as const;

export interface SlackThreadReaction {
  type: "reply" | "emoji";
  count: number;
  emoji?: string;
}

export interface SlackThreadMessage {
  id?: string;
  name: string;
  avatarUrl?: string;
  isBot?: boolean;
  timestamp: string;
  text: string;
  reactions?: SlackThreadReaction[];
}

export interface SlackPreviewCardProps {
  channelName?: string;
  statusText?: string;
  statusIcon?: ReactNode;
  botIcon?: ReactNode;
  messages?: SlackThreadMessage[];
  className?: string;
  /** Whether to run the scripted animation sequence. Defaults to true. */
  animated?: boolean;
}

export const DEFAULT_SLACK_THREAD_MESSAGES: SlackThreadMessage[] = [
  {
    name: "Max",
    timestamp: "3:12 PM",
    text: "@Puffle what caused the customer signup drop yesterday?",
    reactions: [
      { type: "reply", count: 2 },
      { type: "emoji", emoji: "🔥", count: 1 }
    ]
  },
  {
    name: "Puffle",
    isBot: true,
    timestamp: "3:12 PM",
    text: "A 12-minute API latency spike during database maintenance. Systems have been fully recovered since 2 PM."
  },
  {
    name: "Max",
    timestamp: "3:14 PM",
    text: "@Puffle draft an incident summary for the team"
  },
  {
    name: "Puffle",
    isBot: true,
    timestamp: "3:14 PM",
    text: "✓ Drafted the post-mortem doc and linked it in #incident-review."
  }
];

/**
 * Clean person avatar SVG for user participants (Max).
 */
function PersonAvatar() {
  return (
    <svg
      aria-hidden="true"
      className="size-full text-[#596A47] dark:text-[#8FA35D]"
      fill="currentColor"
      viewBox="0 0 32 32"
    >
      <circle cx="16" cy="11" r="6" />
      <path d="M4 28c0-6.627 5.373-12 12-12s12 5.373 12 12H4z" />
    </svg>
  );
}

/**
 * Helper to split text into progressive chunk slices (2-4 words at a time) for live streaming simulation.
 */
function createTextChunks(
  text: string,
  minWords = SLACK_ANIMATION_CONFIG.STREAM_CHUNK_MIN_WORDS,
  maxWords = SLACK_ANIMATION_CONFIG.STREAM_CHUNK_MAX_WORDS
): string[] {
  const words = text.split(" ");
  const chunks: string[] = [];
  let currentWordIndex = 0;

  while (currentWordIndex < words.length) {
    const chunkSize = Math.floor(Math.random() * (maxWords - minWords + 1)) + minWords;
    const nextIndex = Math.min(currentWordIndex + chunkSize, words.length);
    const chunkText = words.slice(0, nextIndex).join(" ");
    chunks.push(chunkText);
    currentWordIndex = nextIndex;
  }

  if (chunks.length === 0 || chunks[chunks.length - 1] !== text) {
    chunks.push(text);
  }

  return chunks;
}

/**
 * Helper to render Slack-style @mentions and #channels with blue highlight badge.
 */
function renderFormattedMessage(text: string): ReactNode {
  const parts = text.split(/(@\w+|#[\w-]+)/g);
  return parts.map((part, i) => {
    if (part.startsWith("@") || part.startsWith("#")) {
      return (
        <span
          key={i}
          className="inline-flex items-center px-1 py-0.5 rounded text-chip bg-[#1d9bd1]/15 text-[#1264A3] dark:text-[#38BDF8] dark:bg-[#38BDF8]/15 mr-0.5 align-baseline select-none"
        >
          {part}
        </span>
      );
    }
    return <span key={i}>{part}</span>;
  });
}

/**
 * A mockup card simulating a Slack thread discussion with Puffle,
 * featuring a scripted live streaming reveal animation loop.
 */
export function SlackPreviewCard({
  channelName = "# operations",
  statusText = "Replying in thread...",
  statusIcon,
  botIcon,
  messages = DEFAULT_SLACK_THREAD_MESSAGES,
  className,
  animated = true
}: SlackPreviewCardProps) {
  const defaultBotIcon = (
    <PuffleMark aria-hidden="true" className="size-full object-contain" />
  );

  const resolvedBotIcon = botIcon ?? defaultBotIcon;
  const resolvedStatusIcon = statusIcon ?? defaultBotIcon;

  const isReducedMotion = typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  const [visibleCount, setVisibleCount] = useState<number>(
    animated && !isReducedMotion && messages.length >= 4 ? 1 : messages.length
  );
  const [streamedText1, setStreamedText1] = useState<string>(
    animated && !isReducedMotion && messages.length >= 4 ? "" : messages[1]?.text ?? ""
  );
  const [streamedText2, setStreamedText2] = useState<string>(
    animated && !isReducedMotion && messages.length >= 4 ? "" : messages[3]?.text ?? ""
  );
  const [isHeaderPulsing, setIsHeaderPulsing] = useState<boolean>(false);
  const [isResetting, setIsResetting] = useState<boolean>(false);
  const [animatingIndex, setAnimatingIndex] = useState<number | null>(null);
  const [isInView, setIsInView] = useState<boolean>(true);

  const cardContainerRef = useRef<HTMLDivElement>(null);
  const timeoutIdRef = useRef<NodeJS.Timeout | null>(null);
  const isSequenceActiveRef = useRef<boolean>(false);

  const clearPendingTimeout = useCallback(() => {
    if (timeoutIdRef.current !== null) {
      clearTimeout(timeoutIdRef.current);
      timeoutIdRef.current = null;
    }
  }, []);

  // Monitor visibility via IntersectionObserver
  useEffect(() => {
    if (typeof IntersectionObserver === "undefined") {
      setIsInView(true);
      return;
    }

    const node = cardContainerRef.current;
    if (!node) return;

    const observer = new IntersectionObserver(
      ([entry]) => {
        setIsInView(entry?.isIntersecting ?? true);
      },
      { threshold: 0.15 }
    );

    observer.observe(node);
    return () => {
      observer.disconnect();
    };
  }, []);

  // Scripted animation sequence loop
  useEffect(() => {
    const prefersReducedMotion =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    if (!animated || prefersReducedMotion || messages.length < 4 || !isInView) {
      clearPendingTimeout();
      isSequenceActiveRef.current = false;
      setVisibleCount(messages.length);
      setStreamedText1(messages[1]?.text ?? "");
      setStreamedText2(messages[3]?.text ?? "");
      setIsHeaderPulsing(false);
      setIsResetting(false);
      return;
    }

    isSequenceActiveRef.current = true;
    let isCancelled = false;

    const scheduleTimeout = (fn: () => void, delayMs: number) => {
      if (isCancelled) return;
      clearPendingTimeout();
      timeoutIdRef.current = setTimeout(() => {
        if (!isCancelled && isSequenceActiveRef.current) {
          fn();
        }
      }, delayMs);
    };

    const targetReply1Text = messages[1]?.text ?? "";
    const targetReply2Text = messages[3]?.text ?? "";

    const streamChunks = (
      chunks: string[],
      chunkIndex: number,
      onTick: (text: string) => void,
      onComplete: () => void
    ) => {
      if (isCancelled || !isSequenceActiveRef.current) return;

      if (chunkIndex < chunks.length) {
        onTick(chunks[chunkIndex]);
        const delay =
          SLACK_ANIMATION_CONFIG.STREAM_CHUNK_DELAY_MIN_MS +
          Math.random() *
            (SLACK_ANIMATION_CONFIG.STREAM_CHUNK_DELAY_MAX_MS -
              SLACK_ANIMATION_CONFIG.STREAM_CHUNK_DELAY_MIN_MS);

        scheduleTimeout(() => {
          streamChunks(chunks, chunkIndex + 1, onTick, onComplete);
        }, delay);
      } else {
        onComplete();
      }
    };

    const runSequence = () => {
      if (isCancelled || !isSequenceActiveRef.current) return;

      // Initial state: Step 1 - only message 0 visible
      setVisibleCount(1);
      setStreamedText1("");
      setStreamedText2("");
      setIsHeaderPulsing(false);
      setIsResetting(false);

      // Step 2: After INITIAL_PAUSE_MS (~800ms), start pulsing header
      scheduleTimeout(() => {
        if (isCancelled) return;
        setIsHeaderPulsing(true);

        // Step 3: Stream Puffle's first reply word-by-word
        scheduleTimeout(() => {
          if (isCancelled) return;
          setVisibleCount(2);
          const chunks1 = createTextChunks(targetReply1Text);

          streamChunks(
            chunks1,
            0,
            (text) => setStreamedText1(text),
            () => {
              // Streaming 1 completed
              // Step 4: Stop pulsing, settle at full opacity for ~1.5s
              setIsHeaderPulsing(false);
              setStreamedText1(targetReply1Text);

              scheduleTimeout(() => {
                if (isCancelled) return;
                // Step 5: Max's second message fades/slides in
                setVisibleCount(3);
                setAnimatingIndex(2);

                setTimeout(() => {
                  if (!isCancelled) setAnimatingIndex(null);
                }, SLACK_ANIMATION_CONFIG.MESSAGE_ENTRANCE_MS);

                // Pause ~600ms before Puffle's second response begins
                scheduleTimeout(() => {
                  if (isCancelled) return;
                  // Step 6: Header resumes pulsing, then Puffle reply 2 streams in
                  setIsHeaderPulsing(true);

                  scheduleTimeout(() => {
                    if (isCancelled) return;
                    setVisibleCount(4);
                    const chunks2 = createTextChunks(targetReply2Text);

                    streamChunks(
                      chunks2,
                      0,
                      (text) => setStreamedText2(text),
                      () => {
                        // Streaming 2 completed
                        // Step 7: Header pulse stops, hold 4-message end state for ~4s
                        setIsHeaderPulsing(false);
                        setStreamedText2(targetReply2Text);

                        scheduleTimeout(() => {
                          if (isCancelled) return;
                          // Step 8: Smooth reset cross-fade
                          setIsResetting(true);

                          scheduleTimeout(() => {
                            if (isCancelled) return;
                            setVisibleCount(1);
                            setStreamedText1("");
                            setStreamedText2("");
                            setIsResetting(false);

                            // Schedule next loop iteration
                            scheduleTimeout(() => {
                              if (isCancelled) return;
                              runSequence();
                            }, SLACK_ANIMATION_CONFIG.INITIAL_PAUSE_MS);
                          }, SLACK_ANIMATION_CONFIG.RESET_FADE_DURATION_MS);
                        }, SLACK_ANIMATION_CONFIG.LOOP_HOLD_DURATION_MS);
                      }
                    );
                  }, SLACK_ANIMATION_CONFIG.PRE_REPLY_2_PAUSE_MS);
                }, SLACK_ANIMATION_CONFIG.USER_MESSAGE_2_PAUSE_MS);
              }, SLACK_ANIMATION_CONFIG.POST_REPLY_1_PAUSE_MS);
            }
          );
        }, SLACK_ANIMATION_CONFIG.PRE_STREAM_PAUSE_MS);
      }, SLACK_ANIMATION_CONFIG.INITIAL_PAUSE_MS);
    };

    runSequence();

    return () => {
      isCancelled = true;
      isSequenceActiveRef.current = false;
      clearPendingTimeout();
    };
  }, [animated, messages, isInView, clearPendingTimeout]);

  return (
    <div
      ref={cardContainerRef}
      data-slot="slack-preview-card"
      className={cn(
        "w-full max-w-[460px] min-h-[420px] sm:min-h-[430px] rounded-[18px] bg-[#2C1431] p-3.5 sm:p-4 shadow-lg select-none text-left flex flex-col justify-between transition-colors",
        className
      )}
    >
      {/* Top Header Row on Dark Aubergine: Bot Icon + Status Text */}
      <div className="flex items-center gap-2 mb-2.5 px-0.5 shrink-0">
        <div className="flex size-[26px] shrink-0 items-center justify-center overflow-hidden rounded-[4px] border border-white/20 bg-white/10 p-0.5 text-white [&>img]:size-4 [&>img]:object-contain [&>svg]:size-4">
          {resolvedStatusIcon}
        </div>
        <span
          className={cn(
            "text-item-title text-white transition-opacity",
            isHeaderPulsing && "motion-safe:animate-pulse"
          )}
          style={
            isHeaderPulsing
              ? { animationDuration: `${SLACK_ANIMATION_CONFIG.PULSE_CYCLE_DURATION_MS}ms` }
              : undefined
          }
        >
          {statusText}
        </span>
      </div>

      {/* Main Inner Card (White Container - Stretches to fill remaining height) */}
      <div className="rounded-[12px] bg-card p-3.5 sm:p-4 shadow-xs flex-1 flex flex-col justify-between text-[#1D1C1D] dark:text-[color:var(--puffle-text)] border border-white/10">
        {/* Thread Header */}
        <div className="flex items-center justify-between pb-2 border-b border-[#F0F0F0] dark:border-border/50 shrink-0">
          <div>
            <h3 className="text-action text-[#1D1C1D] dark:text-foreground">
              Thread
            </h3>
            <p className="text-caption text-[#616061] dark:text-muted-foreground mt-0.5">
              {channelName}
            </p>
          </div>
          <button
            aria-label="Edit thread"
            className="text-[#616061] dark:text-muted-foreground hover:text-[#1D1C1D] dark:hover:text-foreground transition-colors cursor-pointer bg-transparent border-none p-1 rounded hover:bg-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-foreground"
            type="button"
          >
            <PencilIcon className="size-3.5" />
          </button>
        </div>

        {/* Message Thread List */}
        <div
          className="flex-1 flex flex-col justify-start py-1 space-y-3 sm:space-y-3.5"
          style={{
            opacity: isResetting ? 0 : 1,
            transition: `opacity ${SLACK_ANIMATION_CONFIG.RESET_FADE_DURATION_MS}ms ease-in-out`,
            willChange: isResetting ? "opacity" : "auto"
          }}
        >
          {messages.slice(0, visibleCount).map((message, index) => {
            const isNewlyAnimated = animatingIndex === index;
            const displayedText =
              index === 1 && streamedText1 !== ""
                ? streamedText1
                : index === 3 && streamedText2 !== ""
                ? streamedText2
                : message.text;

            return (
              <div
                key={message.id ?? `msg-${index}`}
                className="flex items-start gap-2.5"
                style={{
                  opacity: 1,
                  transform: "translateY(0)",
                  transition: isNewlyAnimated
                    ? `opacity ${SLACK_ANIMATION_CONFIG.MESSAGE_ENTRANCE_MS}ms cubic-bezier(0.16, 1, 0.3, 1), transform ${SLACK_ANIMATION_CONFIG.MESSAGE_ENTRANCE_MS}ms cubic-bezier(0.16, 1, 0.3, 1)`
                    : undefined,
                  willChange: isNewlyAnimated ? "opacity, transform" : "auto"
                }}
              >
                {message.isBot ? (
                  <div className="size-7 sm:size-7.5 rounded-[4px] shrink-0 bg-card border border-[#EAEAEA] dark:border-border flex items-center justify-center p-1 shadow-2xs">
                    {resolvedBotIcon}
                  </div>
                ) : (
                  <div className="size-7 sm:size-7.5 rounded-[4px] shrink-0 overflow-hidden bg-[#596A47]/15 dark:bg-[#8FA35D]/20 border border-black/5 dark:border-white/10 flex items-center justify-center">
                    <PersonAvatar />
                  </div>
                )}
                <div className="flex-1 min-w-0">
                  <div className="flex items-baseline gap-1.5">
                    <span className="text-action text-[#1D1C1D] dark:text-foreground">
                      {message.name}
                    </span>
                    <span className="text-caption text-[#616061] dark:text-muted-foreground">
                      {message.timestamp}
                    </span>
                  </div>
                  <div className="text-caption text-[#1D1C1D] dark:text-foreground/90 mt-0.5">
                    {renderFormattedMessage(displayedText)}
                  </div>
                  {message.reactions && message.reactions.length > 0 ? (
                    <div className="flex items-center gap-1.5 mt-1 text-caption text-[#616061] dark:text-muted-foreground">
                      {message.reactions.map((rx, rxIdx) => (
                        <span
                          key={rxIdx}
                          className="inline-flex items-center gap-1 rounded bg-muted/60 border border-[#EAEAEA] dark:border-border/60 px-1.5 py-0.5 text-caption"
                        >
                          {rx.type === "reply" ? (
                            <ChatIcon className="size-2.5 text-[#616061] dark:text-muted-foreground" />
                          ) : (
                            <span>{rx.emoji}</span>
                          )}
                          <span className="font-medium text-[#1D1C1D] dark:text-foreground">{rx.count}</span>
                        </span>
                      ))}
                    </div>
                  ) : null}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

export { SlackPreviewCard as SlackThreadPreviewCard };

type SlackOnboardingState = "checking" | "connect" | "complete";
const SLACK_ONBOARDING_STORAGE_PREFIX = "puffle:slack-onboarding:skipped";

function slackOnboardingStorageKey(userId: string, orgId: string): string {
  return `${SLACK_ONBOARDING_STORAGE_PREFIX}:${orgId}:${userId}`;
}

function isSlackOnboardingSkipped(storageKey: string): boolean {
  try {
    return window.localStorage.getItem(storageKey) === "true";
  } catch {
    return false;
  }
}

function forgetSlackOnboardingSkip(storageKey: string): void {
  try {
    window.localStorage.removeItem(storageKey);
  } catch {
    // Durable completion is authoritative, so an unavailable browser storage
    // cleanup does not affect future onboarding reads.
  }
}

export interface SlackOnboardingViewProps {
  connecting?: boolean;
  skipping?: boolean;
  waitingForSlack?: boolean;
  connectionError?: string | null;
  installUrl?: string | null;
  unavailableReason?: string | null;
  buttonLabel?: string;
  disabled?: boolean;
  onConnect: () => void;
  onSkip: () => void;
  onSignOut: () => void;
  onRetry?: () => void;
}

export function SlackOnboardingView({
  connecting = false,
  skipping = false,
  waitingForSlack = false,
  connectionError = null,
  installUrl = null,
  unavailableReason = null,
  buttonLabel = "Add to Slack",
  disabled = false,
  onConnect,
  onSkip,
  onSignOut,
  onRetry
}: SlackOnboardingViewProps) {
  return (
    <main className="min-h-screen w-full bg-background flex flex-col relative font-sans">
      {/* Top-left: Back to login link */}
      <button
        className="absolute top-6 left-6 sm:top-8 sm:left-12 z-10 inline-flex items-center gap-1.5 text-body text-[#71717A] dark:text-[color:var(--puffle-text-muted)] hover:text-[#3F3F3F] dark:hover:text-[color:var(--puffle-text)] transition-colors cursor-pointer bg-transparent border-none p-0 select-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-foreground"
        onClick={onSignOut}
        type="button"
      >
        <span aria-hidden="true" className="text-body">←</span>
        <span>Login</span>
      </button>

      {/* 50/50 Split Layout - Both sides centered */}
      <div className="flex-1 flex flex-col lg:flex-row w-full items-stretch">
        {/* Left Column: 50% width, centered */}
        <section
          aria-labelledby="slack-onboarding-title"
          className="w-full lg:w-1/2 flex items-center justify-center px-6 sm:px-12 lg:px-16 py-12 sm:py-16"
        >
          <div className="max-w-[460px] w-full min-h-[420px] sm:min-h-[430px] flex flex-col justify-between">
            <div>
              {/* Brand icon pair */}
              <div className="flex justify-start mb-5 sm:mb-6">
                <ConnectorIconPair
                  leftIcon={
                    <PuffleMark aria-hidden="true" className="size-6 object-contain" />
                  }
                  rightIcon={<SlackMark className="size-5.5 shrink-0" />}
                />
              </div>

              {/* Main Heading */}
              <h1
                className="text-display text-[#3F3F3F] dark:text-[color:var(--puffle-text)] mb-7 sm:mb-8 text-left"
                id="slack-onboarding-title"
              >
                Connect Slack
              </h1>

              {/* Three stacked feature blocks */}
              <div className="space-y-6 sm:space-y-6.5 text-left">
                <div>
                  <h2 className="text-section-title text-[#3F3F3F] dark:text-[color:var(--puffle-text)]">
                    Thread & channel answers
                  </h2>
                  <p className="text-body text-[#71717A] dark:text-[color:var(--puffle-text-muted)] mt-1">
                    Answer team questions and summarize discussions instantly
                  </p>
                </div>

                <div>
                  <h2 className="text-section-title text-[#3F3F3F] dark:text-[color:var(--puffle-text)]">
                    Direct task execution
                  </h2>
                  <p className="text-body text-[#71717A] dark:text-[color:var(--puffle-text-muted)] mt-1">
                    Run workflows and tools by mentioning <span className="inline-block font-medium text-[#3F3F3F] dark:text-[color:var(--puffle-text)]">@Puffle</span> in chat
                  </p>
                </div>

                <div>
                  <h2 className="text-section-title text-[#3F3F3F] dark:text-[color:var(--puffle-text)]">
                    Scheduled channel briefings
                  </h2>
                  <p className="text-body text-[#71717A] dark:text-[color:var(--puffle-text-muted)] mt-1">
                    Deliver daily updates, alerts, and reports automatically
                  </p>
                </div>
              </div>
            </div>

            {/* Bottom Actions Row */}
            <div className="pt-6 sm:pt-8 relative">
              <div className="flex items-center justify-end gap-5">
                <button
                  aria-busy={skipping}
                  aria-label="skip"
                  className="inline-flex items-center gap-1.5 text-body text-[#71717A] dark:text-[color:var(--puffle-text-muted)] hover:text-[#3F3F3F] dark:hover:text-[color:var(--puffle-text)] transition-colors cursor-pointer disabled:cursor-default disabled:hover:text-[#71717A] dark:disabled:hover:text-[color:var(--puffle-text-muted)] bg-transparent border-none p-0 select-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-foreground"
                  disabled={skipping}
                  onClick={onSkip}
                  type="button"
                >
                  {skipping ? <Spinner aria-hidden="true" className="size-3.5 shrink-0 motion-reduce:animate-none" /> : null}
                  <span>{skipping ? "skipping..." : "skip"}</span>
                </button>

                {/* When Slack cannot be installed here (not an admin, or not
                    available), the primary button stays and moves on without
                    Slack, exactly like skip. */}
                <button
                  className="inline-flex items-center gap-2 rounded-[8px] !bg-puffle-fill hover:!bg-puffle-fill/90 active:!bg-puffle-fill/80 !text-puffle-on-fill px-4 py-2.5 text-action shadow-sm hover:shadow-md active:scale-[0.99] transition-all disabled:opacity-50 cursor-pointer border-none select-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-foreground"
                  disabled={skipping || (!disabled && (connecting || waitingForSlack))}
                  onClick={disabled ? onSkip : onConnect}
                  type="button"
                >
                  {disabled && skipping ? (
                    <Spinner aria-hidden="true" className="size-4 shrink-0 motion-reduce:animate-none" />
                  ) : (
                    <SlackMark className="size-4 shrink-0" />
                  )}
                  <span>
                    {disabled
                      ? skipping
                        ? "Continuing..."
                        : "Continue without Slack"
                      : connecting
                      ? "Opening Slack..."
                      : waitingForSlack
                      ? "Waiting for Slack"
                      : buttonLabel}
                  </span>
                </button>
              </div>

              {/* Status / Error container positioned below without shifting the button row */}
              <div className="absolute top-full right-0 left-0 pt-2.5 space-y-2">
              {waitingForSlack ? (
                <div className="flex flex-wrap items-center justify-end gap-2 text-caption text-[#71717A] dark:text-[color:var(--puffle-text-muted)]" role="status">
                  <span className="size-2 rounded-full bg-foreground motion-safe:animate-pulse" />
                  <span>Finish setup in the Slack tab.</span>
                  <span className="inline-flex items-center gap-2 ml-1">
                    {installUrl !== null ? (
                      <a className="underline hover:text-foreground text-[#3F3F3F] dark:text-[color:var(--puffle-text)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-foreground" href={installUrl} rel="noopener noreferrer" target="_blank">
                        Open Slack
                      </a>
                    ) : null}
                    <button
                      className="underline hover:text-foreground cursor-pointer bg-transparent border-none p-0 text-caption text-[#3F3F3F] dark:text-[color:var(--puffle-text)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-foreground"
                      onClick={onRetry}
                      type="button"
                    >
                      Try again
                    </button>
                  </span>
                </div>
              ) : null}

              {unavailableReason !== null && connectionError === null ? (
                <p className="text-caption text-[#71717A] dark:text-[color:var(--puffle-text-muted)] text-right" role="status">
                  {unavailableReason}
                </p>
              ) : null}

              {connectionError !== null ? (
                <p className="text-caption text-destructive text-right" role="alert">
                  {connectionError}
                </p>
              ) : null}
              </div>
            </div>
          </div>
        </section>

        {/* Vertical Divider */}
        <div aria-hidden="true" className="hidden lg:block w-px bg-border self-stretch my-10" />

        {/* Right Column: 50% width, centered */}
        <div className="w-full lg:w-1/2 flex items-center justify-center px-6 sm:px-12 lg:px-16 py-12 sm:py-16">
          <SlackPreviewCard />
        </div>
      </div>
    </main>
  );
}

interface SlackOnboardingGateProps {
  children: ReactNode;
  complete: boolean;
  onComplete: () => Promise<void>;
}

export function SlackOnboardingGate({ children, complete, onComplete }: SlackOnboardingGateProps) {
  const { isLoaded, user } = useIdentityUser();
  const { isLoaded: authLoaded, orgId } = useIdentityAuth();
  const signOut = useIdentitySignOut();
  const [state, setState] = useState<SlackOnboardingState>("checking");
  const [slack, setSlack] = useState<Channel | null>(null);
  const [waitingForSlack, setWaitingForSlack] = useState(false);
  const [skipping, setSkipping] = useState(false);
  const [installUrl, setInstallUrl] = useState<string | null>(null);
  const [connectionError, setConnectionError] = useState<string | null>(null);
  const userId = user?.id ?? null;
  const storageKey = userId === null || orgId === null || orgId === undefined
    ? null
    : slackOnboardingStorageKey(userId, orgId);

  const persistCompletion = useCallback(async (isActive: () => boolean = () => true) => {
    if (!isActive()) return false;
    setConnectionError(null);
    try {
      await onComplete();
      if (isActive()) {
        setWaitingForSlack(false);
        setState("complete");
      }
      return true;
    } catch {
      if (isActive()) {
        setWaitingForSlack(false);
        setState("connect");
        setConnectionError("We couldn’t save your onboarding progress. Try again.");
      }
      return false;
    }
  }, [onComplete]);

  useEffect(() => {
    if (!isLoaded || !authLoaded || storageKey === null) return;
    let active = true;
    if (complete) {
      setState("complete");
      return () => {
        active = false;
      };
    }
    if (isSlackOnboardingSkipped(storageKey)) {
      void onComplete().then(() => {
        if (active) {
          forgetSlackOnboardingSkip(storageKey);
          setState("complete");
        }
      }).catch(() => {
        if (active) {
          setState("connect");
          setConnectionError("We couldn’t save your onboarding progress. Try again.");
        }
      });
      return () => {
        active = false;
      };
    }

    setState("checking");
    void refreshSlack().then(async (connected) => {
      if (!active) return;
      if (connected) {
        await persistCompletion(() => active);
        return;
      }
      setState("connect");
    });
    return () => {
      active = false;
    };
  }, [authLoaded, complete, isLoaded, onComplete, persistCompletion, storageKey]);

  useEffect(() => {
    if (!waitingForSlack) return;
    let active = true;
    const refresh = () => {
      void refreshSlack({ keepOnFailure: true }).then(async (connected) => {
        if (active && connected) await persistCompletion(() => active);
      });
    };
    const interval = window.setInterval(refresh, 2_000);
    window.addEventListener("focus", refresh);
    return () => {
      active = false;
      window.clearInterval(interval);
      window.removeEventListener("focus", refresh);
    };
  }, [persistCompletion, waitingForSlack]);

  async function refreshSlack({ keepOnFailure = false } = {}): Promise<boolean> {
    try {
      const channels = await listChannels();
      const nextSlack = channels.find((channel) => channel.id === "slack") ?? null;
      setSlack(nextSlack);
      setConnectionError(null);
      return nextSlack?.configured === true;
    } catch {
      // While waiting on the Slack tab, one failed poll must not swap the
      // admin install screen for the member "unavailable" screen.
      if (keepOnFailure) return false;
      setSlack(null);
      setConnectionError("We couldn’t check your Slack connection. You can continue without it.");
      return false;
    }
  }

  if (state === "complete") return <>{children}</>;

  const slackConnected = slack?.configured === true;

  // Once Slack reports connected, the install and member screens are both
  // wrong: hold the loading state while progress is saved instead of letting
  // "connected" read as "cannot install" for a frame.
  if (state === "checking" || (slackConnected && connectionError === null)) {
    return (
      <PuffleLoadingScreen label={slackConnected ? "Finishing Slack setup..." : "Loading Slack setup..."} />
    );
  }

  const canInstall = !slackConnected && slack?.connect !== undefined;
  const slackUnavailable = !slackConnected && !canInstall;

  function startSlackInstallation() {
    if (!canInstall || waitingForSlack || slack?.connect === undefined) return;
    setConnectionError(null);
    setInstallUrl(null);
    try {
      const tab = window.open(slack.connect.href, "_blank", "noopener,noreferrer") ?? null;
      if (tab === null) setInstallUrl(slack.connect.href);
    } catch {
      setInstallUrl(slack.connect.href);
    }
    setWaitingForSlack(true);
  }

  const handleSkip = async () => {
    if (skipping) return;
    // Saving progress is a server round trip, so show it is underway instead
    // of leaving the page looking stuck.
    setSkipping(true);
    try {
      const succeeded = await persistCompletion();
      if (succeeded && storageKey !== null) {
        try {
          window.localStorage.setItem(storageKey, "true");
        } catch {
          // storage fallback
        }
      }
    } finally {
      setSkipping(false);
    }
  };

  const unavailableReason = slackUnavailable ? "A workspace admin can only add Puffle to Slack." : null;

  return (
    <SlackOnboardingView
      buttonLabel={slackConnected ? "Continue" : slack?.connect?.label ?? "Add to Slack"}
      connectionError={connectionError}
      disabled={!slackConnected && !canInstall}
      installUrl={installUrl}
      onConnect={slackConnected ? () => void persistCompletion() : startSlackInstallation}
      onRetry={() => {
        setWaitingForSlack(false);
        setInstallUrl(null);
      }}
      onSignOut={() => void signOut({ redirectUrl: "/sign-in" })}
      onSkip={() => void handleSkip()}
      skipping={skipping}
      unavailableReason={unavailableReason}
      waitingForSlack={waitingForSlack}
    />
  );
}
