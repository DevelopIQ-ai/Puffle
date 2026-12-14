"use client";

import { useEffect, useRef, useState } from "react";
import { UploadIcon } from "@/components/ui/icons";
import { ConfirmDialog } from "./confirm-dialog";
import { PaneHeader } from "./pane-header";
import { ApiError, saveInstructions, type OrgInstructions } from "@/lib/console-api";
import { needsClearConfirmation } from "@/lib/config-ui";

export interface InstructionsPaneProps {
  instructions: OrgInstructions;
  onSaved: (instructions: OrgInstructions) => void;
}

/**
 * The org's instructions, appended after the shared prompt rather than
 * replacing it, so the pane says so plainly: nothing written here can remove
 * the identity, memory, or security rules the app owns.
 */
export function InstructionsPane({ instructions, onSaved }: InstructionsPaneProps) {
  const { markdown, limit, canManage, readOnlyReason, revision, tokens, tokenBudget } = instructions;
  const [draft, setDraft] = useState(markdown);
  const [status, setStatus] = useState<"idle" | "saving" | "saved">("idle");
  const [error, setError] = useState<string | null>(null);
  const [staleRevision, setStaleRevision] = useState<number | null>(null);
  const [confirmingClear, setConfirmingClear] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // The pane mounts before its API read finishes. Keep the editor aligned with
  // the loaded revision instead of permanently retaining the empty bootstrap
  // value from the first render.
  useEffect(() => {
    setDraft(markdown);
  }, [markdown, revision]);

  const dirty = draft !== markdown;
  const isClearing = markdown.trim().length > 0 && draft.trim().length === 0;
  const hasContent = draft.trim().length > 0 && draft.trim() !== markdown.trim();
  const canSave = dirty && (hasContent || isClearing);
  const estimatedTokens = dirty ? Math.ceil(draft.length / 4) : tokens;
  const overBudget = estimatedTokens > tokenBudget;
  const nearBudget = !overBudget && estimatedTokens > tokenBudget * 0.8;

  const handleFileUpload = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (e) => {
      const content = e.target?.result;
      if (typeof content === "string") {
        setDraft(content.slice(0, limit));
        setStatus("idle");
        setStaleRevision(null);
      }
    };
    reader.readAsText(file);
    event.target.value = "";
  };

  const save = async (textToSave?: string) => {
    const payload = textToSave !== undefined ? textToSave : draft;
    setStatus("saving");
    setError(null);
    setStaleRevision(null);
    try {
      const next = await saveInstructions(payload, revision);
      onSaved(next);
      setDraft(next.markdown);
      setStatus("saved");
      setConfirmingClear(false);
    } catch (cause: unknown) {
      setStatus("idle");
      if (cause instanceof ApiError) {
        if (cause.status === 409 && cause.details?.error === "stale_revision") {
          setStaleRevision((cause.details?.currentRevision as number) ?? null);
          setError("Someone else saved while you were editing. Reload to see the latest version, then re-apply your changes.");
          return;
        }
        setError(cause.message);
      } else {
        setError(String(cause));
      }
    }
  };

  const onClickSave = () => {
    if (isClearing) {
      setConfirmingClear(true);
      return;
    }
    void save();
  };

  return (
    <div className="content">
      <PaneHeader
        subtitle={
          canManage
            ? "Give Puffle the context and working preferences it should carry into every conversation."
            : "Your org's instructions are shown read-only. Ask an admin or someone with the org:config:manage permission to make changes."
        }
        title="Instructions"
      />

      {error !== null && (
        <p className="composer-error">
          {error}
          {staleRevision !== null && (
            <>
              {" "}
              <button
                className="button small"
                onClick={() => window.location.reload()}
                type="button"
              >
                Reload
              </button>
            </>
          )}
        </p>
      )}

      {(nearBudget || overBudget) && (
        <p className={`composer-error${overBudget ? "" : " warning"}`}>
          {overBudget
            ? "These instructions are too long to use reliably. Shorten them or move task-specific guidance into Skills."
            : "These instructions are getting full. Move task-specific guidance into Skills to keep them focused."}
        </p>
      )}

      <section className="instruction-editor" data-unsaved-changes={dirty || undefined}>
        <textarea
          aria-label="Standing instructions"
          data-tour="instructions-editor"
          className="field-input focus:!border-neutral-400 dark:focus:!border-[var(--puffle-border-strong)] focus:!outline-none focus:!ring-0 focus-visible:!ring-0 focus:!shadow-none transition-colors"
          disabled={!canManage}
          maxLength={limit}
          onChange={(event) => {
            setDraft(event.target.value);
            setStatus("idle");
            setStaleRevision(null);
          }}
          placeholder={canManage ? "We are a two-person hardware shop in Indianapolis.\nAlways confirm before emailing a customer." : ""}
          rows={14}
          value={draft}
        />

        <div className="instruction-actions">
          <div className="instruction-tools">
            {canManage && (
              <>
                <input
                  accept=".md,.txt,text/markdown,text/plain"
                  className="hidden"
                  onChange={handleFileUpload}
                  ref={fileInputRef}
                  style={{ display: "none" }}
                  type="file"
                />
                <button
                  className="button small"
                  onClick={() => fileInputRef.current?.click()}
                  type="button"
                >
                  <UploadIcon className="size-3.5 mr-1" />
                  <span>Upload .md or .txt</span>
                </button>
              </>
            )}
            <span className="field-hint">
              {!canManage
                ? readOnlyReason === "insufficient_permissions" ? "Read-only: you do not have permission to edit." : "Read-only"
                : status === "saved" ? "Saved. Puffle will use this on your next message." : `${draft.length.toLocaleString()} of ${limit.toLocaleString()} characters`}
            </span>
          </div>
          {canManage && (
            <button
              className="button primary"
              disabled={!canSave || status === "saving"}
              onClick={onClickSave}
              type="button"
            >
              {status === "saving" ? "Saving" : "Save changes"}
            </button>
          )}
        </div>
      </section>

      {confirmingClear && (
        <ConfirmDialog
          busy={status === "saving"}
          confirmLabel="Clear instructions"
          onCancel={() => setConfirmingClear(false)}
          onConfirm={() => void save("")}
          title="Clear standing instructions?"
        >
          <p>Puffle will stop using these instructions in future conversations.</p>
          <p>The previous version remains in history and can be restored later.</p>
        </ConfirmDialog>
      )}
    </div>
  );
}
