"use client";

import { ArrowRightIcon, ArrowUpRightIcon, ChevronDownIcon, ChevronUpIcon } from "@/components/ui/icons";
import { useState, type ReactNode } from "react";
import { z } from "zod";
import { MarkdownTable } from "@/components/ai-elements/markdown-table";
import { MessageResponse } from "@/components/ai-elements/message";
import { ImageViewer } from "@/components/console/image-viewer";
import { assistantMarkdownComponents } from "@/components/console/link-preview";
import { ActionButton } from "@/components/ui/action-button";
import { ColumnChart } from "@/components/ui/column-chart";
import { Notice } from "@/components/ui/notice";
import { StatusDot, type StatusDotTone } from "@/components/ui/status-dot";
import { StatusPill, statusToneText, type StatusPillTone } from "@/components/ui/status-pill";
import { cn } from "@/lib/utils";
import { PHOTO_MOSAIC_MAX, photoMosaicCell, photoMosaicGrid } from "../photo-mosaic";
import { DonutChart, FunnelChart, GroupedBarChart, LineChart, ScatterChart } from "./charts";
import { ChoicesField, CounterField, DateField, OpenUiForm, TextField } from "./forms";
import { iconName, OpenUiIcon } from "./icons";
import { useOpenUiSend } from "./openui-send";
import { action, createLibrary, defineComponent, tagSchemaId, useIsStreaming, useTriggerAction, type PromptOptions } from "./runtime";

/** OpenUI blocks for console replies; `props` key order is the argument order. */

/** Card frame, as on the receipt card. */
const chatCard = "not-prose flex w-full min-w-0 flex-col gap-4 rounded-lg border border-border bg-muted/30 p-4";

/** Outlined tile inside a card. */
const chatTile = "rounded-[8px] border border-border";

/** One-line markdown table cell with pipes escaped. */
function tableCell(value: string | number | null | undefined): string {
  return String(value ?? "").replace(/\r?\n/gu, " ").replace(/\|/gu, "\\|");
}

const tone = z.enum(["neutral", "positive", "negative", "warning"]);
const icon = iconName.optional();
tagSchemaId(iconName, "Icon");

const dotTone: Record<StatusPillTone, StatusDotTone> = {
  positive: "success",
  warning: "warning",
  negative: "danger",
  neutral: "muted",
};

const Text = defineComponent({
  name: "Text",
  description: "A paragraph of markdown inside a card.",
  props: z.object({ markdown: z.string() }),
  component: ({ props }) => <MessageResponse components={assistantMarkdownComponents}>{props.markdown}</MessageResponse>,
});

const Callout = defineComponent({
  name: "Callout",
  description: "One line the person must not miss, such as a failure or a needed action.",
  props: z.object({
    text: z.string(),
    tone: z.enum(["info", "success", "warning", "error"]).optional(),
    title: z.string().optional(),
  }),
  component: ({ props }) => <Notice title={props.title} tone={props.tone ?? "info"}>{props.text}</Notice>,
});

const Metric = defineComponent({
  name: "Metric",
  description: "One number and its label. detail is a short change such as \"+4.8%\"; tone colours the detail and the icon.",
  props: z.object({
    label: z.string(),
    value: z.union([z.string(), z.number()]),
    detail: z.string().optional(),
    tone: tone.optional(),
    icon,
  }),
  component: ({ props }) => (
    <div className="flex min-w-0 flex-col gap-1 bg-background px-4 py-3">
      <span className="flex min-w-0 items-baseline gap-2">
        <span className="truncate text-page-title text-puffle tabular-nums">{props.value}</span>
        {props.detail && <span className={cn("shrink-0 text-body", statusToneText[props.tone ?? "neutral"])}>{props.detail}</span>}
      </span>
      <span className="flex max-w-full items-center gap-1.5 text-caption text-puffle-muted [&_svg]:size-3.5 [&_svg]:shrink-0">
        <OpenUiIcon className={statusToneText[props.tone ?? "neutral"]} name={props.icon} />
        <span className="truncate">{props.label}</span>
      </span>
    </div>
  ),
});

