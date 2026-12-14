"use client";

import type { ReactNode } from "react";
import { Hint } from "@/components/ui/hint";
import { cn } from "@/lib/utils";

// Chat reply charts, coloured by the --series-N palette in order.

interface ChartSeries {
  name: string;
  values: readonly number[];
}

interface ChartPoint {
  label: string;
  value: number;
}

function seriesColor(index: number): string {
  return `var(--series-${index + 1})`;
}

const compact = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });

/** A compact value with its unit, such as 4.2M. */
function formatValue(value: number, unit?: string | null): string {
  return `${compact.format(value)}${unit ? ` ${unit}` : ""}`;
}

/** A round number at or above the value, for axis ends and steps. */
function niceMax(value: number): number {
  if (value <= 0) return 1;
  const power = 10 ** Math.floor(Math.log10(value));
  const step = [1, 2, 2.5, 5, 10].find((candidate) => candidate * power >= value) ?? 10;
  return step * power;
}

interface ValueScale {
  low: number;
  high: number;
  /** Tick values, top first; zero is always one of them. */
  ticks: number[];
}

/** An axis that spans zero and every value. */
function valueScale(values: readonly number[]): ValueScale {
  const top = Math.max(0, ...values);
  const bottom = Math.min(0, ...values);
  if (bottom === 0) {
    const high = niceMax(top);
    return { low: 0, high, ticks: [4, 3, 2, 1, 0].map((step) => (high / 4) * step) };
  }
  // Below zero: round steps out from zero to both ends.
  const step = niceMax((top - bottom) / 4);
  const first = Math.floor(bottom / step);
  const last = Math.ceil(top / step);
  const ticks = Array.from({ length: last - first + 1 }, (_, index) => (last - index) * step);
  return { low: first * step, high: last * step, ticks };
}

/** A value's distance up the axis, in percent. */
function position(scale: ValueScale, value: number): number {
  return ((value - scale.low) / (scale.high - scale.low)) * 100;
}

function finite(values: readonly number[]): number[] {
  return values.map((value) => (Number.isFinite(value) ? value : 0));
}

/** Series names by colour, for two or more series. */
function ChartLegend({ names }: { names: readonly string[] }) {
  if (names.length < 2) return null;
  return (
    <ul className="flex flex-wrap items-center gap-x-4 gap-y-1">
      {names.map((name, index) => (
        <li className="flex min-w-0 items-center gap-1.5 text-caption text-puffle-muted" key={`${index}:${name}`}>
          <span aria-hidden="true" className="size-2 shrink-0 rounded-[2px]" style={{ background: seriesColor(index) }} />
          <span className="truncate">{name}</span>
        </li>
      ))}
    </ul>
  );
}

/** The value axis and grid lines, the zero line darker. */
function ValueAxis({ ticks, unit, children }: { ticks: readonly number[]; unit?: string | null; children: ReactNode }) {
  return (
    <div className="flex gap-2">
      <div aria-hidden="true" className="flex h-44 w-10 shrink-0 flex-col justify-between text-right">
        {ticks.map((tick) => <span className="-translate-y-1/2 text-caption leading-none text-puffle-muted first:translate-y-0 last:-translate-y-full" key={tick}>{formatValue(tick, unit)}</span>)}
      </div>
      <div className="relative h-44 min-w-0 flex-1">
        <div aria-hidden="true" className="pointer-events-none absolute inset-0 flex flex-col justify-between">
          {ticks.map((tick) => <span className={cn("block h-px w-full", tick === 0 ? "bg-border" : "bg-border/50")} key={tick} />)}
        </div>
        {children}
      </div>
    </div>
  );
}

/** Labels under the plot. */
function CategoryAxis({ labels }: { labels: readonly string[] }) {
  return (
    <div aria-hidden="true" className="flex pl-12">
      {labels.map((label, index) => (
        <span className="min-w-0 flex-1 truncate px-0.5 pt-1.5 text-center text-caption text-puffle-muted" key={`${index}:${label}`}>{label}</span>
      ))}
    </div>
  );
}

