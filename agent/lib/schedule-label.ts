/**
 * A schedule in plain words. Agents still store and run on cron, but nobody
 * reading the console or a chat card should have to read cron, so every
 * expression is described, and one that cannot be is called a custom
 * schedule rather than shown raw.
 *
 * Pure and dependency free, so the console and the runtime share it.
 */

const WEEKDAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"] as const;
const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"] as const;
const WEEKDAY_ALIASES = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];
const MONTH_ALIASES = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];

const SHORTCUTS: Record<string, string> = {
  "@yearly": "0 0 1 1 *",
  "@annually": "0 0 1 1 *",
  "@monthly": "0 0 1 * *",
  "@weekly": "0 0 * * 0",
  "@daily": "0 0 * * *",
  "@midnight": "0 0 * * *",
  "@hourly": "0 * * * *",
};

/** What a schedule that cannot be put into words is called instead. */
export const CUSTOM_SCHEDULE_LABEL = "Custom schedule";

/** A 24-hour clock time as a 12-hour one, e.g. 18:05 as "6:05 PM". */
export function clockLabel(hour: number, minute: number): string {
  return `${hour % 12 || 12}:${String(minute).padStart(2, "0")} ${hour < 12 ? "AM" : "PM"}`;
}

/** "a", "a and b", "a, b and c". */
export function listLabel(items: readonly string[]): string {
  return items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

function ordinal(day: number): string {
  const tens = day % 100;
  const suffix = tens >= 11 && tens <= 13 ? "th" : ["th", "st", "nd", "rd"][day % 10] ?? "th";
  return `${day}${suffix}`;
}

/** "9 AM", for an hour named on its own. */
function hourLabel(hour: number): string {
  return `${hour % 12 || 12} ${hour < 12 ? "AM" : "PM"}`;
}

/**
 * The values one cron field names, sorted, or null when it is not valid cron:
 * `*`, a value, a range, a step over either (`*\/15`, `1-23/2`, `5/10`), names
 * where the field takes them, and comma lists of all of these.
 */
function cronField(field: string, min: number, max: number, names: readonly string[] = [], nameBase = min): number[] | null {
  const value = (text: string): number | null => {
    const named = names.indexOf(text.toUpperCase());
    if (named !== -1) return named + nameBase;
    return /^\d+$/u.test(text) ? Number(text) : null;
  };
  const values = new Set<number>();
  for (const part of field.split(",")) {
    const match = /^([^/]+)(?:\/(\d+))?$/u.exec(part);
    if (!match) return null;
    const step = match[2] === undefined ? 1 : Number(match[2]);
    if (step < 1) return null;
    let start: number | null;
    let end: number | null;
    if (match[1] === "*") {
      start = min;
      end = max;
    } else {
      const endpoints = match[1].split("-");
      // A range has two ends; "9-10-11" is a typo, not a range.
      if (endpoints.length > 2) return null;
      const [from, to] = endpoints;
      start = value(from);
      end = to === undefined ? (match[2] === undefined ? start : max) : value(to);
    }
    if (start === null || end === null || start < min || end > max || start > end) return null;
    for (let each = start; each <= end; each += step) values.add(each);
  }
  return [...values].sort((a, b) => a - b);
}

/** The gap between evenly spaced values, or null when they are not evenly spaced. */
function spacing(values: readonly number[]): number | null {
  if (values.length < 2) return null;
  const gap = values[1] - values[0];
  return values.every((each, index) => index === 0 || each - values[index - 1] === gap) ? gap : null;
}

/**
 * Which days a schedule runs, phrased two ways: `lead` opens a sentence before
 * its times ("Weekdays at 9:00 AM"), `on` follows a cadence ("Every hour on
 * weekdays") and is empty when the schedule runs every day.
 */
interface DayScope {
  lead: string;
  on: string;
}

function weekdayScope(days: readonly number[]): DayScope {
  const key = [...new Set(days.map((day) => day % 7))].sort((a, b) => a - b).join(",");
  if (key === "0,1,2,3,4,5,6") return { lead: "Daily", on: "" };
  if (key === "1,2,3,4,5") return { lead: "Weekdays", on: " on weekdays" };
  if (key === "0,6") return { lead: "Weekends", on: " on weekends" };
  const names = listLabel(key.split(",").map((day) => `${WEEKDAY_NAMES[Number(day)]}s`));
  return { lead: names, on: ` on ${names}` };
}

/** The days a schedule runs. Cron runs on either day field when both name days. */
function dayScope(dayField: string, weekdayField: string, inSomeMonths: boolean): DayScope | null {
  const dates = dayField === "*" ? null : cronField(dayField, 1, 31);
  const weekdays = weekdayField === "*" ? null : cronField(weekdayField, 0, 7, WEEKDAY_ALIASES, 0);
  if ((dayField !== "*" && dates === null) || (weekdayField !== "*" && weekdays === null)) return null;
  const weekly = weekdays === null ? null : weekdayScope(weekdays);
  if (dates === null) return weekly ?? { lead: "Daily", on: "" };
  const list = listLabel(dates.map(ordinal));
  if (weekly !== null) {
    const both = `the ${list} of each month and on ${weekly.on === "" ? "every day" : weekly.on.slice(4)}`;
    return { lead: `On ${both}`, on: ` on ${both}` };
  }
  return inSomeMonths
    ? { lead: `On the ${list}`, on: ` on the ${list}` }
    : { lead: `Monthly on the ${list}`, on: ` on the ${list} of each month` };
}

/**
 * The hours a minute cadence runs within: "" for all day, otherwise each
 * unbroken stretch of hours as clock times, "from 9:00 AM to 9:45 AM and from
 * 3:00 PM to 3:45 PM". Past a few stretches, the hours are named instead.
 */
function hourSpan(hours: readonly number[], firstMinute: number, lastMinute: number): string {
  if (hours.length === 24) return "";
  const stretches: number[][] = [];
  for (const hour of hours) {
    const current = stretches.at(-1);
    if (current !== undefined && hour === current.at(-1)! + 1) current.push(hour);
    else stretches.push([hour]);
  }
  if (stretches.length > 3) return ` in the ${listLabel(hours.map(hourLabel))} hours`;
  return ` ${listLabel(stretches.map((stretch) => `from ${clockLabel(stretch[0], firstMinute)} to ${clockLabel(stretch.at(-1)!, lastMinute)}`))}`;
}

/**
 * An hour cadence with its first runs spelled out, so "every 2 hours" also says
 * which hours: "Every 2 hours: 12:05 AM, 2:05 AM, 4:05 AM…". A cadence that
 * wraps around the whole day shows its first three runs; one that stops partway
 * through the day shows its first two and its last.
 */
function hourCadence(gap: number, hours: readonly number[], minute: number): { every: string; times: string } {
  const at = (hour: number) => clockLabel(hour, minute);
  const wholeDay = hours.length * gap === 24;
  const times = wholeDay
    ? `${hours.slice(0, 3).map(at).join(", ")}…`
    : `${hours.slice(0, 2).map(at).join(", ")} … ${at(hours.at(-1)!)}`;
  return { every: gap === 1 ? "Every hour" : `Every ${gap} hours`, times };
}

/** The times of day a schedule fires: a lead ("at ..."), a cadence, or an hour cadence with its first runs. */
function timesOfDay(minutes: readonly number[], hours: readonly number[]): { cadence: string } | { at: string } | { every: string; times: string } {
  if (minutes.length > 1) {
    // A handful of runs reads best as the times themselves.
    if (hours.length < 24 && minutes.length * hours.length <= 6) {
      return { at: listLabel(hours.flatMap((hour) => minutes.map((minute) => clockLabel(hour, minute)))) };
    }
    const gap = spacing(minutes);
    const steady = gap !== null && minutes[0] === 0 && 60 % gap === 0 && minutes.length === 60 / gap;
    const cadence = steady
      ? gap === 1 ? "Every minute" : `Every ${gap} minutes`
      : `At ${listLabel(minutes.map(String))} minutes past ${hours.length === 24 ? "every hour" : "the hour"}`;
    return { cadence: `${cadence}${hourSpan(hours, minutes[0], minutes.at(-1)!)}` };
  }
  const [minute] = minutes;
  const gap = hours.length > 1 ? spacing(hours) : null;
  // A few times read best as a plain list. Hour steps restart at midnight, so
  // */5 runs at 0, 5, 10, 15 and 20, then 4 hours later at midnight: listing
  // those keeps "every 5 hours" from promising a cadence it does not keep.
  const wraps = gap !== null && hours.length * gap === 24;
  if (gap !== null && (wraps ? hours.length > 4 : hours.length > 6)) return hourCadence(gap, hours, minute);
  return { at: listLabel(hours.map((hour) => clockLabel(hour, minute))) };
}

/** A cron expression in plain words, or `Custom schedule` when it is not one that can be read. */
export function describeCron(cron: string): string {
  // An own-property lookup, so text such as "constructor" is not read as a shortcut.
  const shortcut = cron.trim().toLowerCase();
  const expression = Object.hasOwn(SHORTCUTS, shortcut) ? SHORTCUTS[shortcut] : cron.trim();
  const parts = expression.split(/\s+/u);
  if (parts.length !== 5) return CUSTOM_SCHEDULE_LABEL;
  const [minuteField, hourField, dayField, monthField, weekdayField] = parts;
  const minutes = cronField(minuteField, 0, 59);
  const hours = cronField(hourField, 0, 23);
  const months = cronField(monthField, 1, 12, MONTH_ALIASES, 1);
  if (!minutes || !hours || !months) return CUSTOM_SCHEDULE_LABEL;
  const inSomeMonths = months.length < 12;
  const days = dayScope(dayField, weekdayField, inSomeMonths);
  if (!days) return CUSTOM_SCHEDULE_LABEL;
  const monthSuffix = inSomeMonths ? ` in ${listLabel(months.map((month) => MONTH_NAMES[month - 1]))}` : "";
  const times = timesOfDay(minutes, hours);
  if ("every" in times) return `${times.every}${days.on}${monthSuffix}: ${times.times}`;
  return "cadence" in times
    ? `${times.cadence}${days.on}${monthSuffix}`
    : `${days.lead} at ${times.at}${monthSuffix}`;
}

/** A cron schedule for people, with its timezone when one is given. */
export function scheduleLabel(cron: string | undefined, timezone?: string): string {
  if (!cron) return "Schedule unavailable";
  const label = describeCron(cron);
  return timezone ? `${label} (${timezone})` : label;
}
