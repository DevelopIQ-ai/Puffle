import { useState } from "react";
import { PillInput, PillSelect, PillText } from "@/components/ui/pill-controls";
import {
  WEEKDAYS,
  configText,
  scheduleCron,
  scheduleFrequency,
  scheduleLabel,
  type ScheduleFrequency,
} from "@/lib/automation-editor";
import { TimePicker } from "@/components/ui/time-picker";
import { TimezoneSelect } from "./timezone-select";
import { TriggerRow } from "./trigger-card";
import type { TriggerViewProps } from "./types";

const FREQUENCIES = [
  { value: "hourly", label: "Hour" },
  { value: "daily", label: "Day" },
  { value: "weekly", label: "Week" },
  { value: "custom", label: "Custom" },
];

/**
 * "Every [Day] at [09:00] [UTC]", "Every [Week] on [Monday] at ...", or a raw
 * cron expression for anything the presets cannot say.
 */
export function ScheduleTrigger({ config, onConfigChange, leading, trailing }: TriggerViewProps) {
  const cron = configText(config, "cron", "0 9 * * *");
  const timezone = configText(config, "timezone", "UTC");
  const [customMode, setCustomMode] = useState(false);
  const frequency: ScheduleFrequency = customMode ? "custom" : scheduleFrequency(cron);
  const [minute, hour, , , day] = cron.split(/\s+/);
  const time = `${/^\d+$/.test(hour) ? hour.padStart(2, "0") : "09"}:${/^\d+$/.test(minute) ? minute.padStart(2, "0") : "00"}`;
  const weekday = /^[0-6]$/.test(day) ? day : "1";
  const setCron = (next: ScheduleFrequency, nextTime = time, nextDay = weekday) =>
    onConfigChange({ cron: scheduleCron(next, nextTime, nextDay) });

  return (
    <TriggerRow icon={leading} trailing={trailing}>
      {frequency !== "custom" && <PillText>Every</PillText>}
      <PillSelect
        aria-label="Frequency"
        onValueChange={(value) => {
          const next = value as ScheduleFrequency;
          setCustomMode(next === "custom");
          if (next !== "custom") setCron(next);
        }}
        options={FREQUENCIES}
        value={frequency}
      />
      {frequency === "custom" && (
        <PillInput
          aria-label="Cron expression"
          className="w-32 font-mono"
          onChange={(event) => onConfigChange({ cron: event.target.value })}
          placeholder="0 9 * * 1"
          required
          spellCheck={false}
          title="Minute, hour, day of month, month, day of week."
          value={cron}
        />
      )}
      {/* The custom expression read back in words, so it can be checked without reading cron. */}
      {frequency === "custom" && <PillText>{scheduleLabel(cron)}</PillText>}
      {frequency === "weekly" && (
        <>
          <PillText>on</PillText>
          <PillSelect
            aria-label="Day of week"
            onValueChange={(value) => setCron("weekly", time, value)}
            options={WEEKDAYS.map((label, index) => ({ value: String(index), label }))}
            value={weekday}
          />
        </>
      )}
      {frequency === "hourly" && (
        <>
          <PillText>at</PillText>
          <TimePicker
            aria-label="Minute past the hour"
            minuteOnly
            onValueChange={(value) => setCron("hourly", value)}
            value={time}
          />
        </>
      )}
      {(frequency === "daily" || frequency === "weekly") && (
        <>
          <PillText>at</PillText>
          <TimePicker aria-label="Time of day" onValueChange={(value) => setCron(frequency, value)} value={time} />
        </>
      )}
      <PillText>Timezone</PillText>
      <TimezoneSelect value={timezone} onValueChange={(value) => onConfigChange({ timezone: value })} />
    </TriggerRow>
  );
}
