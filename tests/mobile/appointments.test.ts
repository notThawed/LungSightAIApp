import assert from "node:assert/strict";
import { test } from "node:test";

import {
  deskActions, deskSections, deskState, deskStateText, followUpCodeQuery, formatMinutes, graceDeadline,
  lateCount, manilaClock, matchesSearch, noShowRange, pendingNoShows, startsAt, validateNewSlot,
} from "../../mobile_app/src/lib/appointments.ts";
import type { DeskAppointment } from "../../mobile_app/src/lib/appointments.ts";

const DAY = "2026-12-05";

function appt(overrides: Partial<DeskAppointment> = {}): DeskAppointment {
  return {
    id: "a1", date: DAY, time: "09:00:00", patientName: "Juan Dela Cruz", patientCode: "LSP2026-002",
    code: "FULSP2026-002005", status: "Scheduled", contactNumber: "09170000000",
    arrivedAt: null, checkedInAt: null, examinationId: null, missedAt: null, holdUntil: null,
    previousCode: null, examStatus: null,
    ...overrides,
  };
}

// Manila wall-clock time on DAY.
const at = (hhmm: string, day = DAY) => new Date(`${day}T${hhmm}:00+08:00`);

// ------------------------------------------------------------------ times

test("start and grace deadline are Manila times", () => {
  assert.equal(startsAt(DAY, "09:00:00").toISOString(), "2026-12-05T01:00:00.000Z");
  assert.equal(graceDeadline(DAY, "09:00").toISOString(), "2026-12-05T03:00:00.000Z");
  assert.equal(graceDeadline(DAY, null).toISOString(), "2026-12-05T16:00:00.000Z", "untimed: end of the Manila day");
});

test("upcoming → missed at the appointment time → overdue after 2 hours", () => {
  assert.deepEqual(deskState(appt(), at("08:30")), { kind: "upcoming", minutes: 30, minutesLeft: null });
  assert.deepEqual(deskState(appt(), at("09:00")), { kind: "missed", minutes: 0, minutesLeft: 120 });
  assert.deepEqual(deskState(appt(), at("09:35")), { kind: "missed", minutes: 35, minutesLeft: 85 });
  assert.equal(deskState(appt(), at("10:59")).kind, "missed");
  assert.deepEqual(deskState(appt(), at("11:00")), { kind: "overdue", minutes: 120, minutesLeft: null });
});

test("an untimed appointment is due all day, then past due", () => {
  const untimed = appt({ time: null });
  assert.deepEqual(deskState(untimed, at("23:59")), { kind: "upcoming", minutes: -1, minutesLeft: null });
  assert.equal(deskStateText(deskState(untimed, at("10:00"))), "Due today (no time set)");
  assert.equal(deskState(untimed, at("00:00", "2026-12-06")).kind, "overdue");
  assert.deepEqual(deskActions(untimed, DAY, at("10:00")), ["arrive", "rebook", "cancel", "call"]);
});

test("an older 'On the way' hold still keeps it out of no show until it ends", () => {
  const held = appt({ holdUntil: at("11:40").toISOString() });
  assert.deepEqual(deskState(held, at("11:10")), { kind: "missed", minutes: 130, minutesLeft: 30 });
  assert.equal(deskState(held, at("11:40")).kind, "overdue");
});

test("arrival, check-in and stored statuses win over the clock", () => {
  assert.deepEqual(deskState(appt({ arrivedAt: at("09:10").toISOString() }), at("09:25")),
    { kind: "at_desk", minutes: 15, minutesLeft: null });
  assert.equal(deskState(appt({ arrivedAt: at("09:10").toISOString(), checkedInAt: at("09:20").toISOString() }), at("12:00")).kind, "in_flow");
  assert.equal(deskState(appt({ examinationId: "e1" }), at("12:00")).kind, "in_flow");
  assert.equal(deskState(appt({ status: "Missed" }), at("12:00")).kind, "no_show");
  assert.equal(deskState(appt({ status: "Cancelled" }), at("09:30")).kind, "cancelled");
  assert.equal(deskState(appt({ status: "Completed", examinationId: "e1" }), at("09:30")).kind, "completed");
  assert.equal(deskState(appt({ status: "Rescheduled" }), at("09:30")).kind, "missed");
});

test("state text", () => {
  assert.equal(deskStateText(deskState(appt(), at("09:35"))), "Missed · 1h 25m left before no show");
  assert.equal(deskStateText(deskState(appt(), at("09:35")), { unreachable: true }),
    "Missed · 1h 25m left before no show · Unreachable");
  assert.equal(deskStateText(deskState(appt(), at("08:30"))), "Due in 30 min");
  assert.equal(deskStateText(deskState(appt(), at("06:00"))), "Upcoming");
  assert.equal(deskStateText(deskState(appt(), at("11:05"))), "Missed · being marked no show");
  assert.equal(deskStateText(deskState(appt({ status: "Missed" }), at("12:00"))), "No show");
  assert.equal(deskStateText(deskState(appt({ status: "Missed" }), at("12:00")), { rebookedCode: "FUX-1" }),
    "No show · rebooked as FUX-1");
  assert.equal(formatMinutes(125), "2h 5m");
  assert.equal(formatMinutes(-3), "0 min");
});

// ------------------------------------------------------------------ actions

