"use client";

import { CheckIcon, MinusIcon, PlusIcon } from "@/components/ui/icons";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ROW, ROW_CHOSEN, ROW_IDLE } from "@/components/console/clarifying-question";
import { ActionButton } from "@/components/ui/action-button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { OpenUiIcon } from "./icons";
import { UnconfirmedSendError, useOpenUiAnswered } from "./openui-send";

// Chat forms; the answers send as one labelled message.

type FieldValue = string | number | readonly string[];

type SendStatus = "idle" | "sending" | "sent" | "unconfirmed" | "failed";

/** The note under the button for a send that did not land as sent. */
const SEND_NOTES: Partial<Record<SendStatus, string>> = {
  failed: "Not sent. Try again.",
  unconfirmed: "Not confirmed yet. Check delivery before answering again."
};

interface FormState {
  values: Readonly<Record<string, FieldValue>>;
  set: (label: string, value: FieldValue) => void;
  register: (label: string) => () => void;
  setDefault: (label: string, initial: FieldValue) => void;
  locked: boolean;
}

const FormContext = createContext<FormState | null>(null);

/** One field's answer and setter, kept in its form when inside one. */
function useField<T extends FieldValue>(label: string, initial: T): [T, (value: T) => void, boolean] {
  const form = useContext(FormContext);
  const [own, setOwn] = useState<T>(initial);
  // A field counts under its current label; a streamed label replaces its partial one.
  useEffect(() => form?.register(label), [form?.register, label]);
  // A starting answer counts as given, and follows a default that is still streaming in.
  const initialKey = JSON.stringify(initial);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => form?.setDefault(label, initial), [form?.setDefault, label, initialKey]);
  if (form === null) return [own, setOwn, false];
  const value = (form.values[label] as T | undefined) ?? initial;
  return [value, (next) => form.set(label, next), form.locked];
}

function written(value: FieldValue): string {
  if (typeof value === "number") return String(value);
  if (typeof value === "string") return value.trim();
  return value.join(", ");
}

/** A form's fields, then one button that sends them. */
export function OpenUiForm({ title, subtitle, submitLabel, children, frame, send, streaming }: {
  title: string;
  subtitle?: string | null;
  submitLabel?: string | null;
  children: ReactNode;
  frame: string;
  /** The chat's send; absent where the chat takes no message. */
  send: ((message: string) => Promise<void>) | undefined;
  streaming: boolean;
}) {
  const [values, setValues] = useState<Record<string, FieldValue>>({});
  const [order, setOrder] = useState<readonly string[]>([]);
  const [status, setStatus] = useState<SendStatus>("idle");
  // A reply the chat has moved past is closed, so a reopened form cannot send again.
  const answered = useOpenUiAnswered();
  const locked = answered || (status !== "idle" && status !== "failed");
  const note = SEND_NOTES[status];
  const edited = useRef(new Set<string>());
  const register = useCallback((label: string) => {
    setOrder((current) => (current.includes(label) ? current : [...current, label]));
    return () => {
      edited.current.delete(label);
      setOrder((current) => current.filter((entry) => entry !== label));
      setValues(({ [label]: _gone, ...rest }) => rest);
    };
  }, []);
  const setDefault = useCallback((label: string, initial: FieldValue) => {
    if (!edited.current.has(label)) setValues((current) => ({ ...current, [label]: initial }));
  }, []);
  const set = useCallback((label: string, value: FieldValue) => {
    edited.current.add(label);
    setValues((current) => ({ ...current, [label]: value }));
  }, []);
  const context = useMemo(() => ({ values, set, register, setDefault, locked }), [values, set, register, setDefault, locked]);
  const answers = order
    .map((label) => [label, values[label]] as const)
    .filter((entry): entry is readonly [string, FieldValue] => entry[1] !== undefined && written(entry[1]).length > 0);
  // Sent only once the chat took the message; a failed send can be retried, an unconfirmed one cannot.
  const submit = () => {
    if (send === undefined || locked || answers.length === 0) return;
    setStatus("sending");
    const message = [title, ...answers.map(([label, value]) => `${label}: ${written(value)}`)].join("\n").trim();
    void send(message).then(
      () => setStatus("sent"),
      (cause: unknown) => setStatus(cause instanceof UnconfirmedSendError ? "unconfirmed" : "failed")
    );
  };
  return (
    <section className={frame}>
      <header className="flex flex-col gap-0.5">
        <h3 className="break-words text-item-title text-puffle">{title}</h3>
        {subtitle && <p className="text-body text-puffle-muted">{subtitle}</p>}
      </header>
      <FormContext.Provider value={context}>
        <div className="flex flex-col gap-4">{children}</div>
      </FormContext.Provider>
      <div>
        <ActionButton aria-busy={status === "sending" || undefined} disabled={send === undefined || streaming || locked || answers.length === 0} onClick={submit} size="sm" variant="primary">
          {status === "sent" ? "Sent" : status === "sending" ? "Sending" : submitLabel || "Send"}
        </ActionButton>
        {note !== undefined && <span aria-live="polite" className="ml-3 text-caption text-puffle-muted">{note}</span>}
      </div>
    </section>
  );
}

