"use client";

import { ConfirmDialog } from "./confirm-dialog";

export const DELETE_CHAT_TITLE = "Delete this chat?";

export const DELETE_CHAT_DETAIL = "This permanently removes its messages and history.";

export function DeleteChatDialog({
  open,
  onCancel,
  onConfirm
}: {
  open: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  if (!open) return null;

  return (
    <ConfirmDialog
      confirmLabel="Delete"
      onCancel={onCancel}
      onConfirm={onConfirm}
      title={DELETE_CHAT_TITLE}
    >
      {DELETE_CHAT_DETAIL}
    </ConfirmDialog>
  );
}