const Metrics = defineComponent({
  name: "Metrics",
  description: "Two to four headline numbers in one strip, such as a dashboard's totals.",
  props: z.object({ items: z.array(Metric.ref) }),
  // Dividers are the border colour through a 1px gap.
  component: ({ props, renderNode }) => (
    <div className={cn(chatTile, "grid grid-cols-[repeat(auto-fit,minmax(150px,1fr))] gap-px overflow-hidden bg-border")}>{renderNode(props.items)}</div>
  ),
});

const StatusItem = defineComponent({
  name: "StatusItem",
  description: "One record and its state, such as a project, run or task. detail is one short line under the title.",
  props: z.object({
    title: z.string(),
    status: z.string(),
    tone: tone.optional(),
    detail: z.string().optional(),
  }),
  component: ({ props }) => (
    <div className="flex items-center gap-3 py-2.5">
      <StatusDot tone={dotTone[props.tone ?? "neutral"]} />
      <div className="min-w-0 flex-1">
        <p className="truncate text-body text-puffle">{props.title}</p>
        {props.detail && <p className="truncate text-caption text-puffle-muted">{props.detail}</p>}
      </div>
      <StatusPill className="shrink-0" tone={props.tone ?? "neutral"}>{props.status}</StatusPill>
    </div>
  ),
});

const StatusList = defineComponent({
  name: "StatusList",
  description: "Records with their states, one per row.",
  props: z.object({ items: z.array(StatusItem.ref) }),
  component: ({ props, renderNode }) => (
    <div className="flex flex-col divide-y divide-border">{renderNode(props.items)}</div>
  ),
});

const Table = defineComponent({
  name: "Table",
  description: "Rows of records under column headings. Each row lists one cell per column, in column order, and the first column names the row. title is two to four words saying what the table is, such as \"Price per seat\"; notes and units go in the markdown, not the table.",
  props: z.object({
    columns: z.array(z.string()),
    rows: z.array(z.array(z.union([z.string(), z.number()]))),
    title: z.string().optional(),
  }),
  // The chat's markdown table, with the title in its bar.
  component: ({ props }) => (
    // Keyed by title, so a title that streams in after the rows still reaches the bar.
    <MessageResponse components={{ table: (table) => <MarkdownTable {...table} title={props.title} /> }} key={props.title ?? ""}>
      {[
        `| ${props.columns.map(tableCell).join(" | ")} |`,
        `| ${props.columns.map(() => "---").join(" | ")} |`,
        ...props.rows.map((row) => `| ${props.columns.map((_, column) => tableCell(row[column])).join(" | ")} |`),
      ].join("\n")}
    </MessageResponse>
  ),
});

const Series = defineComponent({
  name: "Series",
  description: "One named run of numbers, paired with the chart's labels by position.",
  props: z.object({ name: z.string(), values: z.array(z.number()) }),
  component: () => null,
});

const Part = defineComponent({
  name: "Part",
  description: "One labelled number.",
  props: z.object({ label: z.string(), value: z.number() }),
  component: () => null,
});

const Points = defineComponent({
  name: "Points",
  description: "One named set of [x, y] pairs.",
  props: z.object({ name: z.string(), points: z.array(z.array(z.number())) }),
  component: () => null,
});

const seriesOf = (items: readonly { props: { name: string; values: number[] } }[] | null | undefined) =>
  (items ?? []).map((item) => ({ name: item.props.name, values: item.props.values ?? [] }));
const partsOf = (items: readonly { props: { label: string; value: number } }[] | null | undefined) =>
  (items ?? []).map((item) => item.props);

