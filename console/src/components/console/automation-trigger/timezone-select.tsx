import { useMemo } from "react";
import { PillSelect } from "@/components/ui/pill-controls";
import { timezoneOffsetLabel } from "@/lib/automation-editor";

/** A timezone pill that reads as its UTC offset and lists every zone by name. */
export function TimezoneSelect({ value, onValueChange }: { value: string; onValueChange: (value: string) => void }) {
  const options = useMemo(
    () =>
      [...new Set([value, "UTC", ...Intl.supportedValuesOf("timeZone")])].map((zone) => ({
        value: zone,
        label: `${zone} (${timezoneOffsetLabel(zone)})`,
      })),
    [value],
  );
  return (
    <PillSelect
      aria-label="Timezone"
      display={timezoneOffsetLabel(value)}
      onValueChange={onValueChange}
      options={options}
      value={value}
    />
  );
}