test("buttons follow the workflow", () => {
  // Upcoming: patient called → Rebook / Cancel.
  assert.deepEqual(deskActions(appt(), DAY, at("08:30")), ["arrive", "rebook", "cancel", "call"]);
  // Missed (within 2 hours): Call → Late / Rebook / Cancel, or Unreachable.
  assert.deepEqual(deskActions(appt(), DAY, at("09:30")), ["arrive", "call", "late", "rebook", "cancel", "unreachable"]);
  assert.deepEqual(deskActions(appt({ unreachable: true }), DAY, at("09:30")), ["arrive", "call", "late", "rebook", "cancel"]);
  assert.deepEqual(deskActions(appt(), DAY, at("11:05")), ["arrive", "call", "late", "rebook", "cancel", "unreachable"]);
  // No show: Arrived late (same day) / Rebook with a new code.
  assert.deepEqual(deskActions(appt({ status: "Missed" }), DAY, at("12:00")), ["arrive_late", "rebook_new", "call"]);
  assert.deepEqual(deskActions(appt({ status: "Missed", rebookedCode: "FUX-1" }), DAY, at("12:00")), ["arrive_late", "call"]);
  assert.deepEqual(deskActions(appt({ status: "Missed", contactNumber: null }), DAY, at("12:00")), ["arrive_late", "rebook_new"]);
  // Arrived / checked in / closed.
  assert.deepEqual(deskActions(appt({ arrivedAt: at("09:10").toISOString() }), DAY, at("09:30")), ["undo"]);
  assert.deepEqual(deskActions(appt({ examinationId: "e1" }), DAY, at("09:30")), []);
  assert.deepEqual(deskActions(appt({ status: "Cancelled" }), DAY, at("09:30")), []);
});

test("other days: arrived early for future, rebook only for past", () => {
  const tomorrow = appt({ date: "2026-12-06" });
  assert.deepEqual(deskActions(tomorrow, DAY, at("09:30")), ["arrive_early", "rebook", "cancel", "call"]);
  const yesterdayNoShow = appt({ date: "2026-12-04", status: "Missed" });
  assert.deepEqual(deskActions(yesterdayNoShow, DAY, at("09:30")), ["rebook_new", "call"]);
  const yesterdayPending = appt({ date: "2026-12-04" }); // not yet marked by the job
  assert.ok(!deskActions(yesterdayPending, DAY, at("09:30")).includes("arrive"));
  assert.ok(!deskActions(yesterdayPending, DAY, at("09:30")).includes("late"));
});

// ------------------------------------------------------------------ board

test("sections put the most urgent first", () => {
  const list = [
    appt({ id: "up", time: "14:00:00" }),
    appt({ id: "late2", time: "09:30:00" }),
    appt({ id: "late1", time: "09:00:00" }),
    appt({ id: "desk2", arrivedAt: at("09:50").toISOString() }),
    appt({ id: "desk1", arrivedAt: at("09:40").toISOString() }),
    appt({ id: "flow", examinationId: "e1" }),
    appt({ id: "miss", status: "Missed" }),
    appt({ id: "cxl", status: "Cancelled" }),
  ];
  const s = deskSections(list, at("10:00"));
  assert.deepEqual(s.missed.map((a) => a.id), ["late1", "late2"]);
  assert.deepEqual(s.upcoming.map((a) => a.id), ["up"]);
  assert.deepEqual(s.atDesk.map((a) => a.id), ["desk1", "desk2"], "waiting longest first");
  assert.deepEqual(s.inFlow.map((a) => a.id), ["flow"]);
  assert.deepEqual(s.noShow.map((a) => a.id), ["miss"]);
  assert.deepEqual(s.closed.map((a) => a.id), ["cxl"]);
  assert.equal(lateCount(list, at("10:00")), 2);
});

test("no-show list: last 7 days, not yet rebooked, newest first", () => {
  assert.deepEqual(noShowRange(DAY), { from: "2026-11-28", to: "2026-12-04" });
  const list = [
    appt({ id: "old", date: "2026-11-30", status: "Missed" }),
    appt({ id: "new", date: "2026-12-03", status: "Missed" }),
    appt({ id: "done", date: "2026-12-02", status: "Missed", rebookedCode: "FUX-9" }),
    appt({ id: "seen", date: "2026-12-02", status: "Missed", examinationId: "e1" }),
  ];
  assert.deepEqual(pendingNoShows(list).map((a) => a.id), ["new", "old"]);
});

test("a new date/time is checked like the database does", () => {
  const now = at("10:00");
  assert.equal(validateNewSlot("2026-12-04", "09:00", DAY, now), "Choose today or a later date.");
  assert.equal(validateNewSlot(DAY, "09:00", DAY, now), "Choose a time later today.");
  assert.equal(validateNewSlot(DAY, null, DAY, now), "Choose a time later today.");
  assert.equal(validateNewSlot(DAY, "10:30", DAY, now), null);
  assert.equal(validateNewSlot("2026-12-06", null, DAY, now), null);
  assert.equal(manilaClock(at("10:05")), "10:05");
});

// ------------------------------------------------------------------ search

test("search by follow-up code, patient code or name", () => {
  const a = appt();
  assert.ok(matchesSearch(a, ""));
  assert.ok(matchesSearch(a, "fulsp2026-002005"));
  assert.ok(matchesSearch(a, "FU LSP 2026 002005"));
  assert.ok(matchesSearch(a, "002005"));
  assert.ok(matchesSearch(a, "lsp2026-002"));
  assert.ok(matchesSearch(a, "dela cruz"));
  assert.ok(!matchesSearch(a, "santos"));
  assert.ok(matchesSearch(appt({ code: "FU-2026-00012" }), "fu 2026 00012"));
});

test("a typed follow-up code is recognised for lookup on other days", () => {
  assert.equal(followUpCodeQuery(" fulsp2026-002005 "), "FULSP2026-002005");
  assert.equal(followUpCodeQuery("FU-2026-00012"), "FU-2026-00012");
  assert.equal(followUpCodeQuery("juan"), null);
  assert.equal(followUpCodeQuery("FU"), null);
});