const BarChart = defineComponent({
  name: "BarChart",
  description: "Values compared across labels, such as tickets per day. One series: labels with values. Several: labels with series instead, drawn side by side. unit follows each value.",
  props: z.object({
    labels: z.array(z.string()),
    values: z.array(z.number()).optional(),
    unit: z.string().optional(),
    series: z.optional(z.array(Series.ref)),
  }),
  component: ({ props }) => props.series && props.series.length > 0
    ? <GroupedBarChart labels={props.labels} series={seriesOf(props.series)} unit={props.unit} />
    : (
      <ColumnChart
        label="Chart"
        showValues
        bars={props.labels.map((label, index) => {
          const value = props.values?.[index] ?? 0;
          return { key: `${index}:${label}`, label, value, hint: `${label}: ${value}${props.unit ? ` ${props.unit}` : ""}` };
        })}
      />
    ),
});

const LineChartBlock = defineComponent({
  name: "LineChart",
  description: "Change over time: one line per series across the labels. area fills under each line.",
  props: z.object({
    labels: z.array(z.string()),
    series: z.array(Series.ref),
    unit: z.string().optional(),
    area: z.boolean().optional(),
  }),
  component: ({ props }) => <LineChart area={props.area} labels={props.labels} series={seriesOf(props.series)} unit={props.unit} />,
});

const DonutChartBlock = defineComponent({
  name: "DonutChart",
  description: "Parts of one whole, at most eight, each with its value and share.",
  props: z.object({ parts: z.array(Part.ref), unit: z.string().optional() }),
  component: ({ props }) => <DonutChart slices={partsOf(props.parts)} unit={props.unit} />,
});

const Funnel = defineComponent({
  name: "Funnel",
  description: "Steps that narrow, such as visits, sign-ups, purchases, with the share that carries on between each.",
  props: z.object({ steps: z.array(Part.ref), unit: z.string().optional() }),
  component: ({ props }) => <FunnelChart steps={partsOf(props.steps)} unit={props.unit} />,
});

const ScatterChartBlock = defineComponent({
  name: "ScatterChart",
  description: "Items by two measures, such as spend against sales; at most three series.",
  props: z.object({
    series: z.array(Points.ref),
    xLabel: z.string().optional(),
    yLabel: z.string().optional(),
    unit: z.string().optional(),
  }),
  component: ({ props }) => (
    <ScatterChart
      series={(props.series ?? []).map((item) => ({ name: item.props.name, points: item.props.points ?? [] }))}
      unit={props.unit}
      xLabel={props.xLabel}
      yLabel={props.yLabel}
    />
  ),
});

const Button = defineComponent({
  name: "Button",
  description: "A next step the person can pick. @ToAssistant(\"message\") sends that message as theirs; @OpenUrl(\"https://...\") opens a link.",
  props: z.object({
    label: z.string(),
    action: action().optional(),
  }),
  component: function OpenUiButton({ props }) {
    const trigger = useTriggerAction();
    const streaming = useIsStreaming();
    return (
      <ActionButton className="max-w-full" disabled={streaming} onClick={() => void trigger(props.label, undefined, props.action)} size="sm" variant="chip">
        <span className="min-w-0 truncate">{props.label}</span>
        <ArrowRightIcon aria-hidden="true" className="shrink-0" />
      </ActionButton>
    );
  },
});

/** Buttons a row draws; the rest open as text links under "Show more". */
export const BUTTONS_SHOWN = 5;

/** The https link a button only opens, or null when it does anything else. */
export function buttonLinkUrl(action: unknown): string | null {
  const steps = (action as { steps?: unknown } | null | undefined)?.steps;
  if (!Array.isArray(steps) || steps.length !== 1) return null;
  const step = steps[0] as { type?: unknown; url?: unknown } | null;
  return step?.type === "open_url" && typeof step.url === "string" && step.url.startsWith("https://") ? step.url : null;
}

type ButtonNode = { props: { label: string; action?: unknown } };

