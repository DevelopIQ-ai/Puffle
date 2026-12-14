"use client";

import { createContext, useContext, useEffect, useId, useState } from "react";
import { CircleCheckIcon, EyeIcon, EyeOffIcon, KeyIcon } from "@/components/ui/icons";
import { Button } from "@/components/ui/button";
import { FilterTabs } from "@/components/ui/filter-tabs";
import { FormInput } from "@/components/ui/form-control";
import { FormField } from "@/components/ui/form-field";
import { ErrorText } from "@/components/ui/typography";
import { answerSecretRequest, getSecretRequest, type EnvVariableScope, type SecretRequestStatus } from "@/lib/console-api";
import { cn } from "@/lib/utils";
import { ENV_VARIABLE_SENDABLE_MIN, ENV_VARIABLE_VALUE_LIMIT, normalizeAllowedHost } from "../../../../agent/lib/env-variable-contract";
import type { SecretRequest, SecretRequestField } from "../../../../agent/lib/secret-request-display";
import { Modal } from "@/components/ui/modal";
import { ScopeChoice } from "./environment-pane/scope-choice";
import { envVariableErrorMessage } from "./environment-pane/use-env-variables";
import { VariableValueField } from "./environment-pane/variable-value-field";

type LineMode = "single" | "multi";

/** How a saved secret continues the chat: the transcript provides it, the card calls it. */
export const SecretSavedContext = createContext<((message: string) => void) | undefined>(undefined);

const LINE_TABS = [
  { value: "single" as const, label: "Single line" },
  { value: "multi" as const, label: "Multi line" }
];

/** One secret typed on one line, dotted out until its author asks to see it. */
function SingleLineSecret({ id, value, onChange, error, disabled }: {
  id: string; value: string; onChange: (value: string) => void; error: string | null; disabled: boolean;
}) {
  const [visible, setVisible] = useState(false);
  return (
    <div className="space-y-1.5">
      <div className="relative">
        <FormInput
          aria-invalid={error ? true : undefined}
          autoCapitalize="off"
          autoComplete="off"
          className="pr-10 font-mono"
          disabled={disabled}
          id={id}
          maxLength={ENV_VARIABLE_VALUE_LIMIT}
          onChange={(event) => onChange(event.target.value)}
          spellCheck={false}
          type={visible ? "text" : "password"}
          value={value}
        />
        <button
          aria-label={visible ? "Hide value" : "Show value"}
          aria-pressed={visible}
          className="absolute top-1/2 right-1.5 flex size-7 -translate-y-1/2 cursor-pointer items-center justify-center rounded-md text-puffle-muted transition-colors hover:bg-muted hover:text-puffle"
          onClick={() => setVisible((next) => !next)}
          type="button"
        >
          {visible ? <EyeOffIcon aria-hidden className="size-4" /> : <EyeIcon aria-hidden className="size-4" />}
        </button>
      </div>
      {error && <ErrorText>{error}</ErrorText>}
    </div>
  );
}

/**
 * The secure dialog behind the card. Values live only in this component's
 * state and go straight to the console's own route; they are never sent as a
 * chat message and never come back from the server.
 */
