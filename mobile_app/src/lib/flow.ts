// Patient-flow rules for the Schedule tab, mirroring the Streamlit workflow:
//
//   Staff registers patient + examination -> Pending (waiting for physician)
//   Physician orders a chest X-ray         -> Awaiting X-Ray (rad tech)
//   Rad tech uploads, AI analyses          -> X-Ray Ready (physician review)
//   Physician finalises (with or without an X-ray)
//                                          -> Completed (disposition: Treated and
//                                             Sent Home, Referred, Refused
//                                             Admission, Nowhere When Called)
//                                          -> Admitted -> Discharged
//   Cancelled can happen at any point.
//
// Only workflow stage and outcome are shown; no diagnosis or AI result.
// No imports, so this file can be unit-tested directly with node --test.

export type ViewerRole = "staff" | "radiologist" | "radiologic_technologist";

export type FlowLane = "staff" | "physician" | "rad_tech" | "inpatient" | "done";

export type StepState = "done" | "current" | "skipped" | "todo" | "cancelled";

export type StepKey = "registered" | "physician" | "xray" | "review" | "outcome";

export type FlowStep = { key: StepKey; label: string; state: StepState };

export type FlowExam = {
  id: string;
  patientName: string;
  patientCode: string | null;
  type: string;
  status: string;
  disposition: string | null;
  timeIn: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  hasXrayRequest: boolean;
  xrayRequestedAt: string | null;
  followUpDate: string | null;
  carriedOver: boolean;
};

export type FlowArrival = {
  id: string;
  patientName: string;
  patientCode: string | null;
  time: string | null;
  code: string | null;
  status: string;
  /** Checked in on the web (consent + examination created). */
  arrived: boolean;
  /** Marked "Arrived" at the front desk on mobile, not yet checked in. */
  atDesk?: boolean;
};

export type LaneView = {
  lane: FlowLane;
  title: string;
  exams: FlowExam[];
  arrivals: FlowArrival[];
};

export const ACTIVE_APPOINTMENT_STATUSES = ["Scheduled", "Rescheduled"];
export const OPEN_EXAM_STATUSES = ["Pending", "In Progress", "Awaiting X-Ray", "X-Ray Ready", "Admitted"];

const STEP_LABELS: Record<StepKey, string> = {
  registered: "Registered",
  physician: "Physician",
  xray: "X-ray",
  review: "Review",
  outcome: "Outcome",
};

export function laneOf(status: string | null | undefined): FlowLane {
  switch (status) {
    case "Pending":
    case "In Progress":
    case "X-Ray Ready":
      return "physician";
    case "Awaiting X-Ray":
      return "rad_tech";
    case "Admitted":
      return "inpatient";
    default:
      return "done";
  }
}

export function outcomeLabel(status: string | null | undefined, disposition: string | null | undefined): string {
  if (status === "Completed") {
    if (disposition === "Treated and Sent Home") return "Treated and sent home";
    return disposition ? disposition : "Completed";
  }
  if (status === "Admitted") return "Admitted (inpatient)";
  return status || "Unknown";
}

export function stageLabel(exam: Pick<FlowExam, "status" | "disposition">): string {
  switch (exam.status) {
    case "Pending":
      return "Waiting for physician";
    case "In Progress":
      return "With physician";
    case "Awaiting X-Ray":
      return "Awaiting X-ray";
    case "X-Ray Ready":
      return "Ready for physician review";
    default:
      return outcomeLabel(exam.status, exam.disposition);
  }
}

function steps(states: StepState[]): FlowStep[] {
  const keys: StepKey[] = ["registered", "physician", "xray", "review", "outcome"];
  return keys.map((key, i) => ({ key, label: STEP_LABELS[key], state: states[i] }));
}