/** A folded link: the chip's label type and colour, underlined, with an outward arrow. */
const foldedLink =
  "inline-flex min-w-0 max-w-full items-center gap-1 text-action text-puffle-muted underline decoration-[var(--puffle-border)] underline-offset-4 transition-colors hover:text-puffle hover:decoration-current [&_svg]:size-3.5 [&_svg]:shrink-0";

/** A row's buttons past the first few, as text links that open only once the reply is written; a step that is not a plain link, such as a reply, stays a button. */
export function FoldedButtonLinks({ items, renderButton, streaming }: { items: readonly ButtonNode[]; renderButton: (item: ButtonNode) => ReactNode; streaming: boolean }) {
  return (
    <div className="flex flex-wrap items-center gap-x-5 gap-y-2.5">
      {items.map((item, index) => {
        const url = buttonLinkUrl(item.props.action);
        if (url === null) return <span key={index}>{renderButton(item)}</span>;
        const label = <><span className="min-w-0 truncate">{item.props.label}</span><ArrowUpRightIcon aria-hidden="true" /></>;
        if (streaming) return <span aria-disabled="true" className={cn(foldedLink, "opacity-50")} key={index}>{label}</span>;
        return <a className={foldedLink} href={url} key={index} rel="noopener noreferrer" target="_blank">{label}</a>;
      })}
    </div>
  );
}

const Buttons = defineComponent({
  name: "Buttons",
  description: "A row of next steps, at the end of a reply.",
  props: z.object({ items: z.array(Button.ref) }),
  component: function OpenUiButtons({ props, renderNode }) {
    const [expanded, setExpanded] = useState(false);
    const streaming = useIsStreaming();
    const items: readonly ButtonNode[] = props.items ?? [];
    const rest = items.slice(BUTTONS_SHOWN);
    return (
      <div className="flex flex-col items-start gap-3">
        <div className="flex flex-wrap items-center gap-3">{renderNode(items.slice(0, BUTTONS_SHOWN))}</div>
        {expanded && rest.length > 0 && <FoldedButtonLinks items={rest} renderButton={renderNode} streaming={streaming} />}
        {rest.length > 0 && (
          <ActionButton aria-expanded={expanded} className="h-auto px-0" onClick={() => setExpanded(!expanded)} size="sm" variant="text">
            {expanded ? "Show fewer" : `Show ${rest.length} more`}
            {expanded ? <ChevronUpIcon aria-hidden="true" /> : <ChevronDownIcon aria-hidden="true" />}
          </ActionButton>
        )}
      </div>
    );
  },
});

const Tag = defineComponent({
  name: "Tag",
  description: "A short mark on a card, such as \"Free wifi\".",
  props: z.object({
    label: z.string(),
    tone: tone.optional(),
    icon,
  }),
  component: ({ props }) => (
    <StatusPill className="max-w-full gap-1 self-start [&_svg]:size-3 [&_svg]:shrink-0" tone={props.tone ?? "neutral"}>
      <OpenUiIcon name={props.icon} />
      <span className="min-w-0 truncate">{props.label}</span>
    </StatusPill>
  ),
});

/** An https photo through Puffle's image proxy, opened full size on click and hidden if it fails. */
function CardImage({ url, alt, className, onFailed }: { url: string; alt: string; className?: string; onFailed?: (url: string) => void }) {
  // A photo that failed on a half-streamed URL gets another try at the finished one.
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  if (failedUrl === url || !url.startsWith("https://")) return null;
  return (
    <ImageViewer
      alt={alt}
      className={cn("my-0 w-full rounded-[6px]", className)}
      onThumbnailError={() => {
        setFailedUrl(url);
        onFailed?.(url);
      }}
      src={`/api/link-preview/image?url=${encodeURIComponent(url)}`}
      thumbnailClassName="aspect-[16/10] size-full rounded-[6px] bg-muted object-cover"
      thumbnailLoading="lazy"
    />
  );
}

