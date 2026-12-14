"use client";

import { useId, useMemo, useRef, useState } from "react";
import { UploadIcon } from "@/components/ui/icons";
import { ActionButton } from "@/components/ui/action-button";
import { FormField } from "@/components/ui/form-field";
import { ErrorText } from "@/components/ui/typography";
import { Notice } from "@/components/ui/notice";
import { SidePanel, SidePanelBody, SidePanelFooter, SidePanelHeader } from "@/components/ui/side-panel";
import { createEnvVariables, type EnvVariableScope } from "@/lib/console-api";
import { ENV_VARIABLE_BATCH_LIMIT, normalizeAllowedHost, parseEnvFile } from "../../../../../agent/lib/env-variable-contract";
import { AllowedHostField, allowedHostInvalid } from "./allowed-host-field";
import { ComputerAccessField } from "./computer-access-field";
import { ScopeChoice } from "./scope-choice";
import { VariableValueField } from "./variable-value-field";
import { envVariableErrorMessage } from "./use-env-variables";

const PLACEHOLDER = "OPENAI_API_KEY=sk-example\nNPM_TOKEN=npm_example";

function lineList(lines: readonly number[]): string {
  const shown = lines.slice(0, 5).join(", ");
  return lines.length > 5 ? `${shown} and ${lines.length - 5} more` : shown;
}

/** Adds many variables at once from `.env` text, all of them or none. */
export function BulkAddPanel({
  initialScope,
  canManageOrganization,
  onClose,
  onSaved
}: {
  initialScope: EnvVariableScope;
  canManageOrganization: boolean;
  onClose: () => void;
  onSaved: (message: string) => void;
}) {
  const [scope, setScope] = useState<EnvVariableScope>(initialScope);
  const [text, setText] = useState("");
  const [host, setHost] = useState("");
  const [onComputer, setOnComputer] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const id = useId();

  const parsed = useMemo(() => parseEnvFile(text), [text]);
  const count = parsed.entries.length;
  const empty = parsed.entries.filter((entry) => entry.value.length === 0).map((entry) => entry.name);
  const tooMany = count > ENV_VARIABLE_BATCH_LIMIT;
  const [attempted, setAttempted] = useState(false);
  const blocked = count === 0 || parsed.invalidLines.length > 0 || empty.length > 0 || tooMany || allowedHostInvalid(host);

  async function save() {
    if (busy) return;
    // The reasons are already listed under the field; an empty paste says so here.
    if (blocked) {
      setAttempted(true);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const allowedHost = normalizeAllowedHost(host);
      await createEnvVariables(parsed.entries.map((entry) => ({ scope, name: entry.name, value: entry.value, allowedHost, onComputer })));
      onSaved(count === 1 ? "1 variable added." : `${count} variables added.`);
    } catch (cause) {
      setError(envVariableErrorMessage(cause));
      setBusy(false);
    }
  }

  return (
    <SidePanel className="sm:max-w-[560px]" onOpenChange={(open) => { if (!open && !busy) onClose(); }} open>
      <SidePanelHeader
        description="Paste the contents of a .env file, one NAME=value per line. Lines starting with # are skipped."
        title="Bulk add variables"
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
          <FormField label="Scope">
            <ScopeChoice canManageOrganization={canManageOrganization} disabled={busy} onChange={setScope} value={scope} />
          </FormField>
          <input
            accept=".env,text/plain"
            className="hidden"
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.target.value = "";
              if (file !== undefined) void file.text().then(setText);
            }}
            ref={fileInput}
            type="file"
          />
          <div className="space-y-2">
            <VariableValueField
              className="min-h-56"
              disabled={busy}
              id={`${id}-contents`}
              label="Contents"
              onChange={(event) => setText(event.target.value)}
              placeholder={PLACEHOLDER}
              value={text}
            />
            <div className="flex flex-wrap items-center justify-between gap-2">
              {attempted && count === 0
                ? <ErrorText aria-live="polite">Paste at least one line like NAME=value.</ErrorText>
                : (
                  <p className="text-caption text-puffle-muted" aria-live="polite">
                    {count === 0 ? "No variables yet." : count === 1 ? "1 variable ready." : `${count} variables ready.`}
                  </p>
                )}
              <ActionButton disabled={busy} onClick={() => fileInput.current?.click()} size="sm">
                <UploadIcon aria-hidden className="size-3.5" />
                Upload .env file
              </ActionButton>
            </div>
          </div>
          <AllowedHostField disabled={busy} id={`${id}-host`} onChange={setHost} value={host} />
          <ComputerAccessField checked={onComputer} disabled={busy} id={`${id}-computer`} onChange={setOnComputer} />
          {parsed.invalidLines.length > 0 && (
            <Notice tone="warning">
              {`Line ${lineList(parsed.invalidLines)} ${parsed.invalidLines.length === 1 ? "is" : "are"} not NAME=value.`}
            </Notice>
          )}
          {empty.length > 0 && <Notice tone="warning">{`${empty.slice(0, 5).join(", ")} ${empty.length === 1 ? "has" : "have"} no value.`}</Notice>}
          {tooMany && <Notice tone="warning">{`Add at most ${ENV_VARIABLE_BATCH_LIMIT} variables at a time.`}</Notice>}
        </SidePanelBody>
        <SidePanelFooter>
          <span />
          <div className="flex items-center gap-2">
            <ActionButton disabled={busy} onClick={onClose} type="button">
              Cancel
            </ActionButton>
            <ActionButton disabled={busy} type="submit" variant="primary">
              {busy ? "Adding..." : count > 1 ? `Add ${count} variables` : "Add variable"}
            </ActionButton>
          </div>
        </SidePanelFooter>
      </form>
    </SidePanel>
  );
}
