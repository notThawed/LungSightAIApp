import assert from "node:assert/strict";
import { test } from "node:test";

import {
  addDays, formatDayLong, formatDayShort, formatWeekRange, groupByDay, lastOfMonth, monthGrid, monthGridRange,
  shiftDayByMonth, startOfWeek, weekDays, weekdayIndex,
} from "../../mobile_app/src/lib/calendar.ts";
import {
  appointmentDisplayStatus, buildFlowBoard, formatWait, laneOf, outcomeLabel, progressSteps, stageCounts, stageLabel,
  waitingMinutes, waitingSince,
} from "../../mobile_app/src/lib/flow.ts";
import type { FlowArrival, FlowExam } from "../../mobile_app/src/lib/flow.ts";
import { classificationCaption, fetchPopulationRelease } from "../../mobile_app/src/lib/incidence.ts";

// ------------------------------------------------------------------ calendar

test("weeks start on Monday", () => {
  assert.equal(weekdayIndex("2026-12-02"), 2);          // Wednesday
  assert.equal(startOfWeek("2026-12-02"), "2026-11-30");
  assert.equal(startOfWeek("2026-11-30"), "2026-11-30");
  assert.equal(startOfWeek("2026-12-06"), "2026-11-30"); // Sunday belongs to the same week
  assert.deepEqual(weekDays("2026-12-02"), [
    "2026-11-30", "2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04", "2026-12-05", "2026-12-06",
  ]);
});

test("day arithmetic crosses months and years", () => {
  assert.equal(addDays("2026-12-31", 1), "2027-01-01");
  assert.equal(addDays("2026-03-01", -1), "2026-02-28");
  assert.equal(lastOfMonth(2028, 2), "2028-02-29");
  assert.equal(shiftDayByMonth("2026-01-31", 1), "2026-02-28");
  assert.equal(shiftDayByMonth("2026-01-15", -1), "2025-12-15");
});

test("month grid covers whole weeks", () => {
  const grid = monthGrid(2026, 12);
  assert.equal(grid.length, 5);
  assert.ok(grid.every((row) => row.length === 7));
  assert.deepEqual(grid[0][0], { day: "2026-11-30", inMonth: false });
  assert.deepEqual(grid[0][1], { day: "2026-12-01", inMonth: true });
  assert.equal(grid.flat().filter((c) => c.inMonth).length, 31);
  assert.deepEqual(monthGridRange(2026, 12), { from: "2026-11-30", to: "2027-01-03" });
  assert.equal(monthGrid(2027, 2).length, 4);            // Feb 2027 starts on a Monday
});

test("calendar labels", () => {
  assert.equal(formatDayLong("2026-12-02"), "Wednesday, December 2, 2026");
  assert.equal(formatDayShort("2026-12-02"), "Wed, Dec 2");
  assert.equal(formatWeekRange("2026-12-02"), "Nov 30 – Dec 6, 2026");
  assert.equal(formatWeekRange("2026-12-30"), "Dec 28, 2026 – Jan 3, 2027");
});

test("groupByDay keeps order within a day", () => {
  const groups = groupByDay([{ date: "2026-12-02", n: 1 }, { date: "2026-12-03", n: 2 }, { date: "2026-12-02", n: 3 }]);
  assert.deepEqual(groups["2026-12-02"].map((r) => r.n), [1, 3]);
  assert.equal(groups["2026-12-03"].length, 1);
});

// ------------------------------------------------------------------ flow

function exam(overrides: Partial<FlowExam>): FlowExam {
  return {
    id: "E", patientName: "Patient", patientCode: "P-1", type: "Initial Examination", status: "Pending",
    disposition: null, timeIn: null, createdAt: "2026-12-02T00:00:00Z", updatedAt: "2026-12-02T00:00:00Z",
    hasXrayRequest: false, xrayRequestedAt: null, followUpDate: null, carriedOver: false, ...overrides,
  };
}

function states(e: FlowExam): string[] {
  return progressSteps(e).map((s) => s.state);
}

test("each status maps to the role that acts next", () => {
  assert.equal(laneOf("Pending"), "physician");
  assert.equal(laneOf("X-Ray Ready"), "physician");
  assert.equal(laneOf("Awaiting X-Ray"), "rad_tech");
  assert.equal(laneOf("Admitted"), "inpatient");
  for (const done of ["Completed", "Discharged", "Cancelled", "Something new"]) assert.equal(laneOf(done), "done");
});

test("progress follows the Streamlit workflow, with or without an X-ray", () => {
  assert.deepEqual(states(exam({ status: "Pending" })), ["done", "current", "todo", "todo", "todo"]);
  assert.deepEqual(states(exam({ status: "Awaiting X-Ray", hasXrayRequest: true })), ["done", "done", "current", "todo", "todo"]);
  assert.deepEqual(states(exam({ status: "X-Ray Ready", hasXrayRequest: true })), ["done", "done", "done", "current", "todo"]);
  assert.deepEqual(states(exam({ status: "Completed", hasXrayRequest: true })), ["done", "done", "done", "done", "done"]);
  assert.deepEqual(states(exam({ status: "Completed", hasXrayRequest: false })), ["done", "done", "skipped", "skipped", "done"]);
  assert.deepEqual(states(exam({ status: "Admitted" })), ["done", "done", "skipped", "skipped", "current"]);
  assert.deepEqual(states(exam({ status: "Cancelled" })), ["done", "skipped", "skipped", "skipped", "cancelled"]);
});

