// Front-desk rules for follow-up appointments on the Schedule tab.
//
// Mirrors the database rules in
//   supabase/migrations/20261204165332_mobile_appointments.sql
//   supabase/migrations/*_mobile_appointment_actions.sql
//
// Workflow (example: appointment at 1:00 PM):
//   before 1:00          Upcoming   → Arrived, Rebook, Cancel, Call
//   1:00 – 3:00          Missed     → Arrived, Call, Late (new time today),
//                                     Rebook, Cancel, Unreachable
//   after 3:00           No show    (set by the database every 10 minutes)
//                                   → Arrived late (same day), Rebook (new code)
//   no time set          due all day; No show after midnight
// "Missed" here is the 2-hour window on the phone; the stored status is still
// Scheduled. "No show" is the stored status Missed.
// The database is the source of truth; this file only decides what to show.
// Times are Asia/Manila (UTC+08:00, no daylight saving).
// No imports, so this file can be unit-tested directly with node --test.

export const GRACE_MINUTES = 120;
export const NO_SHOW_DAYS = 7;

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

export type DeskAppointment = {
  id: string;
  date: string;               // YYYY-MM-DD (Manila)
  time: string | null;        // "HH:MM[:SS]" or null
  patientName: string;
  patientCode: string | null;
  code: string | null;        // follow-up code, e.g. FULSP2026-002005
  status: string;             // Scheduled | Rescheduled | Completed | Missed | Cancelled
  contactNumber: string | null;
  arrivedAt: string | null;   // mobile "Arrived" tap
  checkedInAt: string | null; // web check-in
  examinationId: string | null;
  missedAt: string | null;
  holdUntil: string | null;
  previousCode: string | null; // rebooked from
  examStatus: string | null;
  /** Latest call ended with "Unreachable" (no answer). */
  unreachable?: boolean;
  /** Code of the new appointment this No show was rebooked to. */
  rebookedCode?: string | null;
};

export type DeskStateKind =
  | "upcoming"
  | "missed"     // within the 2 hours after the appointment time
  | "overdue"    // past the 2 hours; the database marks it No show shortly
  | "at_desk"
  | "in_flow"
  | "completed"
  | "no_show"
  | "cancelled";

export type DeskState = {
  kind: DeskStateKind;
  /** upcoming: minutes until due (-1 = no time set) · missed/overdue: minutes late · at_desk: minutes waiting */
  minutes: number;
  /** missed: minutes left before No show */
  minutesLeft: number | null;
};

export type DeskAction =
  | "arrive"
  | "arrive_early"
  | "arrive_late"
  | "undo"
  | "call"
  | "late"
  | "rebook"       // same appointment, another date/time
  | "rebook_new"   // No show: new linked appointment, new code
  | "cancel"
  | "unreachable";

export type CancelReason = "patient_request" | "seen_earlier" | "duplicate" | "other";

export const CANCEL_REASONS: { key: CancelReason; label: string }[] = [
  { key: "patient_request", label: "Patient request" },
  { key: "seen_earlier", label: "Seen earlier" },
  { key: "duplicate", label: "Duplicate" },
  { key: "other", label: "Other" },
];

const ACTIVE = ["Scheduled", "Rescheduled"];

function parseTime(value: string | null): { h: number; m: number; s: number } | null {
  const match = /^(\d{1,2}):(\d{2})(?::(\d{2}))?/.exec(String(value ?? ""));
  if (!match) return null;
  const [h, m, s] = [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)];
  if (h > 23 || m > 59 || s > 59) return null;
  return { h, m, s };
}

const pad = (n: number) => String(n).padStart(2, "0");

/** The appointment's start (midnight when it has no time). */
export function startsAt(date: string, time: string | null): Date {
  const t = parseTime(time) ?? { h: 0, m: 0, s: 0 };
  return new Date(`${date}T${pad(t.h)}:${pad(t.m)}:${pad(t.s)}+08:00`);
}

/** When the database marks it No show: 2 hours after its time, or the end of its day. */
export function graceDeadline(date: string, time: string | null): Date {
  if (!parseTime(time)) return new Date(startsAt(date, null).getTime() + DAY_MS);
  return new Date(startsAt(date, time).getTime() + GRACE_MINUTES * MINUTE_MS);
}