/** Photos as a mosaic laid out from the ones that loaded, so a failed photo leaves no gap. */
function GalleryPhotos({ urls }: { urls: readonly string[] }) {
  const [failed, setFailed] = useState<ReadonlySet<string>>(() => new Set());
  const shown = urls.filter((url) => !failed.has(url));
  const hide = (url: string) => setFailed((current) => new Set(current).add(url));
  if (shown.length === 1) return <CardImage alt="" className="aspect-video [&_img]:aspect-video" onFailed={hide} url={shown[0]!} />;
  return (
    <div className={photoMosaicGrid}>
      {shown.map((url, index) => (
        <CardImage alt="" className={cn("h-full min-h-0 [&_img]:aspect-auto", photoMosaicCell(shown.length, index))} key={url} onFailed={hide} url={url} />
      ))}
    </div>
  );
}

const RichCard = defineComponent({
  name: "RichCard",
  description: "One option to compare or pick, such as a hotel, product or tool. image is an https picture URL from a tool result; button is its one action.",
  props: z.object({
    title: z.string(),
    description: z.string().optional(),
    image: z.string().optional(),
    tag: z.optional(Tag.ref),
    button: z.optional(Button.ref),
  }),
  component: ({ props, renderNode }) => (
    <article className={cn(chatTile, "flex min-w-0 snap-start flex-col gap-3 p-3")}>
      {props.image && <CardImage alt={props.title} url={props.image} />}
      <div className="flex min-w-0 flex-col gap-1.5">
        {props.tag && renderNode(props.tag)}
        <p className="truncate text-item-title text-puffle">{props.title}</p>
        {props.description && <p className="line-clamp-3 text-body text-puffle-muted">{props.description}</p>}
      </div>
      {props.button && (
        <div className="mt-auto [&_[data-slot=action-button]]:w-full [&_[data-slot=action-button]]:justify-between">
          {renderNode(props.button)}
        </div>
      )}
    </article>
  ),
});

/** Grid columns for one to three cards, by the row's container width. */
const cardColumns: Record<number, string> = {
  // A lone card keeps card width.
  1: "max-w-[360px] grid-cols-1",
  2: "grid-cols-1 @min-[360px]:grid-cols-2",
  3: "grid-cols-1 @min-[360px]:grid-cols-2 @min-[528px]:grid-cols-3",
};

const Cards = defineComponent({
  name: "Cards",
  description: "Option cards side by side: up to three share the row, more scroll sideways.",
  props: z.object({ items: z.array(RichCard.ref) }),
  component: ({ props, renderNode }) => {
    const columns = cardColumns[props.items.length];
    return (
      <div className="@container">
        {columns !== undefined
          ? <div className={cn("grid gap-3", columns)}>{renderNode(props.items)}</div>
          // Four or more scroll, snapping per card.
          : <div className="-mx-1 grid snap-x snap-mandatory scroll-px-1 auto-cols-[100%] grid-flow-col gap-3 overflow-x-auto px-1 pb-1 @min-[360px]:auto-cols-[calc((100%_-_12px)/2)] @min-[528px]:auto-cols-[calc((100%_-_24px)/3)]">{renderNode(props.items)}</div>}
      </div>
    );
  },
});

const Gallery = defineComponent({
  name: "Gallery",
  description: "Up to five https photos a tool returned, the first one large.",
  props: z.object({ images: z.array(z.string()) }),
  component: ({ props }) => {
    return <GalleryPhotos urls={props.images.filter((url) => url.startsWith("https://")).slice(0, PHOTO_MOSAIC_MAX)} />;
  },
});

const TextFieldBlock = defineComponent({
  name: "TextField",
  description: "A short typed answer, such as a destination.",
  props: z.object({ label: z.string(), placeholder: z.string().optional(), icon }),
  component: ({ props }) => <TextField icon={props.icon} label={props.label} placeholder={props.placeholder} />,
});

const DateFieldBlock = defineComponent({
  name: "DateField",
  description: "A date, or a from-to range when range is true.",
  props: z.object({ label: z.string(), range: z.boolean().optional() }),
  component: ({ props }) => <DateField label={props.label} range={props.range} />,
});

