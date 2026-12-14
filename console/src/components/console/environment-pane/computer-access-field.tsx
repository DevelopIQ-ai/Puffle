"use client";

/**
 * Whether the commands Puffle runs on its computer get this variable, the way
 * a terminal gets a `.env`. Off by default, and the description says plainly
 * what turning it on means: the value is then inside the computer.
 */
export function ComputerAccessField({
  id,
  checked,
  onChange,
  disabled
}: {
  id: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <label className="flex cursor-pointer items-start gap-2.5" htmlFor={id}>
      <input
        checked={checked}
        className="mt-0.5 size-3.5 shrink-0 accent-[var(--puffle-fill)]"
        disabled={disabled}
        id={id}
        onChange={(event) => onChange(event.target.checked)}
        type="checkbox"
      />
      <span className="space-y-0.5">
        <span className="block text-item-title text-[#3F3F3F] dark:text-foreground">Available on computer</span>
        <span className="block text-caption text-puffle-muted">
          Commands Puffle runs on its computer get this variable, for tests, builds and CLIs. Puffle and the code it runs
          can read it there. It is hidden from command output.
        </span>
      </span>
    </label>
  );
}