function FieldFrame({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <span className="text-action text-puffle">{label}</span>
      {children}
    </div>
  );
}

export function TextField({ label, placeholder, icon }: { label: string; placeholder?: string | null; icon?: string | null }) {
  const [value, setValue, locked] = useField<string>(label, "");
  return (
    <FieldFrame label={label}>
      <div className="relative">
        {icon && <OpenUiIcon className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-puffle-muted" name={icon} />}
        <Input aria-label={label} className={cn(icon && "pl-8")} disabled={locked} onChange={(event) => setValue(event.target.value)} placeholder={placeholder ?? undefined} value={value} />
      </div>
    </FieldFrame>
  );
}

/** A range's text, each end in its place: "A to B", "from A" or "until B". */
function rangeText(from: string, to: string): string {
  if (from && to) return `${from} to ${to}`;
  if (from) return `from ${from}`;
  return to ? `until ${to}` : "";
}

/** The two ends of a range's text. */
function rangeEnds(text: string): readonly [string, string] {
  if (text.startsWith("from ")) return [text.slice("from ".length), ""];
  if (text.startsWith("until ")) return ["", text.slice("until ".length)];
  const [from = "", to = ""] = text.split(" to ");
  return [from, to];
}

export function DateField({ label, range }: { label: string; range?: boolean | null }) {
  const [value, setValue, locked] = useField<string>(label, "");
  const [start, end] = range ? rangeEnds(value) : [value, ""];
  const join = (from: string, to: string) => (range ? rangeText(from, to) : from);
  return (
    <FieldFrame label={label}>
      <div className="flex flex-wrap items-center gap-2">
        <Input aria-label={range ? `${label} from` : label} className="w-auto" disabled={locked} max={end || undefined} onChange={(event) => setValue(join(event.target.value, end))} type="date" value={start} />
        {range && (
          <>
            <span className="text-body text-puffle-muted">to</span>
            <Input aria-label={`${label} to`} className="w-auto" disabled={locked} min={start || undefined} onChange={(event) => setValue(join(start, event.target.value))} type="date" value={end} />
          </>
        )}
      </div>
    </FieldFrame>
  );
}

export function CounterField({ label, value: initial, unit, min, max }: { label: string; value?: number | null; unit?: string | null; min?: number | null; max?: number | null }) {
  const low = min ?? 0;
  const high = max ?? 99;
  const [value, setValue, locked] = useField<number>(label, Math.min(high, Math.max(low, initial ?? low)));
  return (
    <FieldFrame label={label}>
      <div className="flex items-center gap-2">
        <ActionButton aria-label={`Fewer ${unit ?? label}`} disabled={locked || value <= low} onClick={() => setValue(value - 1)} size="xs" variant="outline"><MinusIcon /></ActionButton>
        <span className="min-w-16 text-center text-body tabular-nums text-puffle">{value}{unit ? ` ${unit}` : ""}</span>
        <ActionButton aria-label={`More ${unit ?? label}`} disabled={locked || value >= high} onClick={() => setValue(value + 1)} size="xs" variant="outline"><PlusIcon /></ActionButton>
      </div>
    </FieldFrame>
  );
}

interface ChoiceOption {
  label: string;
  icon?: string | null;
}

/** Options as question rows; `multiple` allows several. */
export function ChoicesField({ label, options, multiple }: { label: string; options: readonly ChoiceOption[]; multiple?: boolean | null }) {
  const [value, setValue, locked] = useField<readonly string[]>(label, []);
  const toggle = (option: string) => {
    if (!multiple) return setValue(value.includes(option) ? [] : [option]);
    setValue(value.includes(option) ? value.filter((chosen) => chosen !== option) : [...value, option]);
  };
  return (
    <FieldFrame label={label}>
      <div className="grid grid-cols-[repeat(auto-fill,minmax(min(150px,100%),1fr))] gap-2" role={multiple ? "group" : "radiogroup"}>
        {options.map((option) => {
          const chosen = value.includes(option.label);
          return (
            <button
              aria-checked={multiple ? undefined : chosen}
              aria-pressed={multiple ? chosen : undefined}
              className={cn(
                ROW,
                "cursor-pointer gap-2 py-1.5 text-left text-body text-puffle outline-none disabled:pointer-events-none disabled:opacity-50 [&_svg]:size-3.5 [&_svg]:shrink-0",
                chosen ? ROW_CHOSEN : cn(ROW_IDLE, "hover:bg-[var(--hover)] focus-visible:border-input focus-visible:bg-[var(--hover)]")
              )}
              disabled={locked}
              key={option.label}
              onClick={() => toggle(option.label)}
              role={multiple ? undefined : "radio"}
              type="button"
            >
              {option.icon ? <OpenUiIcon className="text-puffle-muted" name={option.icon} /> : null}
              <span className="min-w-0 flex-1 truncate">{option.label}</span>
              {chosen && <CheckIcon aria-hidden="true" />}
            </button>
          );
        })}
      </div>
    </FieldFrame>
  );
}