const Counter = defineComponent({
  name: "Counter",
  description: "A count stepped with minus and plus, such as \"2 adults\".",
  props: z.object({
    label: z.string(),
    value: z.number().optional(),
    unit: z.string().optional(),
    min: z.number().optional(),
    max: z.number().optional(),
  }),
  component: ({ props }) => <CounterField label={props.label} max={props.max} min={props.min} unit={props.unit} value={props.value} />,
});

const Choice = defineComponent({
  name: "Choice",
  description: "One option of a Choices field.",
  props: z.object({ label: z.string(), icon }),
  component: () => null,
});

const Choices = defineComponent({
  name: "Choices",
  description: "Options to pick from; multiple lets the person pick several.",
  props: z.object({ label: z.string(), options: z.array(Choice.ref), multiple: z.boolean().optional() }),
  component: ({ props }) => (
    <ChoicesField
      label={props.label}
      multiple={props.multiple}
      options={(props.options ?? []).map((option) => option.props)}
    />
  ),
});

const Form = defineComponent({
  name: "Form",
  description: "Several questions at once, when you need the answers before you can carry on. The person's answers come back as their next message.",
  props: z.object({
    title: z.string(),
    fields: z.array(z.union([TextFieldBlock.ref, DateFieldBlock.ref, Counter.ref, Choices.ref])),
    submitLabel: z.string().optional(),
    subtitle: z.string().optional(),
  }),
  component: function OpenUiFormBlock({ props, renderNode }) {
    const send = useOpenUiSend();
    const streaming = useIsStreaming();
    return (
      <OpenUiForm
        frame={chatCard}
        send={send}
        streaming={streaming}
        submitLabel={props.submitLabel}
        subtitle={props.subtitle}
        title={props.title}
      >
        {renderNode(props.fields)}
      </OpenUiForm>
    );
  },
});

const Highlight = defineComponent({
  name: "Highlight",
  description: "One quick fact: a label and its value, such as Currency / Euro.",
  props: z.object({
    label: z.string(),
    value: z.string(),
    icon,
  }),
  component: ({ props }) => (
    <div className="flex min-w-0 items-start gap-2.5 py-1 text-body">
      <OpenUiIcon className="mt-0.5 size-4 shrink-0 text-puffle-muted" name={props.icon ?? "info"} />
      <div className="min-w-0">
        <p className="text-puffle-muted">{props.label}</p>
        <p className="break-words text-puffle">{props.value}</p>
      </div>
    </div>
  ),
});

const Highlights = defineComponent({
  name: "Highlights",
  description: "Quick facts in two columns.",
  props: z.object({ items: z.array(Highlight.ref) }),
  component: ({ props, renderNode }) => (
    <div className="grid grid-cols-1 gap-x-4 gap-y-1 sm:grid-cols-2">{renderNode(props.items)}</div>
  ),
});

const blocks = () => z.union([
  Text.ref, Callout.ref, Metrics.ref, StatusList.ref, Table.ref,
  BarChart.ref, LineChartBlock.ref, DonutChartBlock.ref, Funnel.ref, ScatterChartBlock.ref,
  Cards.ref, Gallery.ref, Highlights.ref, Form.ref, Buttons.ref,
]);

const Card = defineComponent({
  name: "Card",
  description: "A titled group of blocks. subtitle is a short line under the title, such as \"Showing 5 results\".",
  props: z.object({
    title: z.string(),
    children: z.array(blocks()),
    subtitle: z.string().optional(),
  }),
  component: ({ props, renderNode }) => (
    <section className={chatCard}>
      <header className="flex flex-col gap-0.5">
        <h3 className="break-words text-item-title text-puffle">{props.title}</h3>
        {props.subtitle && <p className="text-body text-puffle-muted">{props.subtitle}</p>}
      </header>
      {renderNode(props.children)}
    </section>
  ),
});

