import type { ReactNode } from "react"
import { cn } from "@/lib/utils"

export interface DataColumn<T> {
  key: string
  /** A Tailwind width class, e.g. "w-[44%]", so columns line up across tables. */
  width?: string
  header: ReactNode
  align?: "left" | "center" | "right"
  /** Extra classes for this column's cells. */
  cellClassName?: string
  /** False for a column of controls, which waits empty rather than as a bar. */
  skeleton?: boolean
  render: (row: T) => ReactNode
}

/**
 * The console's list: column headings over one row per record, ruled off by a
 * single line under the head and nothing between the rows, so the list reads
 * as one surface the full width of the pane. Both the automations list and a
 * single automation's sessions are built from this, so they read the same.
 */
export function DataTable<T>({
  columns,
  rows,
  rowKey,
  rowClassName,
  onRowClick,
  loading = false,
  loadingRows = 6,
  minWidth = "min-w-[760px]",
  bleed = false,
  className,
}: {
  columns: DataColumn<T>[]
  rows: readonly T[]
  rowKey: (row: T) => string
  /** Anything one row says about itself, such as standing out from the rest. */
  rowClassName?: (row: T) => string | undefined
  /**
   * What clicking anywhere in a row does. A control inside a cell that does
   * something else of its own stops the click from reaching here.
   */
  onRowClick?: (row: T) => void
  /** Draws the table's own shape while the rows are on their way. */
  loading?: boolean
  /** How many rows the waiting shape has. */
  loadingRows?: number
  minWidth?: string
  /** Reaches the edges of the pane, so the head's rule spans the column. */
  bleed?: boolean
  className?: string
}) {
  const align = (column: DataColumn<T>) =>
    column.align === "center" ? "text-center" : column.align === "right" ? "text-right" : undefined
  return (
    // A negative margin alone does not widen a full-width box, so the bleeding
    // wrapper asks for the padding back in its width as well.
    <div
      aria-busy={loading || undefined}
      className={cn("w-full overflow-x-auto", bleed && "mx-[calc(var(--pane-gutter,2.5rem)*-1)] w-[calc(100%+2*var(--pane-gutter,2.5rem))]", className)}
    >
      <table className={cn("w-full table-fixed border-collapse text-left", minWidth)}>
        <thead className="text-action text-[#3F3F3F] dark:text-neutral-300">
          <tr className="border-b border-[#E9E9E9] dark:border-border">
            {columns.map((column, index) => (
              <th
                className={cn(
                  "whitespace-nowrap px-3 pb-1.5 pt-0 font-medium",
                  bleed && (index === 0 ? "pl-[var(--pane-gutter,2.5rem)]" : index === columns.length - 1 ? "pr-[var(--pane-gutter,2.5rem)]" : undefined),
                  column.width,
                  align(column),
                )}
                key={column.key}
              >
                {column.header}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {loading
            ? Array.from({ length: loadingRows }, (_, row) => (
                <tr className="h-8" key={`waiting-${row}`}>
                  {columns.map((column, index) => (
                    <td
                      className={cn(
                        "px-3 py-0",
                        bleed && (index === 0 ? "pl-[var(--pane-gutter,2.5rem)]" : index === columns.length - 1 ? "pr-[var(--pane-gutter,2.5rem)]" : undefined),
                        column.width,
                      )}
                      key={column.key}
                    >
                      {/* Each column waits at its own width, so the shape that
                          arrives is the shape that was already there. */}
                      {column.skeleton !== false && <span
                        className={cn(
                          "block h-3 animate-pulse rounded-full bg-tray",
                          index === 0 ? "w-[42%]" : index === columns.length - 1 ? "w-16" : "w-[58%]",
                          column.align === "right" && "ml-auto",
                          column.align === "center" && "mx-auto",
                        )}
                        style={{ animationDelay: `${row * 90}ms` }}
                      />}
                    </td>
                  ))}
                </tr>
              ))
            : rows.map((row) => (
            <tr
              // The console's own hover wash, with its value written out for
              // surfaces that do not load console.css.
              className={cn(
                "group h-8 transition-colors hover:bg-[var(--hover,rgba(15,18,25,0.04))]",
                onRowClick && "cursor-pointer",
                rowClassName?.(row),
              )}
              key={rowKey(row)}
              onClick={onRowClick && (() => onRowClick(row))}
            >
              {columns.map((column, index) => (
                <td
                  className={cn(
                    "max-w-0 whitespace-nowrap px-3 py-0 text-body text-[#7A7979] dark:text-muted-foreground",
                    bleed && (index === 0 ? "pl-[var(--pane-gutter,2.5rem)]" : index === columns.length - 1 ? "pr-[var(--pane-gutter,2.5rem)]" : undefined),
                    align(column),
                    column.cellClassName,
                  )}
                  key={column.key}
                >
                  {column.render(row)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
