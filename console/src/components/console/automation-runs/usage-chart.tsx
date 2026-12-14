import { ColumnChart } from "@/components/ui/column-chart";

export interface UsageDay {
  date: Date;
  count: number;
}

/**
 * Runs per day as a bar per day. Bars are sized against the space above the
 * day labels only, so a full bar cannot push its column past the baseline.
 */
export function UsageChart({ days }: { days: UsageDay[] }) {
  return (
    <ColumnChart
      label="Runs per day"
      bars={days.map((day) => ({
        key: day.date.toISOString(),
        label: day.date.getDate(),
        value: day.count,
        hint: `${day.date.toLocaleDateString()}: ${day.count} ${day.count === 1 ? "run" : "runs"}`,
      }))}
    />
  );
}

/** The days of the chosen period, each with how many runs fell on it. */
export function usageDays(since: Date, runs: { createdAt: string }[]): UsageDay[] {
  const length = Math.min(31, Math.floor((Date.now() - since.getTime()) / 86_400_000) + 1);
  return Array.from({ length }, (_, index) => {
    const day = new Date(since);
    day.setDate(day.getDate() + index);
    return {
      date: day,
      count: runs.filter((item) => new Date(item.createdAt).toDateString() === day.toDateString()).length,
    };
  });
}