function minutesBetween(from: Date | number, to: Date | number): number {
  return Math.floor((Number(to) - Number(from)) / MINUTE_MS);
}

function instant(iso: string | null): number | null {
  if (!iso) return null;
  const t = new Date(iso).getTime();
  return Number.isNaN(t) ? null : t;
}

export function isActive(status: string | null | undefined): boolean {
  return ACTIVE.includes(String(status ?? ""));
}

export function isCheckedIn(appt: Pick<DeskAppointment, "checkedInAt" | "examinationId">): boolean {
  return Boolean(appt.checkedInAt || appt.examinationId);
}

export function deskState(appt: DeskAppointment, now: Date = new Date()): DeskState {
  const nowMs = now.getTime();

  if (appt.status === "Cancelled") return { kind: "cancelled", minutes: 0, minutesLeft: null };
  if (appt.status === "Completed") return { kind: "completed", minutes: 0, minutesLeft: null };
  if (isCheckedIn(appt)) return { kind: "in_flow", minutes: 0, minutesLeft: null };

  const arrived = instant(appt.arrivedAt);
  if (arrived !== null && isActive(appt.status)) {
    return { kind: "at_desk", minutes: Math.max(0, minutesBetween(arrived, nowMs)), minutesLeft: null };
  }
  if (!isActive(appt.status)) return { kind: "no_show", minutes: 0, minutesLeft: null };

  const start = startsAt(appt.date, appt.time).getTime();
  if (nowMs < start) return { kind: "upcoming", minutes: Math.ceil((start - nowMs) / MINUTE_MS), minutesLeft: null };

  // No time set: due any time that day (minutes -1 = "Due today").
  if (!parseTime(appt.time) && nowMs < graceDeadline(appt.date, null).getTime()) {
    return { kind: "upcoming", minutes: -1, minutesLeft: null };
  }

  const late = minutesBetween(start, nowMs);
  // A phase-1 "On the way" hold also keeps it out of No show until it ends.
  const deadline = Math.max(graceDeadline(appt.date, appt.time).getTime(), instant(appt.holdUntil) ?? 0);
  if (nowMs < deadline) {
    return { kind: "missed", minutes: late, minutesLeft: Math.ceil((deadline - nowMs) / MINUTE_MS) };
  }
  return { kind: "overdue", minutes: late, minutesLeft: null };
}

/** "45 min", "2h 5m". */
export function formatMinutes(minutes: number): string {
  const m = Math.max(0, Math.round(minutes));
  const hours = Math.floor(m / 60);
  return hours ? `${hours}h ${m % 60}m` : `${m} min`;
}

/** One line describing where the appointment stands. */
export function deskStateText(state: DeskState, appt?: Pick<DeskAppointment, "unreachable" | "rebookedCode">): string {
  const unreachable = appt?.unreachable ? " · Unreachable" : "";
  switch (state.kind) {
    case "upcoming":
      if (state.minutes < 0) return "Due today (no time set)";
      return state.minutes <= 60 ? `Due in ${formatMinutes(state.minutes)}` : "Upcoming";
    case "missed":
      return `Missed · ${formatMinutes(state.minutesLeft ?? 0)} left before no show${unreachable}`;
    case "overdue":
      return `Missed · being marked no show${unreachable}`;
    case "at_desk":
      return `Arrived · waiting ${formatMinutes(state.minutes)} · check in on the web`;
    case "in_flow":
      return "Checked in";
    case "completed":
      return "Completed";
    case "no_show":
      return appt?.rebookedCode ? `No show · rebooked as ${appt.rebookedCode}` : "No show";
    case "cancelled":
      return "Cancelled";
  }
}

/** Buttons a Staff member may use. The database re-checks every rule. */
export function deskActions(appt: DeskAppointment, today: string, now: Date = new Date()): DeskAction[] {
  const state = deskState(appt, now);
  const isToday = appt.date === today;
  const isFuture = appt.date > today;
  const actions: DeskAction[] = [];
  const canCall = Boolean(appt.contactNumber);

  switch (state.kind) {
    case "upcoming":
      if (isToday) actions.push("arrive");
      else if (isFuture) actions.push("arrive_early");
      actions.push("rebook", "cancel");
      if (canCall) actions.push("call");
      break;
    case "missed":
    case "overdue":
      if (isToday) actions.push("arrive");
      if (canCall) actions.push("call");
      if (isToday) actions.push("late");
      actions.push("rebook", "cancel");
      if (!appt.unreachable) actions.push("unreachable");
      break;
    case "no_show":
      if (isToday) actions.push("arrive_late");
      if (!appt.rebookedCode) actions.push("rebook_new");
      if (canCall) actions.push("call");
      break;
    case "at_desk":
      if (isToday) actions.push("undo");
      break;
    default:
      break;
  }
  return actions;
}

