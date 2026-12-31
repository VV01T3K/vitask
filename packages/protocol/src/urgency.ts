import type { Task, TaskTiming, Urgency } from "./domain.ts";

const DAY_MS = 86_400_000;

/** The calendar day at a moment, such as 2027-01-05: in the given time zone, or where this code runs. */
export function dayOf(at: number, timeZone?: string): string {
  const parts = new Intl.DateTimeFormat("en", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(at);
  const part = (type: string) => parts.find((one) => one.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}`;
}

/** The day that many days after another. */
export const addDays = (day: string, days: number) =>
  new Date(Date.parse(day) + days * DAY_MS).toISOString().slice(0, 10);

/** Whole days from one day to another; negative when it is past. */
export const daysUntil = (day: string, today: string) =>
  Math.round((Date.parse(day) - Date.parse(today)) / DAY_MS);

/**
 * How urgent a task is today. What the user chose wins; then a day that the task names, from the day before on; then
 * the coach's guess.
 */
export function urgencyOf(
  task: Pick<Task, "urgency">,
  timing: Pick<TaskTiming, "urgency" | "dueOn"> | undefined,
  today: string,
): Urgency {
  if (task.urgency !== null) return task.urgency;
  if (!timing) return "soon";
  if (timing.dueOn !== null) return daysUntil(timing.dueOn, today) <= 1 ? "now" : "soon";
  return timing.urgency;
}
