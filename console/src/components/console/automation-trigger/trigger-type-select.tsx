import type { ReactNode } from "react";
import { AtSignIcon, ClockIcon, FolderUpIcon, LinkIcon, PlusIcon, ZapIcon } from "@/components/ui/icons";
import { PillMenu, PillSelect } from "@/components/ui/pill-controls";

/** Every trigger type someone can choose, in menu order. */
export const TRIGGER_TYPES: readonly { value: string; label: string; icon: ReactNode }[] = [
  { value: "manual", label: "Manual", icon: <AtSignIcon /> },
  { value: "schedule", label: "Schedule", icon: <ClockIcon /> },
  // Stored as "webhook"; nobody outside this file needs to read it that way.
  { value: "webhook", label: "Link", icon: <LinkIcon /> },
];

/**
 * Types a saved trigger can hold that nobody may pick here: Puffle creates
 * them in chat, so they get a display name but never a menu entry.
 */
const DISPLAY_ONLY_TRIGGER_TYPES: Readonly<Record<string, { label: string; icon: ReactNode }>> = {
  drive: { label: "Drive upload", icon: <FolderUpIcon /> }
};

/** A trigger type's display name, or the raw type when it is not one of ours. */
export function triggerTypeLabel(type: string): string {
  return TRIGGER_TYPES.find((option) => option.value === type)?.label ?? DISPLAY_ONLY_TRIGGER_TYPES[type]?.label ?? type;
}

/** The icon that stands for a trigger type. */
export function TriggerIcon({ type }: { type: string }) {
  return <>{TRIGGER_TYPES.find((option) => option.value === type)?.icon ?? DISPLAY_ONLY_TRIGGER_TYPES[type]?.icon ?? <ZapIcon />}</>;
}

/** The leading icon of a trigger row, which also switches the trigger type. */
export function TriggerTypeSelect({ type, onTypeChange }: { type: string; onTypeChange: (type: string) => void }) {
  // The pill shows the type's icon; the list itself stays text only.
  const options = TRIGGER_TYPES.map(({ value, label }) => ({ value, label }));
  if (!options.some((option) => option.value === type)) options.push({ value: type, label: triggerTypeLabel(type) });
  return (
    <PillSelect
      aria-label="Trigger"
      icon={<TriggerIcon type={type} />}
      iconOnly
      onValueChange={onTypeChange}
      options={options}
      value={type}
    />
  );
}

/** "Add Trigger", which opens a menu of trigger types to start from. */
export function AddTriggerMenu({ onSelect }: { onSelect: (type: string) => void }) {
  return (
    <PillMenu
      icon={<PlusIcon />}
      items={TRIGGER_TYPES.map(({ value, label }) => ({ value, label }))}
      label="Add Trigger"
      onSelect={onSelect}
    />
  );
}