export type DeskSections = {
  missed: DeskAppointment[];
  upcoming: DeskAppointment[];
  atDesk: DeskAppointment[];
  inFlow: DeskAppointment[];
  noShow: DeskAppointment[];
  closed: DeskAppointment[];
};

function byTime(a: DeskAppointment, b: DeskAppointment): number {
  return startsAt(a.date, a.time).getTime() - startsAt(b.date, b.time).getTime() || a.patientName.localeCompare(b.patientName);
}

/** Today's board, most urgent first. */
export function deskSections(appointments: DeskAppointment[], now: Date = new Date()): DeskSections {
  const sections: DeskSections = { missed: [], upcoming: [], atDesk: [], inFlow: [], noShow: [], closed: [] };
  for (const appt of appointments) {
    const kind = deskState(appt, now).kind;
    if (kind === "missed" || kind === "overdue") sections.missed.push(appt);
    else if (kind === "upcoming") sections.upcoming.push(appt);
    else if (kind === "at_desk") sections.atDesk.push(appt);
    else if (kind === "in_flow") sections.inFlow.push(appt);
    else if (kind === "no_show") sections.noShow.push(appt);
    else sections.closed.push(appt);
  }
  for (const list of Object.values(sections)) list.sort(byTime);
  // Waiting longest first.
  sections.atDesk.sort((a, b) => (instant(a.arrivedAt) ?? 0) - (instant(b.arrivedAt) ?? 0));
  return sections;
}

/** Missed (not yet arrived) appointments: the tab badge. */
export function lateCount(appointments: DeskAppointment[], now: Date = new Date()): number {
  return deskSections(appointments, now).missed.length;
}

/** No shows of the last days that still need a rebook, newest first. */
export function pendingNoShows(appointments: DeskAppointment[]): DeskAppointment[] {
  return appointments
    .filter((a) => a.status === "Missed" && !isCheckedIn(a) && !a.rebookedCode)
    .sort((a, b) => byTime(b, a));
}

/** First and last day of the No-show list (the 7 days before today). */
export function noShowRange(today: string): { from: string; to: string } {
  const day = (offset: number) => new Date(Date.parse(`${today}T00:00:00Z`) + offset * DAY_MS).toISOString().slice(0, 10);
  return { from: day(-NO_SHOW_DAYS), to: day(-1) };
}

function squash(value: string | null | undefined): string {
  return String(value ?? "").toLowerCase().replace(/[\s-]/g, "");
}

/**
 * Matches the follow-up code (e.g. FULSP2026-002005 or FU-2026-00012),
 * patient code or patient name. Codes ignore case, spaces and dashes.
 */
export function matchesSearch(appt: DeskAppointment, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const qs = squash(q);
  return (
    (qs.length > 0 && (squash(appt.code).includes(qs) || squash(appt.patientCode).includes(qs)))
    || appt.patientName.toLowerCase().includes(q)
  );
}

/** A typed follow-up code to look up on other days, or null. */
export function followUpCodeQuery(query: string): string | null {
  const code = query.trim().toUpperCase().replace(/\s+/g, "");
  return /^FU[A-Z0-9-]{4,}$/.test(code) ? code : null;
}

/** "HH:MM" of a Manila wall-clock time. */
export function manilaClock(date: Date): string {
  return new Date(date.getTime() + 8 * 3_600_000).toISOString().slice(11, 16);
}

/**
 * Checks a chosen date/time against the database rules before sending.
 * Returns a message to show, or null when it is fine.
 */
export function validateNewSlot(date: string, time: string | null, today: string, now: Date): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return "Choose a date.";
  if (date < today) return "Choose today or a later date.";
  if (date === today) {
    if (!parseTime(time)) return "Choose a time later today.";
    if (startsAt(date, time).getTime() < now.getTime() - MINUTE_MS) return "Choose a time later today.";
  }
  return null;
}
