"use client";

import { Button } from "@/components/ui/button";
import {
  ButtonGroup,
  ButtonGroupText,
} from "@/components/ui/button-group";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { normalizeMathDelimiters } from "@/lib/math-delimiters";
import { slackLinksToMarkdown } from "@/lib/automation-transcript";
import { cn } from "@/lib/utils";
import { cjk } from "@streamdown/cjk";
import { code } from "@streamdown/code";
import { math } from "@streamdown/math";
import { mermaid } from "@streamdown/mermaid";
import type { UIMessage } from "ai";
import { ChevronLeftIcon, ChevronRightIcon } from "@/components/ui/icons";
import type { ComponentProps, HTMLAttributes, ReactElement } from "react";
import {
  createContext,
  memo,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react";
import { Streamdown } from "streamdown";
import { MessageSelection } from "./message-selection";
import { markdownCodeBlockComponents } from "./markdown-code-block";
import { markdownTableComponents } from "./markdown-table";
import { markdownTypographyComponents } from "./markdown-typography";

export type MessageProps = HTMLAttributes<HTMLDivElement> & {
  from: UIMessage["role"];
};

export const Message = ({ className, from, ...props }: MessageProps) => (
  <div
    className={cn(
      "group flex w-full flex-col gap-2",
      // User bubble on the right; replies take the full column.
      from === "user" ? "is-user ml-auto justify-end max-w-[95%] @min-[640px]/chat:max-w-[70%]" : "is-assistant",
      className
    )}
    {...props}
  />
);

export type MessageContentProps = HTMLAttributes<HTMLDivElement>;

export const MessageContent = ({
  children,
  className,
  ...props
}: MessageContentProps) => (
  <div
    data-message-content=""
    className={cn(
      "is-user:dark flex w-fit min-w-0 max-w-full flex-col gap-2 overflow-hidden text-chat",
      "group-[.is-user]:ml-auto group-[.is-user]:rounded-lg group-[.is-user]:bg-secondary dark:group-[.is-user]:bg-[var(--puffle-outgoing)] group-[.is-user]:px-4 group-[.is-user]:py-3 group-[.is-user]:text-foreground",
      "group-[.is-assistant]:text-foreground",
      className
    )}
    {...props}
  >
    {children}
  </div>
);

export type MessageActionsProps = ComponentProps<"div">;

export const MessageActions = ({
  className,
  children,
  ...props
}: MessageActionsProps) => (
  <div className={cn("flex items-center gap-1", className)} {...props}>
    {children}
  </div>
);

export type MessageActionProps = ComponentProps<typeof Button> & {
  tooltip?: string;
  label?: string;
};

export const MessageAction = ({
  tooltip,
  children,
  label,
  variant = "ghost",
  size = "icon-sm",
  ...props
}: MessageActionProps) => {
  const button = (
    <Button size={size} type="button" variant={variant} {...props}>
      {children}
      <span className="sr-only">{label || tooltip}</span>
    </Button>
  );

  if (tooltip) {
    return (
      <TooltipProvider>
        <Tooltip>
          <TooltipTrigger asChild>{button}</TooltipTrigger>
          <TooltipContent>
            <p>{tooltip}</p>
          </TooltipContent>
        </Tooltip>
      </TooltipProvider>
    );
  }

  return button;
};

interface MessageBranchContextType {
  currentBranch: number;
  totalBranches: number;
  goToPrevious: () => void;
  goToNext: () => void;
  branches: ReactElement[];
  setBranches: (branches: ReactElement[]) => void;
}

const MessageBranchContext = createContext<MessageBranchContextType | null>(
  null
);

const useMessageBranch = () => {
  const context = useContext(MessageBranchContext);

  if (!context) {
    throw new Error(
      "MessageBranch components must be used within MessageBranch"
    );
  }

  return context;
};

export type MessageBranchProps = HTMLAttributes<HTMLDivElement> & {
  defaultBranch?: number;
  onBranchChange?: (branchIndex: number) => void;
};

export const MessageBranch = ({
  defaultBranch = 0,
  onBranchChange,
  className,
  ...props
}: MessageBranchProps) => {
  const [currentBranch, setCurrentBranch] = useState(defaultBranch);
  const [branches, setBranches] = useState<ReactElement[]>([]);

  const handleBranchChange = useCallback(
    (newBranch: number) => {
      setCurrentBranch(newBranch);
      onBranchChange?.(newBranch);
    },
    [onBranchChange]
  );

  const goToPrevious = useCallback(() => {
    const newBranch =
      currentBranch > 0 ? currentBranch - 1 : branches.length - 1;
    handleBranchChange(newBranch);
  }, [currentBranch, branches.length, handleBranchChange]);

  const goToNext = useCallback(() => {
    const newBranch =
      currentBranch < branches.length - 1 ? currentBranch + 1 : 0;
    handleBranchChange(newBranch);
  }, [currentBranch, branches.length, handleBranchChange]);

  const contextValue = useMemo<MessageBranchContextType>(
    () => ({
      branches,
      currentBranch,
      goToNext,
      goToPrevious,
      setBranches,
      totalBranches: branches.length,
    }),
    [branches, currentBranch, goToNext, goToPrevious]
  );

  return (
    <MessageBranchContext.Provider value={contextValue}>
      <div
        className={cn("grid w-full gap-2 [&>div]:pb-0", className)}
        {...props}
      />
    </MessageBranchContext.Provider>
  );
};

export type MessageBranchContentProps = HTMLAttributes<HTMLDivElement>;

export const MessageBranchContent = ({
  children,
  ...props
}: MessageBranchContentProps) => {
  const { currentBranch, setBranches, branches } = useMessageBranch();
  const childrenArray = useMemo(
    () => (Array.isArray(children) ? children : [children]),
    [children]
  );

  // Use useEffect to update branches when they change
  useEffect(() => {
    if (branches.length !== childrenArray.length) {
      setBranches(childrenArray);
    }
  }, [childrenArray, branches, setBranches]);

  return childrenArray.map((branch, index) => (
    <div
      className={cn(
        "grid gap-2 overflow-hidden [&>div]:pb-0",
        index === currentBranch ? "block" : "hidden"
      )}
      key={branch.key}
      {...props}
    >
      {branch}
    </div>
  ));
};

export type MessageBranchSelectorProps = ComponentProps<typeof ButtonGroup>;

export const MessageBranchSelector = ({
  className,
  ...props
}: MessageBranchSelectorProps) => {
  const { totalBranches } = useMessageBranch();

  // Don't render if there's only one branch
  if (totalBranches <= 1) {
    return null;
  }

  return (
    <ButtonGroup
      className={cn(
        "[&>*:not(:first-child)]:rounded-l-md [&>*:not(:last-child)]:rounded-r-md",
        className
      )}
      orientation="horizontal"
      {...props}
    />
  );
};

export type MessageBranchPreviousProps = ComponentProps<typeof Button>;

export const MessageBranchPrevious = ({
  children,
  ...props
}: MessageBranchPreviousProps) => {
  const { goToPrevious, totalBranches } = useMessageBranch();

  return (
    <Button
      aria-label="Previous branch"
      disabled={totalBranches <= 1}
      onClick={goToPrevious}
      size="icon-sm"
      type="button"
      variant="ghost"
      {...props}
    >
      {children ?? <ChevronLeftIcon size={14} />}
    </Button>
  );
};

export type MessageBranchNextProps = ComponentProps<typeof Button>;

export const MessageBranchNext = ({
  children,
  ...props
}: MessageBranchNextProps) => {
  const { goToNext, totalBranches } = useMessageBranch();

  return (
    <Button
      aria-label="Next branch"
      disabled={totalBranches <= 1}
      onClick={goToNext}
      size="icon-sm"
      type="button"
      variant="ghost"
      {...props}
    >
      {children ?? <ChevronRightIcon size={14} />}
    </Button>
  );
};

export type MessageBranchPageProps = HTMLAttributes<HTMLSpanElement>;

export const MessageBranchPage = ({
  className,
  ...props
}: MessageBranchPageProps) => {
  const { currentBranch, totalBranches } = useMessageBranch();

  return (
    <ButtonGroupText
      className={cn(
        "border-none bg-transparent text-muted-foreground shadow-none",
        className
      )}
      {...props}
    >
      {currentBranch + 1} of {totalBranches}
    </ButtonGroupText>
  );
};

export type MessageResponseProps = ComponentProps<typeof Streamdown>;

const streamdownPlugins = { cjk, code, math, mermaid };
const streamingAnimation = { animation: "fadeIn", duration: 200, sep: "word", stagger: 0 } as const;
// Streamdown retains each animated word's span until the reply ends. Large
// replies keep plain markdown so those wrappers cannot grow without a bound.
const MAX_ANIMATED_REPLY_CHARS = 16_000;

/**
 * Streamdown marks a Markdown link with a URL that is still arriving as
 * `[blocked]`. Keep its label as plain text until the closing parenthesis
 * arrives, then render the complete link normally.
 */
export function hideIncompleteMarkdownLink(children: string): string {
  return children.replace(/\[([^\]\n]+)\]\([^)\n]*$/u, "$1");
}

