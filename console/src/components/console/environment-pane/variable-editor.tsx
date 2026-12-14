"use client";

import { useId, useState } from "react";
import { ActionButton } from "@/components/ui/action-button";
import { FormInput, FormTextarea } from "@/components/ui/form-control";
import { FormField } from "@/components/ui/form-field";
import { ErrorText } from "@/components/ui/typography";
import { Notice } from "@/components/ui/notice";
import { SidePanel, SidePanelBody, SidePanelFooter, SidePanelHeader } from "@/components/ui/side-panel";
import {
  createEnvVariables,
  updateEnvVariable,
  type EnvVariableScope,
  type EnvVariableView
} from "@/lib/console-api";
import {
  ENV_VARIABLE_NAME_LIMIT,
  ENV_VARIABLE_SENDABLE_MIN,
  ENV_VARIABLE_VALUE_LIMIT,
  isValidEnvVariableName,
  normalizeAllowedHost
} from "../../../../../agent/lib/env-variable-contract";
import { AllowedHostField, allowedHostInvalid } from "./allowed-host-field";
import { ComputerAccessField } from "./computer-access-field";
import { ScopeChoice } from "./scope-choice";
import { VariableValueField } from "./variable-value-field";
import { envVariableErrorMessage } from "./use-env-variables";

export type VariableEditorTarget =
  | { kind: "create"; scope: EnvVariableScope }
  | { kind: "edit"; variable: EnvVariableView };

/**
 * Adds one variable, or changes one. Editing never shows the saved value: a
 * blank value field keeps it, and anything typed there replaces it.
 */
