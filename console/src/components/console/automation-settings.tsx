"use client";

import type { WebhookSigningState } from "./automation-trigger/webhook-signing";
import { useId, useState } from "react";
import { Modal } from "@/components/ui/modal";
import { FormField } from "@/components/ui/form-field";
import { FormInput, FormSelect, FormSwitch, FormTextarea, formButtonClass, formControlClass } from "@/components/ui/form-control";
import { FormPanel } from "@/components/ui/form-panel";
import { TextPreview } from "@/components/ui/text-preview";
import { DialogActions } from "@/components/ui/dialog-actions";
import { MutedText } from "@/components/ui/typography";
import type { AutomationEditor } from "@/lib/automation-editor";
import type { ModelInfo } from "@/lib/console-api";
import { AutomationTriggerEditor, triggerTypeLabel, type ConnectableService } from "./automation-trigger";

/** Shared automation surfaces, also used by the run history and the pane. */
export const automationInput = `${formControlClass} h-8`;
export const automationButton = formButtonClass;

type LongTextField = "standingInstructions" | "memory";

/** What belongs in an automation's memory, said as an example of it. */
const MEMORY_PLACEHOLDER =
  "e.g. Our standup channel is #team-standup. Call the EU launch \"Project Atlas\". Skip weekends and company holidays.";

export function AutomationSettings({
  value,
  onChange,
  creating,
  allowPersonalEmailAccounts = false,
  onEmailAccountRequiredChange,
  modelInfo,
  modelLabels,
  webhookUrl,
  webhookSigning,
  onConnectService,
}: {
  value: AutomationEditor;
  onChange: (value: AutomationEditor) => void;
  creating: boolean;
  /** Personal destinations run as the owner; null waits for verified ownership. */
  allowPersonalEmailAccounts?: boolean | null;
  onEmailAccountRequiredChange?: (required: boolean) => void;
  modelInfo?: ModelInfo | null;
  /** Names for model ids while this agent's own options are still loading. */
  modelLabels?: ModelInfo["options"];
  webhookUrl?: string | null;
  webhookSigning?: WebhookSigningState | null;
  /** Opens a destination service's connection in Plugins. */
  onConnectService?: (service: ConnectableService) => void;
}) {
  const ids = useId();
  const [editingText, setEditingText] = useState<LongTextField | null>(null);
  const [textDraft, setTextDraft] = useState("");
  const set = <K extends keyof AutomationEditor>(key: K, next: AutomationEditor[K]) =>
    onChange({ ...value, [key]: next });
  const openText = (field: LongTextField) => {
    setTextDraft(value[field]);
    setEditingText(field);
  };
  const modelKnown =
    value.model === "organization-default" || modelInfo?.options.some((option) => option.id === value.model && option.linked !== false);
  const codexLinked = modelInfo?.options.some(option => option.provider === "codex" && option.linked === true);

  return (
    <>
      <FormPanel title="Details">
        {/* Whether it runs at all comes first, and is shown when creating too,
            so an automation can be saved paused. */}
        <FormField
          action={
            <FormSwitch
              aria-label="Enable agent"
              checked={value.enabled !== false}
              onCheckedChange={(checked) => set("enabled", checked)}
            />
          }
          label="Enable agent"
        />
        <FormField htmlFor={`${ids}-name`} label="Agent name">
          <FormInput
            aria-label="Agent name"
            id={`${ids}-name`}
            onChange={(event) => set("name", event.target.value)}
            placeholder="e.g. Radar"
            required
            value={value.name}
          />
        </FormField>
        <FormField htmlFor={`${ids}-description`} label="Agent job" description="A short label that helps people recognize what this agent does.">
          <FormInput
            aria-label="Agent job"
            id={`${ids}-description`}
            maxLength={160}
            required={value.description !== undefined}
            onChange={(event) => set("description", event.target.value)}
            placeholder="e.g. Tracks competitor prices"
            value={value.description ?? ""}
          />
        </FormField>
        <FormField hint={value.trigger.type ? triggerTypeLabel(value.trigger.type) : undefined} label="Trigger">
          <AutomationTriggerEditor
            allowPersonalEmailAccounts={creating || allowPersonalEmailAccounts}
            onEmailAccountRequiredChange={onEmailAccountRequiredChange}
            onChange={(patch) => onChange({ ...value, ...patch })}
            onConnectService={onConnectService}
            removable={creating}
            value={value}
            webhookUrl={webhookUrl}
            webhookSigning={webhookSigning}
          />
        </FormField>
        <FormField
          description="Standing instructions the agent follows on every run. It can refine these itself over time."
          htmlFor={creating ? `${ids}-instructions` : undefined}
          label="Agent instructions"
        >
          {creating ? (
            <FormTextarea
              aria-label="Agent Instructions"
              className="min-h-44"
              id={`${ids}-instructions`}
              onChange={(event) => set("standingInstructions", event.target.value)}
              placeholder="e.g. Summarize yesterday's customer conversations and flag anything urgent."
              value={value.standingInstructions}
            />
          ) : (
            <TextPreview
              action="Edit Instructions"
              empty="No instructions yet."
              onAction={() => openText("standingInstructions")}
              text={value.standingInstructions}
            />
          )}
        </FormField>
      </FormPanel>

      <FormPanel title="Settings">
        <FormField htmlFor={`${ids}-model`} label="Model">
          <FormSelect
            aria-label="Model"
            id={`${ids}-model`}
            onValueChange={(model) => set("model", model)}
            options={[
              { value: "organization-default", label: "Organization Default" },
              ...(modelKnown || (creating && value.model.startsWith("codex")) ? [] : [{ value: value.model, label: modelLabels?.find((option) => option.id === value.model)?.label ?? value.model }]),
              ...(modelInfo?.options.filter(option => option.linked !== false).map((option) => ({ value: option.id, label: option.label })) ?? []),
            ]}
            value={value.model}
          />
        </FormField>
        {value.model.startsWith("codex") && codexLinked === false && (
          <MutedText>The Codex account this agent's owner selected is unavailable. Runs are blocked until the owner reconnects Codex or selects another Codex account in Models. This agent's assigned model will not change.</MutedText>
        )}
        {!creating && (
          <FormField label="Memory">
            <TextPreview
              action={value.memory ? "Edit memory" : "Add memory"}
              empty={MEMORY_PLACEHOLDER}
              onAction={() => openText("memory")}
              text={value.memory}
            />
          </FormField>
        )}
      </FormPanel>

      {editingText !== null && (
        <Modal
          className="sm:max-w-3xl"
          description="Apply your changes, then save the agent."
          layout="stack"
          onClose={() => setEditingText(null)}
          title={editingText === "memory" ? "Edit memory" : "Edit instructions"}
        >
          <FormTextarea
            aria-label={editingText === "memory" ? "Memory" : "Agent Instructions"}
            className="h-[50vh]"
            placeholder={editingText === "memory" ? MEMORY_PLACEHOLDER : undefined}
            onChange={(event) => setTextDraft(event.target.value)}
            value={textDraft}
          />
          <DialogActions
            confirmLabel="Apply changes"
            onCancel={() => setEditingText(null)}
            onConfirm={() => {
              if (editingText) set(editingText, textDraft);
              setEditingText(null);
            }}
          />
        </Modal>
      )}
    </>
  );
}
