"use client";

import type { AutomationTriggerMessage } from "@/lib/automation-trigger-message";
import { AtSignIcon, ClockIcon, ResetIcon, WebhookIcon, ZapIcon } from "@/components/ui/icons";
import { UserText } from "./link-preview";

const PAYLOAD_CHAR_LIMIT = 1_500;

/** A run's machine-facing trigger envelope, shown as plain English instead. */
export function AutomationTriggerCard({ trigger }: { trigger: AutomationTriggerMessage }) {
  const payload = payloadView(trigger);
  return (
    <section aria-label="Agent trigger" className="not-prose overflow-hidden rounded-xl border border-border bg-muted/40">
      <div className="flex items-start gap-3 px-4 py-3">
        <TriggerIcon source={trigger.source} />
        <div className="min-w-0 flex-1">
          <h3 className="text-item-title text-foreground">Triggered {triggerLabel(trigger)}</h3>
          {trigger.occurredAt !== undefined && (
            <p className="mt-0.5 text-caption text-muted-foreground">{formatOccurredAt(trigger.occurredAt)}</p>
          )}
        </div>
      </div>
      <div className="flex flex-col gap-3 border-t border-border/60 px-4 py-3">
        <p className="text-body text-foreground"><UserText text={trigger.instructions} /></p>
        {payload !== null && (
          <div className="space-y-1.5">
            <p className="text-chip text-muted-foreground">{payload.label}</p>
            <pre className="overflow-x-auto whitespace-pre-wrap break-words rounded-md border border-border bg-background px-2.5 py-2 text-caption text-muted-foreground">{payload.text}</pre>
          </div>
        )}
        {trigger.repairAttempt !== undefined && (
          <p className="flex items-center gap-1.5 text-caption text-amber-700 dark:text-amber-400">
            <ResetIcon aria-hidden className="size-3.5 shrink-0" />
            Retry attempt {trigger.repairAttempt}{trigger.repairReason !== undefined ? `. The last attempt ended with ${trigger.repairReason}.` : ""}
          </p>
        )}
      </div>
    </section>
  );
}

function TriggerIcon({ source }: { source?: string }) {
  const className = "mt-0.5 size-4 shrink-0 text-muted-foreground";
  if (source === "schedule") return <ClockIcon aria-hidden className={className} />;
  if (source === "webhook") return <WebhookIcon aria-hidden className={className} />;
  if (source === "agent-mention") return <AtSignIcon aria-hidden className={className} />;
  return <ZapIcon aria-hidden className={className} />;
}

function triggerLabel(trigger: AutomationTriggerMessage): string {
  switch (trigger.source) {
    case "schedule": return "by its schedule";
    case "webhook": return "by a webhook delivery";
    case "agent-mention": return "by a mention";
    default:
      return trigger.source !== undefined && trigger.event !== undefined
        ? `by the ${trigger.source} event "${trigger.event}"`
        : trigger.source !== undefined ? `by ${trigger.source}` : "to run";
  }
}

function payloadView(trigger: AutomationTriggerMessage): { label: string; text: string } | null {
  if (trigger.source === "agent-mention") {
    const message = stringField(trigger.payload, "message");
    return message === undefined ? null : { label: "Message that invoked it", text: truncate(message) };
  }
  // A schedule's payload only repeats the fire time already shown above.
  if (trigger.source === "schedule" || trigger.payload === undefined) return null;
  const rendered = prettyPayload(trigger.payload);
  return rendered === undefined ? null : { label: "What it carried", text: rendered };
}

function stringField(value: unknown, key: string): string | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const field = (value as Record<string, unknown>)[key];
  return typeof field === "string" && field.trim().length > 0 ? field : undefined;
}

function prettyPayload(payload: unknown): string | undefined {
  if (typeof payload === "string") return payload.trim().length > 0 ? truncate(payload) : undefined;
  try {
    const rendered = JSON.stringify(payload, null, 2);
    return rendered === undefined || rendered === "{}" || rendered === "[]" ? undefined : truncate(rendered);
  } catch {
    return undefined;
  }
}

function truncate(text: string): string {
  return text.length <= PAYLOAD_CHAR_LIMIT ? text : `${text.slice(0, PAYLOAD_CHAR_LIMIT)}\n…`;
}

function formatOccurredAt(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString();
}