test("stage and outcome labels use the disposition", () => {
  assert.equal(stageLabel(exam({ status: "Pending" })), "Waiting for physician");
  assert.equal(stageLabel(exam({ status: "X-Ray Ready" })), "Ready for physician review");
  assert.equal(outcomeLabel("Completed", "Treated and Sent Home"), "Treated and sent home");
  assert.equal(outcomeLabel("Completed", "Referred"), "Referred");
  assert.equal(outcomeLabel("Completed", null), "Completed");
  assert.equal(outcomeLabel("Admitted", "Admission"), "Admitted (inpatient)");
});

test("waiting time starts at the current stage", () => {
  assert.equal(waitingSince(exam({ status: "Pending", timeIn: "2026-12-02T01:00:00Z" })), "2026-12-02T01:00:00Z");
  assert.equal(waitingSince(exam({ status: "Awaiting X-Ray", xrayRequestedAt: "2026-12-02T02:00:00Z" })), "2026-12-02T02:00:00Z");
  assert.equal(waitingSince(exam({ status: "X-Ray Ready", updatedAt: "2026-12-02T03:00:00Z" })), "2026-12-02T03:00:00Z");
  assert.equal(waitingSince(exam({ status: "Completed" })), null);
});

test("wait formatting matches Streamlit format_wait", () => {
  const now = new Date("2026-12-02T02:05:30Z");
  assert.equal(waitingMinutes("2026-12-02T00:00:00Z", now), 125);
  assert.equal(waitingMinutes("2026-12-02T03:00:00Z", now), 0);   // never negative
  assert.equal(waitingMinutes(null, now), null);
  assert.equal(formatWait(125), "2h 5m");
  assert.equal(formatWait(42), "42 min");
  assert.equal(formatWait(0), "0 min");
  assert.equal(formatWait(null), "—");
});

test("board puts the viewer's queue first and sorts by longest wait", () => {
  const exams = [
    exam({ id: "late", status: "Pending", timeIn: "2026-12-02T03:00:00Z" }),
    exam({ id: "early", status: "Pending", timeIn: "2026-12-02T01:00:00Z" }),
    exam({ id: "xr", status: "Awaiting X-Ray", xrayRequestedAt: "2026-12-02T02:00:00Z" }),
    exam({ id: "home", status: "Completed", disposition: "Treated and Sent Home" }),
    exam({ id: "adm", status: "Admitted" }),
  ];
  const arrivals: FlowArrival[] = [
    { id: "A1", patientName: "A", patientCode: null, time: "10:00:00", code: null, status: "Scheduled", arrived: false },
    { id: "A2", patientName: "B", patientCode: null, time: "09:00:00", code: null, status: "Scheduled", arrived: true },
    { id: "A3", patientName: "C", patientCode: null, time: "08:00:00", code: null, status: "Missed", arrived: false },
  ];

  const physician = buildFlowBoard(exams, arrivals, "radiologist");
  assert.deepEqual(physician.map((l) => l.lane), ["physician", "staff", "rad_tech", "inpatient", "done"]);
  assert.equal(physician[0].mine, true);
  assert.deepEqual(physician[0].exams.map((e) => e.id), ["early", "late"]);

  const radTech = buildFlowBoard(exams, arrivals, "radiologic_technologist");
  assert.equal(radTech[0].lane, "rad_tech");
  assert.deepEqual(radTech[0].exams.map((e) => e.id), ["xr"]);

  const staff = buildFlowBoard(exams, arrivals, "staff");
  assert.equal(staff[0].lane, "staff");
  assert.deepEqual(staff[0].arrivals.map((a) => a.id), ["A1"]);  // arrived and missed are not "expected"
  assert.deepEqual(staff.find((l) => l.lane === "done")!.breakdown, [{ label: "Treated and sent home", count: 1 }]);

  const counts = Object.fromEntries(stageCounts(exams, arrivals).map((c) => [c.label, c.count]));
  assert.deepEqual(counts, {
    "Expected": 1, "Waiting for physician": 2, "Awaiting X-ray": 1, "Ready for review": 0, "Admitted": 1, "Finished": 1,
  });
});

test("checked-in appointments show as Arrived", () => {
  assert.equal(appointmentDisplayStatus("Scheduled", true), "Arrived");
  assert.equal(appointmentDisplayStatus("Scheduled", false), "Scheduled");
  assert.equal(appointmentDisplayStatus("Completed", true), "Completed");
});

// ------------------------------------------------------------------ geospatial captions

test("classification caption matches Streamlit's order and wording", () => {
  const rows = [{ level: "Low" }, { level: "High" }, { level: "Low" }, { level: "Unavailable" }] as const;
  assert.equal(
    classificationCaption(rows as any),
    "Incidence classification: Low: 2 | Moderate: 0 | High: 1 | No cases: 0 | Unavailable: 1",
  );
});

test("population release version is read from the API meta, failures give null", async () => {
  const ok = async () => ({ status: 200, ok: true, json: async () => ({ data: { version: "2025.1" } }) });
  const bad = async () => ({ status: 500, ok: false, json: async () => ({}) });
  const thrown = async () => { throw new Error("offline"); };
  assert.equal(await fetchPopulationRelease(ok), "2025.1");
  assert.equal(await fetchPopulationRelease(bad), null);
  assert.equal(await fetchPopulationRelease(thrown as any), null);
});
