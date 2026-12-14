"use client";

import { CheckIcon, LoaderIcon } from "@/components/ui/icons";
import { ActionButton } from "@/components/ui/action-button";
import { MutedText } from "@/components/ui/typography";

/** Saved, then the way out and the way forward, at the foot of the form. */
export function AutomationFormActions({
  creating,
  saving,
  saved,
  canSave,
  onCancel,
}: {
  creating: boolean;
  saving: boolean;
  saved: boolean;
  canSave: boolean;
  onCancel: () => void;
}) {
  return (
    <div className="flex items-center justify-end gap-2">
      {saved && (
        <MutedText as="span" className="mr-auto flex items-center gap-1" role="status">
          <CheckIcon className="size-3" /> Saved
        </MutedText>
      )}
      {/* The same two buttons the rest of the console uses, at the size this
          form already had, so New automation and Create automation are one
          button rather than two that happen to look alike. */}
      <ActionButton onClick={onCancel} size="sm" variant="outline">
        Cancel
      </ActionButton>
      <ActionButton disabled={!canSave} size="sm" type="submit" variant="primary">
        {saving && <LoaderIcon className="size-3 animate-spin" />}
        {saving ? (creating ? "Creating..." : "Saving...") : creating ? "Create agent" : "Save changes"}
      </ActionButton>
    </div>
  );
}
