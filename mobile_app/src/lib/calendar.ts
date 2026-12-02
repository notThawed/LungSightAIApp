// Calendar date math for the Schedule tab. Days are plain "YYYY-MM-DD"
// strings (Asia/Manila calendar days, see time.ts). Weeks start on Monday.
// No imports, so this file can be unit-tested directly with node --test.

const DAY_MS = 24 * 60 * 60 * 1000;

const MONTHS = ["January", "February", "March", "April", "May", "June", "July",
  "August", "September", "October", "November", "December"];
const WEEKDAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];

export const WEEKDAY_SHORT = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

export type CalendarCell = { day: string; inMonth: boolean };

function toDate(day: string): Date {
  return new Date(`${day}T00:00:00Z`);
}

function toDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export function isDay(value: unknown): value is string {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(toDate(value).getTime());
}

export function addDays(day: string, amount: number): string {
  return toDay(new Date(toDate(day).getTime() + amount * DAY_MS));
}

/** Monday = 0 ... Sunday = 6. */
export function weekdayIndex(day: string): number {
  return (toDate(day).getUTCDay() + 6) % 7;
}

export function startOfWeek(day: string): string {
  return addDays(day, -weekdayIndex(day));
}

export function weekDays(day: string): string[] {
  const start = startOfWeek(day);
  return Array.from({ length: 7 }, (_, i) => addDays(start, i));
}

export function yearMonthOf(day: string): { year: number; month: number } {
  const [year, month] = day.split("-").map(Number);
  return { year, month };
}

export function firstOfMonth(year: number, month: number): string {
  return `${year}-${String(month).padStart(2, "0")}-01`;
}

export function lastOfMonth(year: number, month: number): string {
  const next = month === 12 ? firstOfMonth(year + 1, 1) : firstOfMonth(year, month + 1);
  return addDays(next, -1);
}

/** Whole weeks (Mon-Sun) covering the month; 4 to 6 rows of 7 cells. */
export function monthGrid(year: number, month: number): CalendarCell[][] {
  const first = firstOfMonth(year, month);
  const last = lastOfMonth(year, month);
  const rows: CalendarCell[][] = [];
  let cursor = startOfWeek(first);

  while (cursor <= last) {
    const row: CalendarCell[] = [];
    for (let i = 0; i < 7; i += 1) {
      const day = addDays(cursor, i);
      row.push({ day, inMonth: day >= first && day <= last });
    }
    rows.push(row);
    cursor = addDays(cursor, 7);
  }
  return rows;
}

/** First and last day shown by monthGrid (used as the fetch range). */
export function monthGridRange(year: number, month: number): { from: string; to: string } {
  const grid = monthGrid(year, month);
  const lastRow = grid[grid.length - 1];
  return { from: grid[0][0].day, to: lastRow[6].day };
}

export function shiftDayByMonth(day: string, delta: number): string {
  const { year, month } = yearMonthOf(day);
  const index = year * 12 + (month - 1) + delta;
  const y = Math.floor(index / 12);
  const m = (index % 12) + 1;
  const dom = Math.min(Number(day.slice(8, 10)), Number(lastOfMonth(y, m).slice(8, 10)));
  return `${y}-${String(m).padStart(2, "0")}-${String(dom).padStart(2, "0")}`;
}

export function dayOfMonth(day: string): number {
  return Number(day.slice(8, 10));
}

/** "Wednesday, December 2, 2026" */
export function formatDayLong(day: string): string {
  const { year, month } = yearMonthOf(day);
  return `${WEEKDAYS[weekdayIndex(day)]}, ${MONTHS[month - 1]} ${dayOfMonth(day)}, ${year}`;
}

/** "Wed, Dec 2" */
export function formatDayShort(day: string): string {
  const { month } = yearMonthOf(day);
  return `${WEEKDAY_SHORT[weekdayIndex(day)]}, ${MONTHS[month - 1].slice(0, 3)} ${dayOfMonth(day)}`;
}

/** "Nov 30 – Dec 6, 2026" */
export function formatWeekRange(day: string): string {
  const days = weekDays(day);
  const a = yearMonthOf(days[0]);
  const b = yearMonthOf(days[6]);
  const left = `${MONTHS[a.month - 1].slice(0, 3)} ${dayOfMonth(days[0])}${a.year !== b.year ? `, ${a.year}` : ""}`;
  return `${left} – ${MONTHS[b.month - 1].slice(0, 3)} ${dayOfMonth(days[6])}, ${b.year}`;
}

/** "December 2026" */
export function formatMonth(year: number, month: number): string {
  return `${MONTHS[month - 1]} ${year}`;
}

export function groupByDay<T extends { date: string }>(rows: T[]): Record<string, T[]> {
  const groups: Record<string, T[]> = {};
  rows.forEach((row) => {
    (groups[row.date] ??= []).push(row);
  });
  return groups;
}