function ProvideSecretDialog({ request, canManageOrganization, onClose, onSaved }: {
  request: SecretRequest;
  canManageOrganization: boolean;
  onClose: () => void;
  onSaved: (names: string[], scope: EnvVariableScope) => void;
}) {
  const ids = useId();
  const [values, setValues] = useState<Record<string, string>>({});
  const [lineMode, setLineMode] = useState<LineMode>(request.fields.some((field) => field.secret && field.multiline) ? "multi" : "single");
  const [scope, setScope] = useState<EnvVariableScope>("personal");
  const [attempted, setAttempted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Puffle names the host with the request; the person can change it later in
  // Settings, Environment, so the dialog asks only for the values.
  const allowedHost = normalizeAllowedHost(request.host);
  const problemFor = (field: SecretRequestField): string | null => {
    const value = values[field.name] ?? "";
    if (value.trim() === "") return `Enter ${field.label.toLowerCase()}.`;
    if (allowedHost !== "" && value.length < ENV_VARIABLE_SENDABLE_MIN) return `Puffle needs at least ${ENV_VARIABLE_SENDABLE_MIN} characters to use it.`;
    return null;
  };
  const problems = Object.fromEntries(request.fields.map((field) => [field.name, problemFor(field)]));

  async function save() {
    if (busy) return;
    const first = request.fields.find((field) => problems[field.name] !== null);
    if (first !== undefined) {
      setAttempted(true);
      document.getElementById(`${ids}-${first.name}`)?.focus();
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const saved = await answerSecretRequest(request.request, { scope, allowedHost, values });
      onSaved(saved.names, saved.scope);
    } catch (cause) {
      setError(envVariableErrorMessage(cause));
      setBusy(false);
    }
  }

  const hasSecret = request.fields.some((field) => field.secret);
  return (
    <Modal
      brand={false}
      description={request.purpose}
      error={error}
      maxWidth="lg"
      onClose={() => { if (!busy) onClose(); }}
      onDismissError={() => setError(null)}
      primaryAction={{ label: "Save", onClick: () => void save(), loading: busy, loadingLabel: "Saving", disabled: busy }}
      secondaryAction={{ label: "Cancel", onClick: onClose, disabled: busy }}
      title="Provide secret"
    >
      <form
        className="flex flex-col gap-6 pt-2 select-text"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        {hasSecret && (
          <FilterTabs label="Value format" onValueChange={setLineMode} options={LINE_TABS} value={lineMode} />
        )}
        {request.fields.map((field) => {
          const id = `${ids}-${field.name}`;
          const problem = attempted ? problems[field.name] : null;
          if (field.secret && lineMode === "multi") {
            return (
              <VariableValueField
                className="min-h-24"
                disabled={busy}
                error={problem}
                id={id}
                key={field.name}
                label={field.label}
                maxLength={ENV_VARIABLE_VALUE_LIMIT}
                onChange={(event) => setValues((current) => ({ ...current, [field.name]: event.target.value }))}
                value={values[field.name] ?? ""}
              />
            );
          }
          return (
            <FormField hint={field.name} htmlFor={id} key={field.name} label={field.label}>
              {field.secret ? (
                <SingleLineSecret
                  disabled={busy}
                  error={problem}
                  id={id}
                  onChange={(value) => setValues((current) => ({ ...current, [field.name]: value }))}
                  value={values[field.name] ?? ""}
                />
              ) : (
                <>
                  <FormInput
                    aria-invalid={problem ? true : undefined}
                    autoCapitalize="off"
                    autoComplete="off"
                    disabled={busy}
                    id={id}
                    maxLength={ENV_VARIABLE_VALUE_LIMIT}
                    onChange={(event) => setValues((current) => ({ ...current, [field.name]: event.target.value }))}
                    spellCheck={false}
                    value={values[field.name] ?? ""}
                  />
                  {problem && <ErrorText className="mt-1.5">{problem}</ErrorText>}
                </>
              )}
            </FormField>
          );
        })}
        <FormField label="Save to">
          <ScopeChoice canManageOrganization={canManageOrganization} disabled={busy} onChange={setScope} value={scope} />
        </FormField>
        {/* Enter submits from any single-line field. */}
        <button className="hidden" type="submit" />
      </form>
    </Modal>
  );
}

/**
 * "Credentials requested" in the chat: the one place a person gives Puffle a
 * password or key. Saving it stores an environment variable and tells Puffle,
 * in the person's own message, that it can continue.
 */
export function SecretRequestCard({ request, enabled }: {
  request: SecretRequest;
  /** False for a read-only chat: the card shows, but cannot be answered. */
  enabled: boolean;
}) {
  // Continues the task once the secret is saved, with a message naming what was saved.
  const onSaved = useContext(SecretSavedContext);
  const [status, setStatus] = useState<SecretRequestStatus | null>(null);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    let live = true;
    getSecretRequest(request.request)
      .then((next) => { if (live) setStatus(next); })
      .catch(() => { if (live) setStatus({ status: "expired", fields: [], scope: null, canManage: false }); });
    return () => { live = false; };
  }, [request.request]);

  const names = request.fields.map((field) => field.name);
  const saved = status?.status === "saved";
  return (
    <>
      <div className={cn("not-prose flex w-full min-w-0 items-center gap-3 rounded-lg border border-border bg-muted/30 p-4 text-body", status?.status === "expired" && "opacity-60")}>
        <KeyIcon aria-hidden className="size-4 shrink-0 text-puffle-muted" />
        <span className="min-w-0 flex-1 break-words">
          <span className="text-puffle-muted">{saved ? "Saved: " : "Credentials requested: "}</span>
          <span className="font-mono font-medium text-puffle">{names.join(", ")}</span>
        </span>
        {saved ? (
          <span className="flex shrink-0 items-center gap-1.5 text-emerald-600 dark:text-emerald-400" role="status">
            <CircleCheckIcon className="size-4" />
            {status.scope === "organization" ? "Organization" : "Personal"}
          </span>
        ) : status?.status === "expired" ? (
          <span className="shrink-0 text-caption text-muted-foreground" role="status">Expired</span>
        ) : (
          <Button disabled={!enabled || status === null} onClick={() => setOpen(true)} size="sm" variant="outline">
            Provide secret
          </Button>
        )}
      </div>
      {open && status !== null && (
        <ProvideSecretDialog
          canManageOrganization={status.canManage}
          onClose={() => setOpen(false)}
          onSaved={(savedNames, scope) => {
            setOpen(false);
            setStatus({ ...status, status: "saved", scope });
            onSaved?.(`Saved ${savedNames.join(" and ")} in ${scope === "organization" ? "the organization's" : "my personal"} environment variables.`);
          }}
          request={request}
        />
      )}
    </>
  );
}