export function VariableEditor({
  target,
  canManageOrganization,
  onClose,
  onSaved
}: {
  target: VariableEditorTarget;
  canManageOrganization: boolean;
  onClose: () => void;
  /** Called after a save, with what to tell the person. */
  onSaved: (message: string) => void;
}) {
  const editing = target.kind === "edit" ? target.variable : null;
  const [scope, setScope] = useState<EnvVariableScope>(editing?.scope ?? (target.kind === "create" ? target.scope : "personal"));
  const [name, setName] = useState(editing?.name ?? "");
  const [value, setValue] = useState("");
  const [host, setHost] = useState(editing?.allowedHost ?? "");
  const [onComputer, setOnComputer] = useState(editing?.onComputer ?? false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Problems are shown once someone tries to save, never as a silently grey button.
  const [attempted, setAttempted] = useState(false);
  const ids = useId();

  const trimmedName = name.trim();
  const nameInvalid = trimmedName.length > 0 && !isValidEnvVariableName(trimmedName);
  const allowedHost = normalizeAllowedHost(host);
  const hostInvalid = allowedHostInvalid(host);
  // A value is saved exactly as typed: some keys mean their spaces. Only a
  // value of nothing but whitespace counts as empty.
  const typedValue = value.trim().length === 0 ? "" : value;
  const valueHasEdgeWhitespace = typedValue !== "" && typedValue !== typedValue.trim();
  // A saved value is never pointed at a new host without being entered again.
  const valueNeeded = editing === null || (allowedHost !== editing.allowedHost && allowedHost !== "");
  const valueTooShort = (allowedHost !== "" || onComputer) && typedValue.length > 0 && typedValue.length < ENV_VARIABLE_SENDABLE_MIN;
  const changed = editing === null
    || trimmedName !== editing.name
    || allowedHost !== editing.allowedHost
    || onComputer !== editing.onComputer
    || typedValue.length > 0;
  const nameProblem = trimmedName.length === 0 ? "Enter a name." : null;
  const valueProblem = valueNeeded && typedValue.length === 0
    ? editing === null ? "Enter the value." : "Enter the value again. Changing the allowed host needs it."
    : valueTooShort ? `A value Puffle can use needs at least ${ENV_VARIABLE_SENDABLE_MIN} characters.` : null;

  async function save() {
    if (busy) return;
    if (!changed) {
      onClose();
      return;
    }
    if (nameProblem !== null || nameInvalid || valueProblem !== null || hostInvalid) {
      setAttempted(true);
      const first = nameProblem !== null || nameInvalid ? "name" : valueProblem !== null ? "value" : "host";
      document.getElementById(`${ids}-${first}`)?.focus();
      return;
    }
    setBusy(true);
    setError(null);
    try {
      if (editing === null) {
        await createEnvVariables([{ scope, name: trimmedName, value: typedValue, allowedHost, onComputer }]);
        onSaved(`${trimmedName} added.`);
      } else {
        await updateEnvVariable(editing.id, {
          name: trimmedName === editing.name ? undefined : trimmedName,
          allowedHost: allowedHost === editing.allowedHost ? undefined : allowedHost,
          onComputer: onComputer === editing.onComputer ? undefined : onComputer,
          value: typedValue.length > 0 ? typedValue : undefined
        });
        onSaved(`${trimmedName} saved.`);
      }
    } catch (cause) {
      setError(envVariableErrorMessage(cause));
      setBusy(false);
    }
  }

  return (
    <SidePanel className="sm:max-w-[560px]" onOpenChange={(open) => { if (!open && !busy) onClose(); }} open>
      <SidePanelHeader
        description="Values are encrypted when saved and can never be viewed again, by anyone."
        title={editing === null ? "New variable" : `Edit ${editing.name}`}
      />
      <form
        className="flex min-h-0 flex-1 flex-col"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <SidePanelBody>
          {error !== null && <Notice onDismiss={() => setError(null)}>{error}</Notice>}
          {editing === null && (
            <FormField label="Scope">
              <ScopeChoice canManageOrganization={canManageOrganization} disabled={busy} onChange={setScope} value={scope} />
            </FormField>
          )}
          <FormField
            description={nameInvalid ? "Use letters, digits and underscores, starting with a letter or underscore." : undefined}
            htmlFor={`${ids}-name`}
            label="Name"
          >
            <FormInput
              aria-invalid={nameInvalid || (attempted && nameProblem !== null) || undefined}
              autoCapitalize="off"
              autoComplete="off"
              autoFocus={editing === null}
              className="font-mono"
              disabled={busy}
              id={`${ids}-name`}
              maxLength={ENV_VARIABLE_NAME_LIMIT}
              onChange={(event) => setName(event.target.value)}
              placeholder="EXAMPLE_API_KEY"
              spellCheck={false}
              value={name}
            />
            {attempted && nameProblem !== null && <ErrorText className="mt-1.5">{nameProblem}</ErrorText>}
          </FormField>
          <VariableValueField
            disabled={busy}
            error={attempted ? valueProblem : null}
            hint={editing === null ? undefined : "Write-only"}
            id={`${ids}-value`}
            note={editing !== null && valueNeeded
              ? "You changed the allowed host, so enter the value again."
              : valueHasEdgeWhitespace ? "This value starts or ends with a space or line break. It is saved exactly as typed." : undefined}
            maxLength={ENV_VARIABLE_VALUE_LIMIT}
            onChange={(event) => setValue(event.target.value)}
            placeholder={editing === null
              ? "sk-example1234"
              : valueNeeded ? "Enter the value again to send it to the new host" : "Leave blank to keep the current value"}
            value={value}
          />
          <AllowedHostField disabled={busy} id={`${ids}-host`} onChange={setHost} value={host} />
          <ComputerAccessField checked={onComputer} disabled={busy} id={`${ids}-computer`} onChange={setOnComputer} />
        </SidePanelBody>
        <SidePanelFooter>
          <span />
          <div className="flex items-center gap-2">
            <ActionButton disabled={busy} onClick={onClose} type="button">
              Cancel
            </ActionButton>
            <ActionButton disabled={busy} type="submit" variant="primary">
              {busy ? "Saving..." : editing === null ? "Create variable" : "Save changes"}
            </ActionButton>
          </div>
        </SidePanelFooter>
      </form>
    </SidePanel>
  );
}
