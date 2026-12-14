import { useEffect, useState, type ReactNode } from "react";
import { Hint } from "@/components/ui/hint";
import { MicroText } from "@/components/ui/typography";
import { cn } from "@/lib/utils";

interface ColumnChartBar {
  key: string;
  label: ReactNode;
  value: number;
  hint: string;
}

/** One bar per value, for automation usage and chat charts. */
export function ColumnChart({ bars, label, showValues = false }: {
  bars: readonly ColumnChartBar[];
  label: string;
  /** Prints each value past the end of its bar. */
  showValues?: boolean;
}) {
  const values = bars.map((bar) => bar.value);
  const low = Math.min(0, ...values);
  const span = Math.max(1, Math.max(0, ...values) - low);
  // Share of the plot the bars may fill; the rest holds printed values.
  const fill = showValues ? 80 : 95;
  // Values below zero hang from a zero line.
  const signed = low < 0;
  const scale = signed ? 2 * fill - 100 : fill;
  const zero = signed ? (-low / span) * scale + 100 - fill : 0;
  // Bars grow from the baseline on first paint.
  const [grown, setGrown] = useState(false);
  useEffect(() => {
    const frame = requestAnimationFrame(() => setGrown(true));
    return () => cancelAnimationFrame(frame);
  }, []);
  return (
    // A signed chart clips the zero line's overhang at its outer edges.
    <div aria-label={label} className={cn("flex h-40 items-end gap-1 border-b border-border", signed && "overflow-x-clip")}>
      {bars.map((bar) => {
        const below = bar.value < 0;
        return (
          <div className="flex h-full min-w-0 flex-1 flex-col gap-2" key={bar.key}>
            {/* A bar below zero stacks downwards: spacer, bar, then its value. */}
            <div className={cn("flex min-h-0 flex-1 flex-col justify-end", signed && "relative", below && "flex-col-reverse")}>
              {signed && <span aria-hidden="true" className="absolute -inset-x-0.5 h-px bg-border" style={{ bottom: `${zero}%` }} />}
              {showValues && <MicroText className={cn("truncate pb-1 text-center text-puffle", below && "pb-0 pt-1")}>{bar.value}</MicroText>}
              <Hint label={bar.hint}>
                <div
                  className="flex min-h-1.5 flex-col justify-end transition-[height] duration-500 ease-out motion-reduce:transition-none"
                  style={{ height: grown ? `${(Math.abs(bar.value) / span) * scale}%` : 0 }}
                >
                  {/* Console accent; an empty bar is a neutral baseline. */}
                  <div
                    className={cn(
                      below ? "rounded-b" : "rounded-t",
                      "transition-opacity",
                      bar.value !== 0
                        ? "h-full bg-[#404040] opacity-85 hover:opacity-100 dark:bg-[#D9D9D9]"
                        : "h-px bg-tray dark:bg-border",
                    )}
                  />
                </div>
              </Hint>
              {signed && <div aria-hidden="true" className="shrink-0" style={{ height: `${below ? 100 - zero : zero}%` }} />}
            </div>
            <MicroText className="truncate pb-1 text-center">{bar.label}</MicroText>
          </div>
        );
      })}
    </div>
  );
}