const Columns = defineComponent({
  name: "Columns",
  description: "Two Cards or blocks side by side, such as a dashboard's charts; they stack when the reply is narrow.",
  props: z.object({ children: z.array(z.union([Card.ref, ...blocks().options])) }),
  component: ({ props, renderNode }) => (
    <div className="@container">
      <div className="grid gap-3 @min-[560px]:grid-cols-2">{renderNode(props.children)}</div>
    </div>
  ),
});

const Stack = defineComponent({
  name: "Stack",
  description: "The root: its children top to bottom.",
  props: z.object({ children: z.array(z.union([Card.ref, Columns.ref, ...blocks().options])) }),
  component: ({ props, renderNode }) => <div className="flex flex-col gap-3">{renderNode(props.children)}</div>,
});

export const puffleOpenUiLibrary = createLibrary({
  root: "Stack",
  components: [
    Stack, Card, Columns, Text, Callout,
    Metrics, Metric, StatusList, StatusItem, Table,
    BarChart, LineChartBlock, Series, DonutChartBlock, Funnel, Part, ScatterChartBlock, Points,
    Cards, RichCard, Tag, Gallery, Highlights, Highlight,
    Form, TextFieldBlock, DateFieldBlock, Counter, Choices, Choice,
    Buttons, Button,
  ],
  componentGroups: [
    { name: "Layout", components: ["Stack", "Card", "Columns"] },
    { name: "Content", components: ["Text", "Callout"] },
    { name: "Data", components: ["Metrics", "Metric", "StatusList", "StatusItem", "Table"] },
    { name: "Charts", components: ["BarChart", "LineChart", "Series", "DonutChart", "Funnel", "Part", "ScatterChart", "Points"] },
    { name: "Options and facts", components: ["Cards", "RichCard", "Tag", "Gallery", "Highlights", "Highlight"] },
    { name: "Forms", components: ["Form", "TextField", "DateField", "Counter", "Choices", "Choice"] },
    { name: "Next steps", components: ["Buttons", "Button"] },
  ],
});

const fence = "```";

