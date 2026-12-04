// Read-only data for the Schedule tab (appointments calendar + patient flow).
// Reads run with the signed-in user's session; RLS (migration
// 20261122000000_mobile_hospital_scope) limits rows to the user's own
// hospital. The explicit hospital filters are an extra guard only.
// Only names, codes, times and workflow status are read: no diagnoses,
// notes or AI results.

import { supabase } from "./supabase";
import { manilaDate, manilaDayRange } from "./time";
import { patientName } from "./today";
import { OPEN_EXAM_STATUSES } from "./flow";
import type { FlowArrival, FlowExam } from "./flow";
import { noShowRange, pendingNoShows } from "./appointments";
import type { DeskAppointment } from "./appointments";

export const EXCLUDED_EXAM_TYPE = "Inpatient Round";
const MAX_ROWS = 1000;
const CARRY_OVER_LIMIT = 300;

export type ScheduleAppointment = FlowArrival & DeskAppointment & { date: string };

type PatientEmbed = {
  first_name?: string | null;
  last_name?: string | null;
  patient_code?: string | null;
  contact_number?: string | null;
};

// Front-desk columns come from migration 20261204165332_mobile_appointments.
// Until it is applied they do not exist, and the Schedule tab falls back to
// the read-only columns (frontDeskReady = false hides the action buttons).
const BASE_COLUMNS =
  "follow_up_id, follow_up_date, follow_up_time, follow_up_code, status, checked_in_at, follow_up_examination_id, previous_follow_up_id";
const DESK_COLUMNS = "arrived_at, missed_at, hold_until";
const EXAM_EMBED = "follow_up_exam:examinations!follow_ups_follow_up_examination_id_fkey(status)";

let frontDeskReady: boolean | null = null;

/** Whether the database has the front-desk columns (known after the first load). */
export function isFrontDeskReady(): boolean {
  return frontDeskReady === true;
}

/** Check again on the next load (pull-to-refresh), e.g. after the migration is applied. */
export function recheckFrontDesk(): void {
  if (frontDeskReady === false) frontDeskReady = null;
}

function isMissingColumn(error: { code?: string; message?: string } | null): boolean {
  return error?.code === "42703" || /column .* does not exist/i.test(error?.message ?? "");
}

function patientColumns(withContact: boolean): string {
  return `patients!inner(first_name, last_name, patient_code, hospital_id${withContact ? ", contact_number" : ""})`;
}

function toScheduleAppointment(row: any): ScheduleAppointment {
  const patient = embedded(row.patients);
  const exam = Array.isArray(row.follow_up_exam) ? row.follow_up_exam[0] : row.follow_up_exam;
  const checkedInAt = row.checked_in_at ?? null;
  const examinationId = row.follow_up_examination_id ? String(row.follow_up_examination_id) : null;
  return {
    id: String(row.follow_up_id),
    date: String(row.follow_up_date).slice(0, 10),
    time: row.follow_up_time ?? null,
    patientName: patientName(patient),
    patientCode: patient.patient_code ?? null,
    code: row.follow_up_code ?? null,
    status: row.status ?? "Unknown",
    // "arrived" keeps its earlier meaning: checked in on the web.
    arrived: Boolean(checkedInAt || examinationId),
    atDesk: Boolean(row.arrived_at),
    contactNumber: patient.contact_number ?? null,
    arrivedAt: row.arrived_at ?? null,
    checkedInAt,
    examinationId,
    missedAt: row.missed_at ?? null,
    holdUntil: row.hold_until ?? null,
    previousCode: null,
    examStatus: exam?.status ?? null,
    previousId: row.previous_follow_up_id ? String(row.previous_follow_up_id) : null,
  } as ScheduleAppointment & { previousId: string | null };
}

async function attachPreviousCodes(rows: (ScheduleAppointment & { previousId?: string | null })[]): Promise<void> {
  const ids = [...new Set(rows.map((r) => r.previousId).filter((id): id is string => Boolean(id)))];
  if (ids.length === 0) return;
  const { data, error } = await supabase.from("follow_ups").select("follow_up_id, follow_up_code").in("follow_up_id", ids);
  if (error) return; // the link is extra information; never fail the list for it
  const codes = new Map((data ?? []).map((r: any) => [String(r.follow_up_id), r.follow_up_code ?? null]));
  rows.forEach((r) => { r.previousCode = r.previousId ? codes.get(r.previousId) ?? null : null; });
}

