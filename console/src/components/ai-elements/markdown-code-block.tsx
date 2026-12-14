"use client";

import { Button } from "@/components/ui/button";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { CheckIcon, CopyIcon, DownloadIcon } from "@/components/ui/icons";
import { useToast } from "@/components/ui/toast-indicator";
import type { ComponentProps, HTMLAttributes, ReactElement, ReactNode } from "react";
import {
  isValidElement,
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { BundledLanguage, ThemedToken } from "shiki";
import type { Streamdown } from "streamdown";
import { highlightCode } from "./code-block";

type StreamdownComponents = NonNullable<ComponentProps<typeof Streamdown>["components"]>;
type ExtraProps = { node?: unknown };

export type MarkdownPreProps = HTMLAttributes<HTMLPreElement> & ExtraProps;

const LANGUAGE_EXTENSIONS: Record<string, string> = {
  javascript: "js",
  js: "js",
  typescript: "ts",
  ts: "ts",
  tsx: "tsx",
  jsx: "jsx",
  python: "py",
  py: "py",
  html: "html",
  css: "css",
  json: "json",
  diff: "diff",
  patch: "patch",
  bash: "sh",
  sh: "sh",
  shell: "sh",
  zsh: "sh",
  rust: "rs",
  rs: "rs",
  go: "go",
  golang: "go",
  sql: "sql",
  yaml: "yaml",
  yml: "yml",
  markdown: "md",
  md: "md",
  c: "c",
  cpp: "cpp",
  csharp: "cs",
  cs: "cs",
  java: "java",
  ruby: "rb",
  php: "php",
  swift: "swift",
  kotlin: "kt",
  xml: "xml",
  dockerfile: "dockerfile",
  toml: "toml",
};

const extractText = (node: ReactNode): string => {
  if (typeof node === "string") return node;
  if (typeof node === "number") return String(node);
  if (!node) return "";
  if (Array.isArray(node)) {
    return node.map(extractText).join("");
  }
  if (isValidElement(node)) {
    const props = node.props as { children?: ReactNode };
    if (props?.children) {
      return extractText(props.children);
    }
  }
  return "";
};

const getLanguageFromChildren = (
  children: ReactNode,
  className?: string
): string => {
  if (isValidElement(children)) {
    const childClass = (children.props as { className?: string })?.className ?? "";
    const match = (childClass || className || "").match(/language-([a-zA-Z0-9_-]+)/);
    if (match) return match[1];
  }
  const match = (className || "").match(/language-([a-zA-Z0-9_-]+)/);
  if (match) return match[1];
  return "plaintext";
};

// Shiki bitflags
const isItalic = (fontStyle: number | undefined) => fontStyle && fontStyle & 1;
const isBold = (fontStyle: number | undefined) => fontStyle && fontStyle & 2;
const isUnderline = (fontStyle: number | undefined) => fontStyle && fontStyle & 4;

const TokenSpan = ({ token }: { token: ThemedToken }) => (
  <span
    className="dark:!bg-[var(--shiki-dark-bg)] dark:!text-[var(--shiki-dark)]"
    style={{
      backgroundColor: token.bgColor,
      color: token.color,
      fontStyle: isItalic(token.fontStyle) ? "italic" : undefined,
      fontWeight: isBold(token.fontStyle) ? "bold" : undefined,
      textDecoration: isUnderline(token.fontStyle) ? "underline" : undefined,
      ...token.htmlStyle,
    }}
  >
    {token.content}
  </span>
);

export const MarkdownPre = ({
  children,
  className,
  node: _node,
  ...props
}: MarkdownPreProps) => {
  const [copied, setCopied] = useState(false);
  const { showToast } = useToast();
  const rawCode = useMemo(() => {
    const text = extractText(children);
    return text.endsWith("\n") ? text.slice(0, -1) : text;
  }, [children]);

  const language = useMemo(
    () => getLanguageFromChildren(children, className),
    [children, className]
  );
  type HighlightedCode = {
    tokens: ThemedToken[][];
    bg: string;
    fg: string;
  };
  const highlightKey = `${language}:${rawCode}`;
  const highlightedSync = useMemo(
    () => highlightCode(rawCode, language as BundledLanguage),
    [rawCode, language]
  );
  const [highlightedAsync, setHighlightedAsync] = useState<{
    key: string;
    result: HighlightedCode;
  } | null>(null);

  useEffect(() => {
    if (highlightedSync) {
      return;
    }

    let cancelled = false;
    highlightCode(
      rawCode,
      language as BundledLanguage,
      (result) => {
        if (!cancelled && result) {
          setHighlightedAsync({ key: highlightKey, result });
        }
      }
    );
    return () => {
      cancelled = true;
    };
  }, [highlightKey, highlightedSync, rawCode, language]);

  const highlighted = highlightedAsync?.key === highlightKey
    ? highlightedAsync.result
    : highlightedSync;

  const [copyFailed, setCopyFailed] = useState(false);

  const copyCode = useCallback(async () => {
    if (!rawCode) return;
    setCopyFailed(false);
    try {
      await navigator.clipboard.writeText(rawCode);
      setCopied(true);
      showToast("Code copied", "success");
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
      setCopyFailed(true);
      showToast("Failed to copy code", "error");
    }
  }, [rawCode, showToast]);

  const downloadCode = useCallback(() => {
    if (!rawCode) return;
    const ext = LANGUAGE_EXTENSIONS[language.toLowerCase()] ?? "txt";
    const filename = `code-snippet.${ext}`;
    const blob = new Blob([rawCode], { type: "text/plain;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.setAttribute("href", url);
    link.setAttribute("download", filename);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  }, [rawCode, language]);

  const lines = useMemo(() => {
    if (highlighted?.tokens) {
      return highlighted.tokens;
    }
    return rawCode.split("\n").map((line) =>
      line === ""
        ? []
        : [
            {
              color: "inherit",
              content: line,
            } as ThemedToken,
          ]
    );
  }, [highlighted, rawCode]);

  return (
    <div className="group/code relative my-4 w-full overflow-hidden rounded-[10px] border border-black/[0.06] bg-card dark:border-white/10">
      <div className="pointer-events-none absolute top-1.5 right-1.5 z-10 flex items-center gap-px rounded-[8px] border border-black/[0.06] bg-card p-px opacity-0 shadow-xs dark:border-white/10 transition-opacity focus-within:pointer-events-auto focus-within:opacity-100 group-hover/code:pointer-events-auto group-hover/code:opacity-100 [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100">
        <TooltipProvider>
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                aria-label="Download code"
                className="size-6 rounded-[6px] text-muted-foreground hover:text-foreground"
                onClick={downloadCode}
                size="icon-sm"
                type="button"
                variant="ghost"
              >
                <DownloadIcon className="size-3.5" />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="top">
              <p>Download</p>
            </TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                aria-label={copyFailed ? "Copy failed" : copied ? "Copied" : "Copy code"}
                className="size-6 rounded-[6px] text-muted-foreground hover:text-foreground"
                onClick={copyCode}
                size="icon-sm"
                type="button"
                variant="ghost"
              >
                {copied ? (
                  <CheckIcon className="size-3.5 text-green-600 dark:text-green-400" />
                ) : (
                  <CopyIcon className="size-3.5" />
                )}
              </Button>
            </TooltipTrigger>
            <TooltipContent side="top">
              <p>{copyFailed ? "Copy failed" : copied ? "Copied!" : "Copy code"}</p>
            </TooltipContent>
          </Tooltip>
        </TooltipProvider>
      </div>

      <div className="relative w-full overflow-x-auto py-3 scrollbar-thin">
        <pre
          className={cn(
            "m-0 [font-family:'SF_Mono','Roboto_Mono',ui-monospace,SFMono-Regular,Menlo,Consolas,monospace] [&_code]:[font-family:inherit] text-[12px] leading-[18px] text-foreground",
            className
          )}
          {...props}
        >
          {/* The rows need a real table box. Left to an inline parent, the
              browser wraps them in anonymous inline-tables, and any text node
              that lands between two rows starts another one beside the first,
              so the lines end up in staggered columns. */}
          <code className="table">
            {lines.map((lineTokens, lineIdx) => (
              <div
                className="table-row text-[12px] leading-[18px]"
                key={`line-${lineIdx}`}
              >
                <span className="table-cell pr-16 pl-5">
                  {lineTokens.length === 0 ? (
                    "\n"
                  ) : (
                    lineTokens.map((token, tokenIdx) => (
                      <TokenSpan
                        key={`token-${lineIdx}-${tokenIdx}`}
                        token={token}
                      />
                    ))
                  )}
                </span>
              </div>
            ))}
          </code>
        </pre>
      </div>
    </div>
  );
};

export const markdownCodeBlockComponents: StreamdownComponents = {
  pre: MarkdownPre,
};
