"use client";

import { useState } from "react";
import { Modal } from "@/components/ui/modal";

export function RenameChatDialog({
  title,
  onCancel,
  onRename
}: {
  title: string;
  onCancel: () => void;
  onRename: (name: string) => void;
}) {
  const [name, setName] = useState(title);
  const trimmed = name.trim();
  const canSave = trimmed.length > 0 && trimmed !== title;

  const save = () => {
    if (canSave) onRename(trimmed);
  };

  return (
    <Modal
      autoFocusButton="none"
      dividers={false}
      maxWidth="md"
      onClose={onCancel}
      primaryAction={{ label: "Save", onClick: save, disabled: !canSave }}
      secondaryAction={{ label: "Cancel", onClick: onCancel }}
      title="Rename chat"
    >
      <form
        className="py-2"
        onSubmit={(event) => {
          event.preventDefault();
          save();
        }}
      >
        <label className="mb-1.5 block text-neutral-700 text-chip dark:text-neutral-300">
          New name
        </label>
        {/* eslint-disable-next-line jsx-a11y/no-autofocus */}
        <input
          aria-label="New name"
          autoComplete="off"
          autoFocus
          className="field-input h-9 w-full text-body"
          maxLength={120}
          onChange={(event) => setName(event.target.value)}
          onFocus={(event) => event.currentTarget.select()}
          value={name}
        />
      </form>
    </Modal>
  );
}
