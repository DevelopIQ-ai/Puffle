"use client";

import type { ReactNode } from "react";
import { Modal } from "@/components/ui/modal";

/**
 * Asks before something that cannot be taken back, such as disconnecting an
 * account. It is the console's one modal with a Cancel and a red confirm
 * button, so it looks exactly like every other modal.
 */
export function ConfirmDialog({
  title,
  children,
  confirmLabel,
  busyLabel = "Saving",
  busy = false,
  onCancel,
  onConfirm
}: {
  title: string;
  children: ReactNode;
  confirmLabel: string;
  busyLabel?: string;
  busy?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <Modal
      title={title}
      role="alertdialog"
      autoFocusButton="secondary"
      maxWidth="sm"
      brand={false}
      onClose={() => { if (!busy) onCancel(); }}
      secondaryAction={{ label: "Cancel", onClick: onCancel, disabled: busy }}
      destructiveAction={{ label: confirmLabel, onClick: onConfirm, disabled: busy, loading: busy, loadingLabel: busyLabel }}
    >
      {children}
    </Modal>
  );
}
