"use client";

import { LockIcon } from "@/components/ui/icons";
import type { EnvVariableView } from "@/lib/console-api";
import { Modal } from "@/components/ui/modal";
import { variableDate, type VariablePerson } from "./variables-table";

/**
 * One variable's details. The value is shown only as dots and a lock: it is
 * write-only, so not even the person who saved it can read it back.
 */
export function VariableDetails({
  variable,
  canEdit,
  person,
  onClose,
  onEdit
}: {
  variable: EnvVariableView;
  canEdit: boolean;
  person: (userId: string) => VariablePerson;
  onClose: () => void;
  onEdit: () => void;
}) {
  const created = `Created ${variableDate(variable.createdAt)} by ${person(variable.createdBy).name}`;
  const updated = variable.updatedAt === variable.createdAt
    ? null
    : `Updated ${variableDate(variable.updatedAt)} by ${person(variable.updatedBy).name}`;
  return (
    <Modal
      brand={false}
      description={updated === null ? created : `${created} · ${updated}`}
      maxWidth="lg"
      onClose={onClose}
      primaryAction={canEdit ? { label: "Edit", onClick: onEdit } : undefined}
      secondaryAction={{ label: "Close", onClick: onClose }}
      title={variable.name}
    >
      <div className="flex flex-col gap-5 pt-1 select-text">
        <div className="space-y-1.5">
          <h3 className="text-item-title text-[#3F3F3F] dark:text-foreground">Value</h3>
          <div className="flex h-9 items-center gap-2 rounded-[8px] border border-[#EAEAEA] bg-tray/40 px-3 dark:border-[var(--puffle-border-subtle)]">
            <span aria-label="Hidden value" className="flex-1 font-mono tracking-widest text-puffle-muted">••••••••••••</span>
            <LockIcon aria-hidden className="size-3.5 shrink-0 text-puffle-muted" />
          </div>
          <p className="text-caption text-puffle-muted">
            {canEdit ? "Values are write-only. Edit the variable to replace it." : "Values are write-only. Only admins can replace an organization variable."}
          </p>
        </div>
        <div className="space-y-1.5">
          <h3 className="text-item-title text-[#3F3F3F] dark:text-foreground">Allowed host</h3>
          <p className="text-body text-puffle-muted">
            {variable.allowedHost === ""
              ? variable.onComputer
                ? "None. Puffle does not send this value to any website itself."
                : "None. Puffle cannot use this variable until an allowed host is set or it is made available on the computer."
              : <>Puffle can send this value only to <span className="font-mono text-puffle">{variable.allowedHost}</span>, over HTTPS.</>}
          </p>
        </div>
        <div className="space-y-1.5">
          <h3 className="text-item-title text-[#3F3F3F] dark:text-foreground">Computer</h3>
          <p className="text-body text-puffle-muted">
            {variable.onComputer
              ? "Available. Commands Puffle runs on its computer get this variable, and it is hidden from their output."
              : "Off. Commands on Puffle's computer do not get this variable."}
          </p>
        </div>
        {variable.note !== "" && (
          <div className="space-y-1.5">
            <h3 className="text-item-title text-[#3F3F3F] dark:text-foreground">Note</h3>
            <p className="text-body text-puffle-muted">{variable.note}</p>
          </div>
        )}
      </div>
    </Modal>
  );
}
