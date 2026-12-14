"use client";

import { useEffect, useRef, useState } from "react";
import { Modal } from "@/components/ui/modal";
import { sendFeedback } from "@/lib/console-api";
import { FEEDBACK_NOTE_LIMIT, FEEDBACK_SENT_HINT, FEEDBACK_TOO_LONG_HINT, feedbackErrorCopy } from "@/lib/feedback-command";
import { useToast } from "@/components/ui/toast-indicator";

/**
 * The sidebar's way to the same `/api/feedback` note the `/feedback` command
 * sends, for a member who is not in a chat or does not know the command.
 */
export function FeedbackDialog({ onClose }: { onClose: () => void }) {
  const { showToast } = useToast();
  const [note, setNote] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const field = useRef<HTMLTextAreaElement | null>(null);
  const trimmed = note.trim();
  const tooLong = trimmed.length > FEEDBACK_NOTE_LIMIT;

  useEffect(() => {
    field.current?.focus();
  }, []);

  const submit = async () => {
    if (trimmed.length === 0 || tooLong || sending) return;
    setSending(true);
    setError(null);
    try {
      await sendFeedback(trimmed);
      showToast(FEEDBACK_SENT_HINT, "success");
      onClose();
    } catch (cause) {
      setError(feedbackErrorCopy(cause));
      setSending(false);
    }
  };

  return (
    <Modal
      dismissible={!sending}
      footer={
        <footer className="confirm-actions">
          <button className="button" disabled={sending} onClick={onClose} type="button">Cancel</button>
          <button
            className="button primary"
            disabled={sending || trimmed.length === 0 || tooLong}
            onClick={() => void submit()}
            type="button"
          >
            {sending ? "Sending" : "Send"}
          </button>
        </footer>
      }
      maxWidth="max-w-[440px]"
      onClose={() => { if (!sending) onClose(); }}
      title="Send feedback"
    >
      <textarea
        aria-label="Feedback"
        className="feedback-dialog-field"
        disabled={sending}
        onChange={(event) => setNote(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            void submit();
          }
        }}
        placeholder="Describe the issue or idea"
        ref={field}
        value={note}
      />
      <p>Your note goes to the Puffle team with your name and workspace.</p>
      {tooLong && <p className="feedback-dialog-error">{FEEDBACK_TOO_LONG_HINT}</p>}
      {error !== null && <p className="feedback-dialog-error" role="alert">{error}</p>}
    </Modal>
  );
}
