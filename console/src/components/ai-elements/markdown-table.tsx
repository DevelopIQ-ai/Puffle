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
import type { ComponentProps, HTMLAttributes } from "react";
import { useCallback, useRef, useState } from "react";
import type { Streamdown } from "streamdown";

type StreamdownComponents = NonNullable<ComponentProps<typeof Streamdown>["components"]>;

export type MarkdownTableProps = HTMLAttributes<HTMLTableElement> & { node?: unknown };
export type MarkdownTableHeadProps = HTMLAttributes<HTMLTableSectionElement> & { node?: unknown };
export type MarkdownTableBodyProps = HTMLAttributes<HTMLTableSectionElement> & { node?: unknown };
export type MarkdownTableRowProps = HTMLAttributes<HTMLTableRowElement> & { node?: unknown };
export type MarkdownTableHeaderCellProps = HTMLAttributes<HTMLTableCellElement> & { node?: unknown };
export type MarkdownTableCellProps = HTMLAttributes<HTMLTableCellElement> & { node?: unknown };

export const MarkdownTableContainer = ({
  className,
  children,
  ...props
}: HTMLAttributes<HTMLDivElement>) => (
  <div
    className={cn(
      "group/table my-4 w-full overflow-hidden rounded-xl border border-border bg-card/60 shadow-xs transition-colors",
      className
    )}
    {...props}
  >
    {children}
  </div>
);

export const MarkdownTableWrapper = ({
  className,
  children,
  ...props
}: HTMLAttributes<HTMLDivElement>) => (
  <div
    className={cn("w-full overflow-x-auto scrollbar-thin", className)}
    {...props}
  >
    {children}
  </div>
);

export const MarkdownTable = ({
  className,
  children,
  node: _node,
  title,
  ...props
}: MarkdownTableProps) => {
  const tableRef = useRef<HTMLTableElement>(null);
  const [copied, setCopied] = useState(false);
  const { showToast } = useToast();
  const [copyFailed, setCopyFailed] = useState(false);

  const copyTableContent = useCallback(async () => {
    if (!tableRef.current) return;

    // Extract table as TSV for easy pasting into spreadsheets or text editors
    const rows = Array.from(tableRef.current.querySelectorAll("tr"));
    const text = rows
      .map((row) =>
        Array.from(row.querySelectorAll("th, td"))
          .map((cell) => cell.textContent?.trim() ?? "")
          .join("\t")
      )
      .join("\n");

    setCopyFailed(false);
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      showToast("Table copied", "success");
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
      setCopyFailed(true);
      showToast("Failed to copy table", "error");
    }
  }, [showToast]);

  const downloadTableAsCsv = useCallback(() => {
    if (!tableRef.current) return;

    const rows = Array.from(tableRef.current.querySelectorAll("tr"));
    const csvContent = rows
      .map((row) =>
        Array.from(row.querySelectorAll("th, td"))
          .map((cell) => {
            const raw = cell.textContent?.trim() ?? "";
            return `"${raw.replace(/"/g, '""')}"`;
          })
          .join(",")
      )
      .join("\n");

    const blob = new Blob([csvContent], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.setAttribute("href", url);
    link.setAttribute("download", "table-data.csv");
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  }, []);

  return (
    <MarkdownTableContainer>
      {/* The same bar a code block has: what it is on the left, download
          then copy on the right, so the two read as one family. */}
      <div className="flex h-10 items-center justify-between border-b border-border/50 bg-muted/30 px-4 text-caption">
        {title === undefined
          ? <span className="font-mono text-muted-foreground lowercase">table</span>
          : <span className="min-w-0 truncate font-medium text-foreground">{title}</span>}
        <div className="flex items-center gap-1">
          <TooltipProvider>
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  aria-label="Download CSV"
                  className="size-7 text-muted-foreground hover:text-foreground"
                  onClick={downloadTableAsCsv}
                  size="icon-sm"
                  type="button"
                  variant="ghost"
                >
                  <DownloadIcon className="size-3.5" />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="top">
                <p>Download CSV</p>
              </TooltipContent>
            </Tooltip>

            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  aria-label={copyFailed ? "Copy failed" : copied ? "Copied" : "Copy table data"}
                  className="size-7 text-muted-foreground hover:text-foreground"
                  onClick={copyTableContent}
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
                <p>{copyFailed ? "Copy failed" : copied ? "Copied!" : "Copy table"}</p>
              </TooltipContent>
            </Tooltip>
          </TooltipProvider>
        </div>
      </div>
      <MarkdownTableWrapper>
        <table
          className={cn(
            "w-full min-w-full border-collapse text-left text-chat",
            className
          )}
          ref={tableRef}
          {...props}
        >
          {children}
        </table>
      </MarkdownTableWrapper>
    </MarkdownTableContainer>
  );
};

export const MarkdownTableHead = ({
  className,
  node: _node,
  ...props
}: MarkdownTableHeadProps) => (
  <thead
    className={cn(
      "border-b border-border/50 text-muted-foreground",
      className
    )}
    {...props}
  />
);

export const MarkdownTableBody = ({
  className,
  node: _node,
  ...props
}: MarkdownTableBodyProps) => (
  <tbody
    className={cn(
      "divide-y divide-border/40 bg-transparent [&_tr:last-child]:border-0",
      className
    )}
    {...props}
  />
);

export const MarkdownTableRow = ({
  className,
  node: _node,
  ...props
}: MarkdownTableRowProps) => (
  <tr
    className={cn(
      "transition-colors hover:bg-muted/30 data-[state=selected]:bg-muted",
      className
    )}
    {...props}
  />
);

export const MarkdownTableHeaderCell = ({
  className,
  node: _node,
  ...props
}: MarkdownTableHeaderCellProps) => (
  <th
    className={cn(
      "px-4 py-2.5 text-left font-medium text-foreground first:pl-4 last:pr-4",
      className
    )}
    {...props}
  />
);

export const MarkdownTableCell = ({
  className,
  node: _node,
  ...props
}: MarkdownTableCellProps) => (
  <td
    className={cn(
      // First column as row labels.
      "px-4 py-2.5 align-middle text-foreground first:pl-4 first:font-medium last:pr-4",
      className
    )}
    {...props}
  />
);

export const markdownTableComponents: StreamdownComponents = {
  table: MarkdownTable,
  thead: MarkdownTableHead,
  tbody: MarkdownTableBody,
  tr: MarkdownTableRow,
  th: MarkdownTableHeaderCell,
  td: MarkdownTableCell,
};
