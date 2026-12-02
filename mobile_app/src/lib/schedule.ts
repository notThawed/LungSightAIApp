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

export const EXCLUDED_EXAM_TYPE = "Inpatient Round";
const MAX_ROWS = 1000;
const CARRY_OVER_LIMIT = 300;

export type ScheduleAppointment = FlowArrival & { date: string };

type PatientEmbed = { first_name?: string | null; last_name?: string | null; patient_code?: string | null };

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
export async function fetchAppointments(hospitalId: string, from: string, to: string): Promise<ScheduleAppointment[]> {
  const { data, error } = await supabase
    .from("follow_ups")
    .select("follow_up_id, follow_up_date, follow_up_time, follow_up_code, status, checked_in_at, follow_up_examination_id, patients!inner(first_name, last_name, patient_code, hospital_id)")
    .eq("patients.hospital_id", hospitalId)
    .gte("follow_up_date", from)
    .lte("follow_up_date", to)
    .order("follow_up_date", { ascending: true })
    .order("follow_up_time", { ascending: true, nullsFirst: false })
    .limit(MAX_ROWS);

  if (error) fail("appointments", error);

  return (data ?? []).map((row: any) => {
    const patient = embedded(row.patients);
    return {
      id: String(row.follow_up_id),
      date: String(row.follow_up_date).slice(0, 10),
      time: row.follow_up_time ?? null,
      patientName: patientName(patient),
      patientCode: patient.patient_code ?? null,
      code: row.follow_up_code ?? null,
      status: row.status ?? "Unknown",
      arrived: Boolean(row.checked_in_at || row.follow_up_examination_id),
    };
  });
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