/** Side-by-side bars per label, one per series. */
export function GroupedBarChart({ labels, series, unit }: { labels: readonly string[]; series: readonly ChartSeries[]; unit?: string | null }) {
  const shown = series.slice(0, 8);
  const scale = valueScale(shown.flatMap((item) => finite(item.values)));
  return (
    <figure aria-label="Bar chart" className="flex flex-col gap-3">
      <ValueAxis ticks={scale.ticks} unit={unit}>
        <div className="absolute inset-0 flex items-end">
          {labels.map((label, column) => (
            <div className="flex h-full min-w-0 flex-1 justify-center" key={`${column}:${label}`}>
              {/* Bars keep 12% of their own column clear on each side. */}
              <div className="flex h-full w-[76%] items-end justify-center gap-[min(2px,4%)]">
                {shown.map((item, index) => {
                  const value = finite(item.values)[column] ?? 0;
                  // Each bar runs from the zero line up or down to its value.
                  const from = position(scale, Math.min(0, value));
                  return (
                    <Hint key={item.name} label={`${label} · ${item.name}: ${formatValue(value, unit)}`}>
                      <div
                        className={cn("relative max-w-4 min-w-0 flex-1", value < 0 ? "rounded-b-[4px]" : "rounded-t-[4px]", "opacity-90 transition-opacity hover:opacity-100")}
                        style={{ background: seriesColor(index), bottom: `${from}%`, height: `${position(scale, Math.max(0, value)) - from}%` }}
                      />
                    </Hint>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      </ValueAxis>
      <CategoryAxis labels={labels} />
      <ChartLegend names={shown.map((item) => item.name)} />
    </figure>
  );
}

/** One line per series; `area` fills between each line and zero. */
export function LineChart({ labels, series, unit, area = false }: { labels: readonly string[]; series: readonly ChartSeries[]; unit?: string | null; area?: boolean }) {
  const shown = series.slice(0, 8);
  const scale = valueScale(shown.flatMap((item) => finite(item.values)));
  const count = Math.max(1, labels.length);
  // Points sit at each column's centre.
  const x = (index: number) => ((index + 0.5) / count) * 100;
  const y = (value: number) => 100 - position(scale, value);
  return (
    <figure aria-label="Line chart" className="flex flex-col gap-3">
      <ValueAxis ticks={scale.ticks} unit={unit}>
        <svg aria-hidden="true" className="absolute inset-0 size-full overflow-visible" preserveAspectRatio="none" viewBox="0 0 100 100">
          {shown.map((item, index) => {
            const values = finite(item.values).slice(0, count);
            const line = values.map((value, point) => `${x(point)},${y(value)}`).join(" ");
            return (
              <g key={item.name}>
                {area && values.length > 1 && (
                  <polygon fill={seriesColor(index)} fillOpacity={0.12} points={`${x(0)},${y(0)} ${line} ${x(values.length - 1)},${y(0)}`} />
                )}
                <polyline fill="none" points={line} stroke={seriesColor(index)} strokeLinejoin="round" strokeWidth={2} vectorEffect="non-scaling-stroke" />
                {/* A lone value has no segment, so it shows as a dot. */}
                {values.length === 1 && (
                  <line stroke={seriesColor(index)} strokeLinecap="round" strokeWidth={6} vectorEffect="non-scaling-stroke" x1={x(0)} x2={x(0)} y1={y(values[0]!)} y2={y(values[0]!)} />
                )}
              </g>
            );
          })}
        </svg>
        <div className="absolute inset-0 flex">
          {labels.map((label, column) => (
            <Hint
              key={`${column}:${label}`}
              label={<span className="flex flex-col gap-0.5"><span className="font-medium">{label}</span>{shown.map((item) => <span key={item.name}>{item.name}: {formatValue(finite(item.values)[column] ?? 0, unit)}</span>)}</span>}
            >
              <div className="group relative h-full min-w-0 flex-1">
                <span aria-hidden="true" className="absolute inset-y-0 left-1/2 w-px bg-border opacity-0 transition-opacity group-hover:opacity-100" />
              </div>
            </Hint>
          ))}
        </div>
      </ValueAxis>
      <CategoryAxis labels={labels} />
      <ChartLegend names={shown.map((item) => item.name)} />
    </figure>
  );
}

/** Parts of a whole as a ring. */
export function DonutChart({ slices, unit }: { slices: readonly ChartPoint[]; unit?: string | null }) {
  const shown = slices.slice(0, 8).map((slice) => ({ ...slice, value: Math.max(0, Number.isFinite(slice.value) ? slice.value : 0) }));
  const total = shown.reduce((sum, slice) => sum + slice.value, 0);
  const radius = 42;
  const circumference = 2 * Math.PI * radius;
  const gap = shown.length > 1 ? 2 : 0;
  let offset = 0;
  return (
    <figure aria-label="Donut chart" className="flex flex-wrap items-center gap-6">
      <svg aria-hidden="true" className="size-36 shrink-0 -rotate-90" viewBox="0 0 100 100">
        <circle cx={50} cy={50} fill="none" r={radius} stroke="var(--border)" strokeOpacity={0.5} strokeWidth={14} />
        {total > 0 && shown.map((slice, index) => {
          const length = (slice.value / total) * circumference;
          const dash = Math.max(0, length - gap);
          const start = offset;
          offset += length;
          return (
            <Hint key={`${index}:${slice.label}`} label={`${slice.label}: ${formatValue(slice.value, unit)} (${Math.round((slice.value / total) * 100)}%)`}>
              <circle
                className="cursor-default transition-opacity hover:opacity-80"
                cx={50}
                cy={50}
                fill="none"
                r={radius}
                stroke={seriesColor(index)}
                strokeDasharray={`${dash} ${circumference - dash}`}
                strokeDashoffset={-start}
                strokeWidth={14}
              />
            </Hint>
          );
        })}
      </svg>
      <ul className="flex min-w-0 flex-1 flex-col gap-1.5">
        {shown.map((slice, index) => (
          <li className="flex min-w-0 items-center gap-2 text-body" key={`${index}:${slice.label}`}>
            <span aria-hidden="true" className="size-2 shrink-0 rounded-[2px]" style={{ background: seriesColor(index) }} />
            <span className="min-w-0 flex-1 truncate text-puffle">{slice.label}</span>
            <span className="shrink-0 tabular-nums text-puffle-muted">{formatValue(slice.value, unit)}</span>
            <span className="w-10 shrink-0 text-right tabular-nums text-puffle-muted">{total > 0 ? `${Math.round((slice.value / total) * 100)}%` : "0%"}</span>
          </li>
        ))}
      </ul>
    </figure>
  );
}

interface ScatterSeries {
  name: string;
  points: readonly (readonly number[])[];
}

/** Points by two measures, up to three series. */
export function ScatterChart({ series, xLabel, yLabel, unit }: { series: readonly ScatterSeries[]; xLabel?: string | null; yLabel?: string | null; unit?: string | null }) {
  const shown = series.slice(0, 3);
  const points = shown.flatMap((item) => item.points.filter((point) => Number.isFinite(point[0]) && Number.isFinite(point[1])));
  const xScale = valueScale(points.map((point) => point[0]));
  const yScale = valueScale(points.map((point) => point[1]));
  return (
    <figure aria-label="Scatter chart" className="flex flex-col gap-3">
      {yLabel && <span className="text-caption text-puffle-muted">{yLabel}</span>}
      <ValueAxis ticks={yScale.ticks} unit={unit}>
        <div className="absolute inset-0">
          {/* The x zero line, when x runs below zero. */}
          {xScale.low < 0 && <span aria-hidden="true" className="absolute inset-y-0 w-px bg-border" style={{ left: `${position(xScale, 0)}%` }} />}
          {shown.map((item, index) => item.points.map((point, at) => {
            const [px, py] = [point[0] ?? 0, point[1] ?? 0];
            if (!Number.isFinite(px) || !Number.isFinite(py)) return null;
            return (
              <Hint key={`${index}:${at}`} label={`${item.name}: ${formatValue(px)}, ${formatValue(py, unit)}`}>
                <span
                  className="absolute size-2.5 -translate-x-1/2 translate-y-1/2 rounded-full ring-2 ring-background"
                  style={{ background: seriesColor(index), left: `${position(xScale, px)}%`, bottom: `${position(yScale, py)}%` }}
                />
              </Hint>
            );
          }))}
        </div>
      </ValueAxis>
      <div aria-hidden="true" className="flex justify-between pl-12 text-caption text-puffle-muted">
        {[...xScale.ticks].reverse().map((tick) => <span key={tick}>{formatValue(tick)}</span>)}
      </div>
      {xLabel && <span className="text-center text-caption text-puffle-muted">{xLabel}</span>}
      <ChartLegend names={shown.map((item) => item.name)} />
    </figure>
  );
}

/** Narrowing steps with the share that carries on. */
export function FunnelChart({ steps, unit }: { steps: readonly ChartPoint[]; unit?: string | null }) {
  const values = steps.map((step) => Math.max(0, Number.isFinite(step.value) ? step.value : 0));
  const max = Math.max(1, ...values);
  return (
    <figure aria-label="Funnel" className="flex flex-col gap-1">
      {steps.map((step, index) => {
        const value = values[index];
        const previous = values[index - 1] ?? 0;
        return (
          <div className="flex flex-col gap-1" key={`${index}:${step.label}`}>
            {previous > 0 && (
              <span className="pl-28 text-caption text-puffle-muted">{Math.round((value / previous) * 1000) / 10}% carry on</span>
            )}
            <div className="flex items-center gap-3">
              <span className="w-24 shrink-0 truncate text-body text-puffle">{step.label}</span>
              <Hint label={`${step.label}: ${formatValue(value, unit)}`}>
                <div className="h-6 min-w-0 flex-1">
                  <div className="h-full rounded-[4px] opacity-90" style={{ background: seriesColor(0), width: `${Math.max(2, (value / max) * 100)}%` }} />
                </div>
              </Hint>
              <span className="w-14 shrink-0 text-right text-body tabular-nums text-puffle">{formatValue(value, unit)}</span>
            </div>
          </div>
        );
      })}
    </figure>
  );
}
