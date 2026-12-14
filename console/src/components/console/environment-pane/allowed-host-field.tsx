"use client";

import { FormInput } from "@/components/ui/form-control";
import { FormField } from "@/components/ui/form-field";
import { isValidAllowedHost, normalizeAllowedHost } from "../../../../../agent/lib/env-variable-contract";

/** Whether what was typed reduces to a host Puffle may send to, blank included. */
export function allowedHostInvalid(value: string): boolean {
  return !isValidAllowedHost(normalizeAllowedHost(value));
}

/**
 * The one HTTPS host a value may be sent to. Blank keeps the variable stored
 * but out of Puffle's reach, which the description says plainly.
 */
export function AllowedHostField({
  id,
  value,
  onChange,
  disabled
}: {
  id: string;
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
}) {
  const invalid = allowedHostInvalid(value);
  return (
    <FormField
      description={
        invalid
          ? "Enter a domain like api.example.com, without a port or path."
          : "Puffle can only use this value with this host, over HTTPS. Without a host, Puffle cannot send it anywhere itself."
      }
      htmlFor={id}
      label="Allowed host"
    >
      <FormInput
        aria-invalid={invalid || undefined}
        autoCapitalize="off"
        autoComplete="off"
        className="font-mono"
        disabled={disabled}
        id={id}
        maxLength={300}
        onBlur={() => onChange(normalizeAllowedHost(value))}
        onChange={(event) => onChange(event.target.value)}
        placeholder="api.example.com"
        spellCheck={false}
        value={value}
      />
    </FormField>
  );
}
