import { CronExpressionParser } from "cron-parser";

const LOCAL_TIME = /^(?:[01]\d|2[0-3]):[0-5]\d$/u;

export function normalizeAutomationCron(value: string): string {
  const cron = value.trim().replace(/\s+/g, " ");
  if (cron.startsWith("@") || cron.split(" ").length !== 5) {
    throw new Error("agent schedules require a five-field cron expression");
  }
  try {
    CronExpressionParser.parse(`0 ${cron}`, { strict: true });
  } catch (cause) {
    throw new Error("agent schedule is not a valid five-field cron expression", { cause });
  }
  return cron;
}

export function nextAutomationOccurrence(cron: string, timezone: string, after: Date): Date {
  if (!Number.isFinite(after.getTime())) throw new Error("schedule reference time is invalid");
  try {
    return CronExpressionParser.parse(`0 ${normalizeAutomationCron(cron)}`, {
      currentDate: after,
      strict: true,
      tz: timezone
    }).next().toDate();
  } catch (cause) {
    throw new Error("agent schedule timezone or expression is invalid", { cause });
  }
}

function intervalCron(time: string): string {
  if (!LOCAL_TIME.test(time)) throw new Error("agent schedule time must use HH:MM");
  const [hour, minute] = time.split(":");
  return `${Number(minute)} ${Number(hour)} * * *`;
}

export function firstAutomationIntervalOccurrence(time: string, timezone: string, after: Date): Date {
  return nextAutomationOccurrence(intervalCron(time), timezone, after);
}

export function nextAutomationIntervalOccurrence(
  everyDays: number,
  time: string,
  timezone: string,
  previous: Date,
  after: Date
): Date {
  if (!Number.isSafeInteger(everyDays) || everyDays < 1 || everyDays > 365) {
    throw new Error("agent schedule interval must be between 1 and 365 days");
  }
  if (!Number.isFinite(previous.getTime()) || !Number.isFinite(after.getTime())) {
    throw new Error("schedule reference time is invalid");
  }
  const cron = intervalCron(time);
  let next = previous;
  do {
    for (let day = 0; day < everyDays; day++) {
      next = nextAutomationOccurrence(cron, timezone, next);
    }
  } while (next <= after);
  return next;
}