/** No shows: the code of the appointment each was rebooked to (if any). */
async function attachRebookedCodes(rows: ScheduleAppointment[]): Promise<void> {
  const ids = rows.filter((r) => r.status === "Missed").map((r) => r.id);
  if (ids.length === 0) return;
  const { data, error } = await supabase
    .from("follow_ups")
    .select("previous_follow_up_id, follow_up_code")
    .in("previous_follow_up_id", ids)
    .neq("status", "Cancelled");
  if (error) return; // extra information; never fail the list for it
  const next = new Map((data ?? []).map((r: any) => [String(r.previous_follow_up_id), r.follow_up_code ?? null]));
  rows.forEach((r) => { r.rebookedCode = next.get(r.id) ?? null; });
}

/** Active appointments whose latest call was "Unreachable" (no answer). */
async function attachUnreachable(rows: ScheduleAppointment[]): Promise<void> {
  const ids = rows.filter((r) => r.status === "Scheduled" || r.status === "Rescheduled").map((r) => r.id);
  if (ids.length === 0 || !frontDeskReady) return;
  const { data, error } = await supabase
    .from("follow_up_contact_attempts")
    .select("follow_up_id, outcome, attempted_at")
    .in("follow_up_id", ids)
    .order("attempted_at", { ascending: false });
  if (error) {
    console.warn("Could not load call results:", error.message);
    return;
  }
  const latest = new Map<string, string>();
  (data ?? []).forEach((r: any) => { if (!latest.has(String(r.follow_up_id))) latest.set(String(r.follow_up_id), r.outcome); });
  rows.forEach((r) => { r.unreachable = latest.get(r.id) === "no_answer"; });
}

/**
 * Follow-ups matching a query, with front-desk columns when the database has
 * them. withContact adds the patient's phone number (Staff screens only).
 */
async function selectFollowUps(
  build: (columns: string) => any,
  withContact: boolean,
): Promise<ScheduleAppointment[]> {
  const wide = `${BASE_COLUMNS}, ${DESK_COLUMNS}, ${EXAM_EMBED}, ${patientColumns(withContact)}`;
  const narrow = `${BASE_COLUMNS}, ${EXAM_EMBED}, ${patientColumns(withContact)}`;

  let result = await build(frontDeskReady === false ? narrow : wide);
  if (result.error && frontDeskReady !== false && isMissingColumn(result.error)) {
    frontDeskReady = false;
    result = await build(narrow);
  } else if (!result.error && frontDeskReady === null) {
    frontDeskReady = true;
  }
  if (result.error) fail("appointments", result.error);

  const rows = (result.data ?? []).map(toScheduleAppointment);
  await Promise.all([attachPreviousCodes(rows), attachRebookedCodes(rows), attachUnreachable(rows)]);
  return rows;
}

function embedded(value: PatientEmbed | PatientEmbed[] | null | undefined): PatientEmbed {
  if (Array.isArray(value)) return value[0] ?? {};
  return value ?? {};
}

function fail(what: string, error: { message?: string } | null): never {
  throw new Error(`Could not load ${what}${error?.message ? `: ${error.message}` : ""}`);
}

function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** Follow-up appointments dated between from and to (inclusive). */
export async function fetchAppointments(
  hospitalId: string,
  from: string,
  to: string,
  { withContact = false }: { withContact?: boolean } = {},
): Promise<ScheduleAppointment[]> {
  return selectFollowUps(
    (columns) => supabase
      .from("follow_ups")
      .select(columns)
      .eq("patients.hospital_id", hospitalId)
      .gte("follow_up_date", from)
      .lte("follow_up_date", to)
      .order("follow_up_date", { ascending: true })
      .order("follow_up_time", { ascending: true, nullsFirst: false })
      .limit(MAX_ROWS),
    withContact,
  );
}

/** No shows of the 7 days before today that still need a rebook (Staff). */
export async function fetchNoShows(hospitalId: string, today: string): Promise<ScheduleAppointment[]> {
  const { from, to } = noShowRange(today);
  const rows = await selectFollowUps(
    (columns) => supabase
      .from("follow_ups")
      .select(columns)
      .eq("patients.hospital_id", hospitalId)
      .eq("status", "Missed")
      .gte("follow_up_date", from)
      .lte("follow_up_date", to)
      .limit(MAX_ROWS),
    true,
  );
  return pendingNoShows(rows) as ScheduleAppointment[];
}

/** One appointment by its follow-up code (any date), for the front-desk search. */
export async function fetchAppointmentByCode(
  hospitalId: string,
  code: string,
  { withContact = false }: { withContact?: boolean } = {},
): Promise<ScheduleAppointment | null> {
  const rows = await selectFollowUps(
    (columns) => supabase
      .from("follow_ups")
      .select(columns)
      .eq("patients.hospital_id", hospitalId)
      .ilike("follow_up_code", code.replace(/[%_\\]/g, ""))
      .limit(1),
    withContact,
  );
  return rows[0] ?? null;
}