export function progressSteps(exam: Pick<FlowExam, "status" | "hasXrayRequest">): FlowStep[] {
  const xray: StepState = exam.hasXrayRequest ? "done" : "skipped";
  switch (exam.status) {
    case "Pending":
    case "In Progress":
      return steps(["done", "current", "todo", "todo", "todo"]);
    case "Awaiting X-Ray":
      return steps(["done", "done", "current", "todo", "todo"]);
    case "X-Ray Ready":
      return steps(["done", "done", "done", "current", "todo"]);
    case "Completed":
    case "Discharged":
      return steps(["done", "done", xray, xray, "done"]);
    case "Admitted":
      return steps(["done", "done", xray, xray, "current"]);
    case "Cancelled":
      return steps(["done", "skipped", "skipped", "skipped", "cancelled"]);
    default:
      return steps(["done", "todo", "todo", "todo", "todo"]);
  }
}

/** When the patient entered the current waiting stage, or null when not waiting. */
export function waitingSince(exam: Pick<FlowExam, "status" | "timeIn" | "createdAt" | "updatedAt" | "xrayRequestedAt">): string | null {
  switch (exam.status) {
    case "Pending":
    case "In Progress":
      return exam.timeIn ?? exam.createdAt;
    case "Awaiting X-Ray":
      return exam.xrayRequestedAt ?? exam.updatedAt;
    case "X-Ray Ready":
      return exam.updatedAt;
    default:
      return null;
  }
}

/** Whole minutes since iso (never negative); null when unknown. Same as Streamlit waiting_minutes. */
export function waitingMinutes(iso: string | null | undefined, now: Date = new Date()): number | null {
  if (!iso) return null;
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return null;
  return Math.max(0, Math.floor((now.getTime() - then) / 60000));
}

/** Same text as Streamlit format_wait: "—", "42 min", "2h 5m". */
export function formatWait(minutes: number | null): string {
  if (minutes === null) return "—";
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return hours ? `${hours}h ${rest}m` : `${rest} min`;
}

export function isActiveAppointment(status: string | null | undefined): boolean {
  return ACTIVE_APPOINTMENT_STATUSES.includes(String(status ?? ""));
}

/** Calendar status: an active appointment whose patient has checked in shows as "Arrived". */
export function appointmentDisplayStatus(status: string, arrived: boolean): string {
  if (arrived && isActiveAppointment(status)) return "Arrived";
  // The stored status Missed is shown as "No show" (the 2 hours after the
  // appointment time are the "Missed" window on the front desk).
  return status === "Missed" ? "No show" : status;
}

function byWaitingLongest(a: FlowExam, b: FlowExam): number {
  const ta = waitingSince(a) ?? "9999";
  const tb = waitingSince(b) ?? "9999";
  return ta.localeCompare(tb);
}

function byLatestUpdate(a: FlowExam, b: FlowExam): number {
  return String(b.updatedAt ?? b.createdAt ?? "").localeCompare(String(a.updatedAt ?? a.createdAt ?? ""));
}

/**
 * Role queues for the Flow board, always in workflow order:
 * Staff -> Physician -> Rad Tech -> Admitted. Finished examinations
 * (Completed / Discharged / Cancelled) are not shown.
 */
export function buildFlowBoard(exams: FlowExam[], arrivals: FlowArrival[]): LaneView[] {
  const inLane = (lane: FlowLane) => exams.filter((e) => laneOf(e.status) === lane);
  const expected = arrivals
    .filter((a) => isActiveAppointment(a.status) && !a.arrived)
    .sort((a, b) => String(a.time ?? "99").localeCompare(String(b.time ?? "99")));

  return [
    { lane: "staff", title: "Staff", exams: [], arrivals: expected },
    { lane: "physician", title: "Physician", exams: inLane("physician").sort(byWaitingLongest), arrivals: [] },
    { lane: "rad_tech", title: "Rad Tech", exams: inLane("rad_tech").sort(byWaitingLongest), arrivals: [] },
    { lane: "inpatient", title: "Admitted", exams: inLane("inpatient").sort(byLatestUpdate), arrivals: [] },
  ];
}