const puffleOpenUiPromptOptions: PromptOptions = {
  preamble: [
    "# Interface blocks",
    "",
    "This chat is shown in the Puffle console, which can draw interface blocks: cards, metrics, status lists, tables, charts, option cards, quick facts and next-step buttons. A block is a short program in openui-lang, a declarative UI language, inside a fenced code block tagged `openui-lang`.",
    "",
    "Most replies are plain markdown and need no block. Use one when the answer is structured data that reads better drawn than written: several numbers side by side, records with their states, rows of a table, a trend over time, options to compare, quick facts, or a few next steps to pick from. Keep the sentences of the reply in markdown around the block.",
  ].join("\n"),
  examples: [[
    "Reply:",
    "",
    "All three of today's runs finished, and the Slack digest is back to normal.",
    "",
    `${fence}openui-lang`,
    "root = Stack([summary, runs, next])",
    "summary = Metrics([Metric(\"Runs today\", 3, null, null, \"play\"), Metric(\"Failures\", 0, \"None this week\", \"positive\", \"check\")])",
    "runs = Card(\"Today's runs\", [StatusList([StatusItem(\"Slack digest\", \"Finished\", \"positive\", \"9:00 AM\"), StatusItem(\"Invoice sync\", \"Finished\", \"positive\", \"10:30 AM\"), StatusItem(\"Lead triage\", \"Finished\", \"positive\", \"1:15 PM\")])])",
    "next = Buttons([Button(\"Show this week\", @ToAssistant(\"Show this week's runs\"))])",
    fence,
  ].join("\n"), [
    "Reply, after a web search returned two hotels with their pages and photos:",
    "",
    `${fence}openui-lang`,
    "root = Stack([hotels, facts])",
    "hotels = Card(\"Modern hotels in Paris\", [row], \"Showing 2 results\")",
    "row = Cards([h1, h2])",
    "h1 = RichCard(\"Hotel Plaza Athenee\", \"Couture suites and a courtyard restaurant.\", \"<photo URL from the search result>\", Tag(\"Free wifi\", \"positive\", \"wifi\"), Button(\"Book\", @OpenUrl(\"<page URL from the search result>\")))",
    "h2 = RichCard(\"Four Seasons George V\", \"Landmark hotel with Michelin dining.\", null, Tag(\"Family-friendly\", \"neutral\", \"heart\"), Button(\"Book\", @OpenUrl(\"<page URL from the search result>\")))",
    "facts = Card(\"Highlights\", [Highlights([Highlight(\"Currency\", \"Euro\", \"currency\"), Highlight(\"Getting around\", \"Metro, bus\", \"train\")])])",
    fence,
  ].join("\n")],
  additionalRules: [
    `Write at most one block per reply, opened with ${fence}openui-lang on its own line and closed with ${fence} on its own line. Everything outside the fence is shown as markdown.`,
    "Use a block only in your reply in this chat. Never put openui-lang in tool arguments, files, memory, outbound or Slack messages, emails, or agent instructions: those places cannot draw it.",
    "Show only facts you have from tools, memory or this conversation. Never invent numbers, names, states, links or pictures to fill a layout. Pass null for an optional argument you skip before a later one.",
    "Build a block only from what you already have when you write the reply. Never call a tool, search, fetch a page or check a link just to fill a block: leave out a picture, link or field you do not have.",
    "Take the first layout that fits and write the block once, top to bottom, without weighing other layouts or drafting it twice.",
    "Write root = Stack(...) first so the block's frame shows at once, then each piece it names. Write small pieces such as Metric, StatusItem, Series, Part, Points, Choice, Highlight, Tag and Button inline inside their parent instead of on lines of their own.",
    "A RichCard image is an https picture URL that a tool returned, such as a web search result or a fetched page. Without one, pass null: never guess an image URL.",
    "An Icon is one of: alert, building, calendar, car, chart, check, clock, code, currency, dollar, file, food, globe, heart, home, info, link, mail, package, phone, pin, plane, play, shield, sparkles, star, sun, tag, train, trending-down, trending-up, user, users, wifi, zap. Leave it out when none fits.",
    "Put the numbers, rows and links in the block, and keep the markdown around it to a sentence or two on what they mean.",
    "Pick a chart by its job: BarChart to compare values across labels, LineChart for change over time, DonutChart for parts of one whole, Funnel for steps that narrow, ScatterChart for items by two measures (at most three series). Name every Series or Points. Never put two measures with different units on one chart: draw two charts.",
    "Columns sets two Cards side by side, such as a dashboard's charts. A dashboard reads best as Metrics first, then Columns of charts. Show each number once: never repeat a chart's data in a Table or Callout.",
    "Use a Form only when you need several answers from the person before you can carry on, such as planning a trip. Ask only what you need; the answers come back as their next message.",
    "A Gallery shows https photos that a tool returned. Without them, leave it out: never guess a photo URL.",
    "A Table carries its own short title: give it one instead of wrapping it in a Card, and never put a Table inside a Card on its own.",
    "When a reply points the person to two or more pages to open, such as pricing pages, docs, sign-up or product pages, put them in a Buttons row of @OpenUrl buttons labelled with where each goes, such as \"Notion pricing\", instead of writing the URLs out. A single link inside a sentence stays a markdown link.",
    "@OpenUrl takes only an https link that came from a tool result or the person. Write @ToAssistant messages the way the person would say them, and leave out its context argument: the message is sent as theirs, in full view, with nothing hidden.",
    "Never draw anything that asks for a password, API key, token, verification code or payment details.",
  ],
};

/** Prompt text for these blocks, generated into the agent. */
export function puffleOpenUiAgentPrompt(): string {
  return puffleOpenUiLibrary.prompt(puffleOpenUiPromptOptions);
}
