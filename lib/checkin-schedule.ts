// Pure, browser-safe check-in schedule helpers: 5-field cron <-> friendly builder state.
export const COORDINATOR_CHECKIN_MAX_MESSAGE = 8000;

export const CHECKIN_WEEKDAY_NAMES = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
] as const;

export const CHECKIN_WEEKDAY_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

export type CheckinScheduleMode = "daily" | "weekdays" | "weekly" | "monthly" | "custom";

export type CheckinSchedule = {
  mode: CheckinScheduleMode;
  /** HH:MM in 24-hour time. */
  time: string;
  /** 0 = Sunday .. 6 = Saturday. */
  weekdays: number[];
  /** 1..31 */
  monthDay: number;
};

const CUSTOM_SCHEDULE: CheckinSchedule = {
  mode: "custom",
  time: "09:00",
  weekdays: [1],
  monthDay: 1,
};

function parseWeekdayList(field: string): number[] | null {
  const days = new Set<number>();
  for (const part of field.split(",")) {
    const range = /^(\d)-(\d)$/.exec(part);
    if (range !== null) {
      const from = Number(range[1]);
      const to = Number(range[2]);
      if (from > to || to > 7) return null;
      for (let day = from; day <= to; day += 1) days.add(day === 7 ? 0 : day);
      continue;
    }
    if (!/^\d$/.test(part)) return null;
    const day = Number(part);
    if (day > 7) return null;
    days.add(day === 7 ? 0 : day);
  }
  return days.size === 0 ? null : [...days].sort((a, b) => a - b);
}

export function checkinScheduleFromCron(cron: string): CheckinSchedule {
  const fields = cron.trim().split(/\s+/);
  if (fields.length !== 5) return CUSTOM_SCHEDULE;
  const [minute, hour, day, month, weekday] = fields;
  if (!/^\d{1,2}$/.test(minute) || !/^\d{1,2}$/.test(hour) || month !== "*") {
    return CUSTOM_SCHEDULE;
  }
  const minutes = Number(minute);
  const hours = Number(hour);
  if (minutes > 59 || hours > 23) return CUSTOM_SCHEDULE;
  const time = `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}`;
  if (day === "*") {
    if (weekday === "*") return { mode: "daily", time, weekdays: [1], monthDay: 1 };
    if (weekday === "1-5") return { mode: "weekdays", time, weekdays: [1, 2, 3, 4, 5], monthDay: 1 };
    const weekdays = parseWeekdayList(weekday);
    if (weekdays === null) return CUSTOM_SCHEDULE;
    if (weekdays.length === 5 && weekdays.every((d, i) => d === i + 1)) {
      return { mode: "weekdays", time, weekdays, monthDay: 1 };
    }
    return { mode: "weekly", time, weekdays, monthDay: 1 };
  }
  if (weekday === "*" && /^\d{1,2}$/.test(day)) {
    const monthDay = Number(day);
    if (monthDay >= 1 && monthDay <= 31) {
      return { mode: "monthly", time, weekdays: [1], monthDay };
    }
  }
  return CUSTOM_SCHEDULE;
}

export function checkinCronFromSchedule(schedule: CheckinSchedule, currentCron: string): string {
  if (schedule.mode === "custom") return currentCron;
  const match = /^(\d{1,2}):(\d{2})$/.exec(schedule.time);
  const hours = match === null ? 9 : Math.min(23, Number(match[1]));
  const minutes = match === null ? 0 : Math.min(59, Number(match[2]));
  const time = `${minutes} ${hours}`;
  if (schedule.mode === "daily") return `${time} * * *`;
  if (schedule.mode === "weekdays") return `${time} * * 1-5`;
  if (schedule.mode === "monthly") {
    const day = Math.min(31, Math.max(1, Math.trunc(schedule.monthDay) || 1));
    return `${time} ${day} * *`;
  }
  const weekdays = [...new Set(schedule.weekdays)].sort((a, b) => a - b);
  const days = weekdays.length === 0 ? [1] : weekdays;
  if (days.length === 5 && days.every((d, i) => d === i + 1)) return `${time} * * 1-5`;
  return `${time} * * ${days.join(",")}`;
}

export function describeCheckinCron(cron: string): string {
  const schedule = checkinScheduleFromCron(cron);
  if (schedule.mode === "custom") return cron;
  const time = schedule.time;
  if (schedule.mode === "daily") return `daily at ${time}`;
  if (schedule.mode === "weekdays") return `weekdays at ${time}`;
  if (schedule.mode === "monthly") return `monthly on day ${schedule.monthDay} at ${time}`;
  if (schedule.weekdays.length === 1) return `${CHECKIN_WEEKDAY_NAMES[schedule.weekdays[0]]}s at ${time}`;
  return `${schedule.weekdays.map((day) => CHECKIN_WEEKDAY_SHORT[day]).join(", ")} at ${time}`;
}
