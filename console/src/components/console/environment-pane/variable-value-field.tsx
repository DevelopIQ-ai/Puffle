"use client";

import { useState, type ComponentProps } from "react";
import { EyeIcon, EyeOffIcon } from "@/components/ui/icons";
import { FormTextarea } from "@/components/ui/form-control";
import { FormField } from "@/components/ui/form-field";
import { ErrorText } from "@/components/ui/typography";
import { cn } from "@/lib/utils";

/**
 * A value being typed, dotted out until its author asks to see it. Only what
 * is typed here can be shown: a saved value never comes back from the server.
 */
export function VariableValueField({
  id,
  label = "Value",
  hint,
  note,
  error,
  className,
  ...props
}: ComponentProps<"textarea"> & {
  id: string;
  label?: string;
  hint?: string;
  /** A line under the label saying what this field needs right now. */
  note?: string;
  /** Why the form could not be saved, shown under the field in red. */
  error?: string | null;
}) {
  const [visible, setVisible] = useState(false);
  return (
    <FormField
      action={
        <button
          aria-label={visible ? "Hide value" : "Show value"}
          aria-pressed={visible}
          className="flex size-7 cursor-pointer items-center justify-center rounded-md text-puffle-muted transition-colors hover:bg-muted hover:text-puffle"
          onClick={() => setVisible((next) => !next)}
          type="button"
        >
          {visible ? <EyeOffIcon aria-hidden className="size-4" /> : <EyeIcon aria-hidden className="size-4" />}
        </button>
      }
      description={note}
      hint={hint}
      htmlFor={id}
      label={label}
    >
      <FormTextarea
        aria-describedby={error ? `${id}-error` : undefined}
        aria-invalid={error ? true : undefined}
        autoCapitalize="off"
        autoComplete="off"
        autoCorrect="off"
        className={cn("font-mono", !visible && "[-webkit-text-security:disc]", className)}
        id={id}
        spellCheck={false}
        {...props}
      />
      {error && <ErrorText className="mt-1.5" id={`${id}-error`}>{error}</ErrorText>}
    </FormField>
  );
}