const EXAM_COLUMNS =
  "examination_id, examination_type, status, disposition, time_in, created_at, updated_at, patients!inner(first_name, last_name, patient_code, hospital_id)";

function toFlowExam(row: any, carriedOver: boolean): FlowExam {
  const patient = embedded(row.patients);
  return {
    id: String(row.examination_id),
    patientName: patientName(patient),
    patientCode: patient.patient_code ?? null,
    type: row.examination_type ?? "Examination",
    status: row.status ?? "Unknown",
    disposition: row.disposition ?? null,
    timeIn: row.time_in ?? null,
    createdAt: row.created_at ?? null,
    updatedAt: row.updated_at ?? null,
    hasXrayRequest: false,
    xrayRequestedAt: null,
    followUpDate: null,
    carriedOver,
  };
}

async function examsRegisteredOn(hospitalId: string, day: string): Promise<FlowExam[]> {
  const { start, end } = manilaDayRange(day);
  const { data, error } = await supabase
    .from("examinations")
    .select(EXAM_COLUMNS)
    .eq("patients.hospital_id", hospitalId)
    .gte("created_at", start)
    .lt("created_at", end)
    .or(`examination_type.is.null,examination_type.neq."${EXCLUDED_EXAM_TYPE}"`)
    .order("created_at", { ascending: true })
    .limit(MAX_ROWS);

  if (error) fail("the day's examinations", error);
  return (data ?? []).map((row) => toFlowExam(row, false));
}

/** Unfinished examinations registered before the day (shown as "carried over"). */
async function examsCarriedOver(hospitalId: string, day: string): Promise<FlowExam[]> {
  const { start } = manilaDayRange(day);
  const { data, error } = await supabase
    .from("examinations")
    .select(EXAM_COLUMNS)
    .eq("patients.hospital_id", hospitalId)
    .lt("created_at", start)
    .in("status", OPEN_EXAM_STATUSES)
    .or(`examination_type.is.null,examination_type.neq."${EXCLUDED_EXAM_TYPE}"`)
    .order("created_at", { ascending: true })
    .limit(CARRY_OVER_LIMIT);

  if (error) fail("unfinished examinations", error);
  return (data ?? []).map((row) => toFlowExam(row, true));
}

async function attachRequestsAndFollowUps(hospitalId: string, exams: FlowExam[]): Promise<void> {
  const byId = new Map(exams.map((e) => [e.id, e]));

  for (const ids of chunks([...byId.keys()], 100)) {
    const [requests, followUps] = await Promise.all([
      supabase
        .from("xray_requests")
        .select("examination_id, requested_at")
        .eq("hospital_id", hospitalId)
        .in("examination_id", ids),
      supabase
        .from("follow_ups")
        .select("source_examination_id, follow_up_date, status")
        .in("source_examination_id", ids)
        .in("status", ["Scheduled", "Rescheduled"]),
    ]);

    if (requests.error) fail("X-ray requests", requests.error);
    if (followUps.error) fail("booked follow-ups", followUps.error);

    (requests.data ?? []).forEach((row: any) => {
      const exam = byId.get(String(row.examination_id));
      if (!exam) return;
      exam.hasXrayRequest = true;
      // Latest request = the one the patient is currently waiting on.
      if (row.requested_at && (!exam.xrayRequestedAt || row.requested_at > exam.xrayRequestedAt)) {
        exam.xrayRequestedAt = row.requested_at;
      }
    });

    (followUps.data ?? []).forEach((row: any) => {
      const exam = byId.get(String(row.source_examination_id));
      const date = row.follow_up_date ? String(row.follow_up_date).slice(0, 10) : null;
      if (exam && date && (!exam.followUpDate || date < exam.followUpDate)) exam.followUpDate = date;
    });
  }
}

/**
 * Patient flow for one Manila day: examinations registered that day, plus
 * (only for today) unfinished ones from earlier days, and the day's
 * appointments for the "expected arrivals" queue.
 */
export async function fetchFlow(
  hospitalId: string,
  day: string,
  now: Date = new Date(),
): Promise<{ exams: FlowExam[]; arrivals: FlowArrival[] }> {
  const isToday = day === manilaDate(now);
  const [registered, carried, arrivals] = await Promise.all([
    examsRegisteredOn(hospitalId, day),
    isToday ? examsCarriedOver(hospitalId, day) : Promise.resolve([] as FlowExam[]),
    fetchAppointments(hospitalId, day, day),
  ]);

  const exams = [...registered, ...carried];
  await attachRequestsAndFollowUps(hospitalId, exams);
  return { exams, arrivals };
}
