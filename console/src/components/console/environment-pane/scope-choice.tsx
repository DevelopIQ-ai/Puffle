"use client";

import type { EnvVariableScope } from "@/lib/console-api";
import { cn } from "@/lib/utils";

const SCOPES: readonly { value: EnvVariableScope; title: string; description: string }[] = [
  { value: "personal", title: "Personal", description: "Private to you. Only you can see and change it." },
  { value: "organization", title: "Organization", description: "Shared with every member. Only admins can add or change it." }
];

/** Two side-by-side cards that pick whose list a new variable joins. */
export function ScopeChoice({
  value,
  onChange,
  canManageOrganization,
  disabled = false
}: {
  value: EnvVariableScope;
  onChange: (scope: EnvVariableScope) => void;
  canManageOrganization: boolean;
  disabled?: boolean;
}) {
  return (
    <div aria-label="Scope" className="grid grid-cols-1 gap-2.5 sm:grid-cols-2" role="radiogroup">
      {SCOPES.map((scope) => {
        const selected = value === scope.value;
        const locked = disabled || (scope.value === "organization" && !canManageOrganization);
        return (
          <button
            aria-checked={selected}
            className={cn(
              "flex cursor-pointer items-start gap-3 rounded-[10px] border p-3.5 text-left transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:cursor-default disabled:opacity-50",
              selected
                ? "border-[#7A7979]/60 bg-tray/60 dark:border-foreground/40"
                : "border-[#EAEAEA] hover:bg-tray/50 dark:border-[var(--puffle-border-subtle)]"
            )}
            disabled={locked}
            key={scope.value}
            onClick={() => onChange(scope.value)}
            role="radio"
            type="button"
          >
            <span className="min-w-0 flex-1">
              <span className="block text-item-title text-puffle">{scope.title}</span>
              <span className="mt-0.5 block text-caption text-puffle-muted">
                {scope.value === "organization" && !canManageOrganization ? "Only admins can add organization variables." : scope.description}
              </span>
            </span>
            <span
              aria-hidden="true"
              className={cn(
                "mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full border",
                selected ? "border-puffle-fill" : "border-[#D4D4D4] dark:border-border"
              )}
            >
              {selected && <span className="size-2 rounded-full bg-puffle-fill" />}
            </span>
          </button>
        );
      })}
    </div>
  );
}