const COMPLETE_PROVIDER_CITATION = /\uE200cite(?:\uE202[^\uE200\uE201\uE202\r\n]+)+\uE201/gu;

/**
 * Provider citation markers contain response-local source ids rather than
 * URLs the console can resolve. Do not expose those control characters as
 * text. A trailing marker is also hidden while its remaining bytes stream in.
 */
export function hideProviderCitationMarkers(children: string): string {
  const withoutCompleteMarkers = children.replace(COMPLETE_PROVIDER_CITATION, "");
  const markerStart = withoutCompleteMarkers.lastIndexOf("\uE200");
  if (markerStart === -1) return withoutCompleteMarkers;

  const trailingMarker = withoutCompleteMarkers.slice(markerStart + 1);
  const isPartialLabel = "cite".startsWith(trailingMarker);
  const isPartialCitation = /^cite(?:\uE202[^\uE200\uE201\r\n]*)*$/u.test(trailingMarker);
  return isPartialLabel || isPartialCitation
    ? withoutCompleteMarkers.slice(0, markerStart)
    : withoutCompleteMarkers;
}

export const MessageResponse = memo(
  ({ className, children, components, ...props }: MessageResponseProps) => {
    const content = typeof children === "string"
      ? normalizeMathDelimiters(hideIncompleteMarkdownLink(slackLinksToMarkdown(hideProviderCitationMarkers(children))))
      : children;
    if (typeof content === "string" && content.trim().length === 0) return null;
    const animated = props.isAnimating === true && typeof content === "string" && content.length <= MAX_ANIMATED_REPLY_CHARS;

    return <MessageSelection><Streamdown
      animated={animated ? streamingAnimation : false}
      className={cn(
        // Streamdown already gives fenced code one complete surface, including
        // its label and actions. Size that surface instead of decorating every
        // nested `pre`, which produces a stack of borders and rounded boxes.
        "size-full text-left [&>*:first-child]:mt-0 [&>*:last-child]:mb-0 [&_[data-streamdown=code-block]]:mx-auto [&_[data-streamdown=code-block]]:w-full [&_[data-streamdown=code-block]]:max-w-2xl [&_[data-streamdown=code-block]]:gap-0 [&_[data-streamdown=code-block]]:overflow-hidden [&_[data-streamdown=code-block]]:p-0 [&_[data-streamdown=code-block-header]]:px-3 [&_[data-streamdown=code-block-actions]]:gap-0.5 [&_[data-streamdown=code-block-actions]]:rounded-none [&_[data-streamdown=code-block-actions]]:border-0 [&_[data-streamdown=code-block-actions]]:bg-transparent [&_[data-streamdown=code-block-actions]]:p-0 [&_[data-streamdown=code-block-actions]]:backdrop-blur-none [&_[data-streamdown=code-block-actions]_button]:inline-flex [&_[data-streamdown=code-block-actions]_button]:size-8 [&_[data-streamdown=code-block-actions]_button]:items-center [&_[data-streamdown=code-block-actions]_button]:justify-center [&_[data-streamdown=code-block-actions]_button]:rounded-lg [&_[data-streamdown=code-block-actions]_button]:p-0 [&_[data-streamdown=code-block-actions]_button:hover]:bg-muted [&_[data-streamdown=code-block-actions]_svg]:size-4 [&_[data-streamdown=code-block-body]]:rounded-none [&_[data-streamdown=code-block-body]]:border-0 [&_[data-streamdown=code-block-body]]:border-t [&_[data-streamdown=code-block-body]]:bg-background [&_pre]:overflow-x-auto [&_pre_code]:text-left",
        className
      )}
      components={{
        ...markdownTypographyComponents,
        ...markdownTableComponents,
        ...markdownCodeBlockComponents,
        ...components,
      }}
      plugins={streamdownPlugins}
      {...props}
    >
      {content}
    </Streamdown></MessageSelection>;
  },
  (prevProps, nextProps) =>
    prevProps.children === nextProps.children &&
    nextProps.isAnimating === prevProps.isAnimating
);

MessageResponse.displayName = "MessageResponse";

export type MessageToolbarProps = ComponentProps<"div">;

export const MessageToolbar = ({
  className,
  children,
  ...props
}: MessageToolbarProps) => (
  <div
    className={cn(
      "mt-4 flex w-full items-center justify-between gap-4",
      className
    )}
    {...props}
  >
    {children}
  </div>
);
