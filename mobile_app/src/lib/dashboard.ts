// Dashboard data for the mobile app. Reads run with the signed-in user's
// session, so the database only returns the user's own hospital
// (migration 20261122000000_mobile_hospital_scope). The explicit hospital
// filters below are an extra guard, not the isolation boundary.
//
// Stat cards mirror the Streamlit dashboards card for card:
//   * Staff (pages/staff/dashboard.py): Total Patients, Registered Today,
//     Pending Examinations, Follow-Ups Today (Scheduled/Rescheduled, today).
//   * Physician (pages/physician/dashboard.py): Patients to review (unique
//     patients with an X-Ray Ready examination), Pending examinations,
//     Pending X-ray requests, Upcoming follow-ups (active, today onward).
//   * Rad tech (pages/radtech/dashboard.py): Pending X-ray requests,
//     Awaiting X-ray, X-ray ready, Longest request wait.
// The lists below the cards: examinations registered today (Asia/Manila,
// excluding inpatient ward rounds) and follow-ups dated today.

import { supabase } from "./supabase";
import { manilaDate, manilaDayRange } from "./time";
import { formatWait, waitingMinutes } from "./flow";
import {
  isActiveAppointment,
  sortAppointments,
  toAppointment,
  toExamination,
} from "./today";
import type { TodayAppointment, TodayExamination } from "./today";

export { isActiveAppointment };
export type { TodayAppointment, TodayExamination };

export type MobileRole = "staff" | "radiologist" | "radiologic_technologist";

export const EXCLUDED_EXAM_TYPE = "Inpatient Round";

export type StatCard = { key: string; label: string; value: string; hint: string; icon: string };

export type DashboardData = {
  day: string;
  stats: StatCard[];
  examinations: TodayExamination[];
  appointments: TodayAppointment[];
};

function fail(what: string, error: { message?: string } | null): never {
  throw new Error(`Could not load ${what}${error?.message ? `: ${error.message}` : ""}`);
}

export async function fetchTodayExaminations(hospitalId: string, now: Date = new Date()): Promise<TodayExamination[]> {
  const { start, end } = manilaDayRange(manilaDate(now));
  const { data, error } = await supabase
    .from("examinations")
    .select("examination_id, examination_type, status, time_in, created_at, patients!inner(first_name, last_name, patient_code, hospital_id)")
    .eq("patients.hospital_id", hospitalId)
    .gte("created_at", start)
    .lt("created_at", end)
    .or(`examination_type.is.null,examination_type.neq."${EXCLUDED_EXAM_TYPE}"`)
    .order("created_at", { ascending: true });

  if (error) fail("today's examinations", error);
  return (data ?? []).map(toExamination);
}

export async function fetchTodayAppointments(hospitalId: string, now: Date = new Date()): Promise<TodayAppointment[]> {
  const { data, error } = await supabase
    .from("follow_ups")
    .select("follow_up_id, follow_up_date, follow_up_time, follow_up_code, status, patients!inner(first_name, last_name, patient_code, hospital_id)")
    .eq("patients.hospital_id", hospitalId)
    .eq("follow_up_date", manilaDate(now));

  if (error) fail("today's appointments", error);
  return sortAppointments((data ?? []).map(toAppointment));
}

async function countExaminations(hospitalId: string, status: string): Promise<number> {
  const { count, error } = await supabase
    .from("examinations")
    .select("examination_id, patients!inner(hospital_id)", { count: "exact", head: true })
    .eq("patients.hospital_id", hospitalId)
    .eq("status", status);

  if (error) fail(`${status} examinations`, error);
  return count ?? 0;
}

async function countPatients(hospitalId: string, now?: Date): Promise<number> {
  let query = supabase
    .from("patients")
    .select("patient_id", { count: "exact", head: true })
    .eq("hospital_id", hospitalId);

  if (now) {
    const { start, end } = manilaDayRange(manilaDate(now));
    query = query.gte("created_at", start).lt("created_at", end);
  }

  const { count, error } = await query;
  if (error) fail(now ? "registered patients" : "patients", error);
  return count ?? 0;
}

/** Unique patients with an X-Ray Ready examination (Streamlit "Patients to review"). */
async function countPatientsToReview(hospitalId: string): Promise<number> {
  const { data, error } = await supabase
    .from("examinations")
    .select("patient_id, patients!inner(hospital_id)")
    .eq("patients.hospital_id", hospitalId)
    .eq("status", "X-Ray Ready")
    .limit(5000);

  if (error) fail("examinations to review", error);
  return new Set((data ?? []).map((row: any) => row.patient_id).filter(Boolean)).size;
}

/** Pending X-ray requests and the oldest request time (Streamlit get_pending_xray_requests). */
async function pendingXrayRequests(hospitalId: string): Promise<{ count: number; oldest: string | null }> {
  const { data, count, error } = await supabase
    .from("xray_requests")
    .select("requested_at, examinations!inner(examination_id)", { count: "exact" })
    .eq("hospital_id", hospitalId)
    .eq("status", "Pending")
    .order("requested_at", { ascending: true })
    .limit(1);

  if (error) fail("pending X-ray requests", error);
  return { count: count ?? 0, oldest: (data?.[0] as any)?.requested_at ?? null };
}

async function countUpcomingFollowUps(hospitalId: string, now: Date): Promise<number> {
  const { count, error } = await supabase
    .from("follow_ups")
    .select("follow_up_id, patients!inner(hospital_id)", { count: "exact", head: true })
    .eq("patients.hospital_id", hospitalId)
    .in("status", ["Scheduled", "Rescheduled"])
    .gte("follow_up_date", manilaDate(now));

  if (error) fail("upcoming follow-ups", error);
  return count ?? 0;
}

export async function loadDashboardData(role: MobileRole, hospitalId: string, now: Date = new Date()): Promise<DashboardData> {
  const [examinations, appointments] = await Promise.all([
    fetchTodayExaminations(hospitalId, now),
    fetchTodayAppointments(hospitalId, now),
  ]);

  let stats: StatCard[];

  if (role === "radiologist") {
    const [toReview, pending, requests, upcoming] = await Promise.all([
      countPatientsToReview(hospitalId),
      countExaminations(hospitalId, "Pending"),
      pendingXrayRequests(hospitalId),
      countUpcomingFollowUps(hospitalId, now),
    ]);
    stats = [
      { key: "to_review", label: "Patients to review", value: String(toReview), hint: "With X-ray ready for review", icon: "person-circle-outline" },
      { key: "pending", label: "Pending examinations", value: String(pending), hint: "Awaiting physician action", icon: "time-outline" },
      { key: "requests", label: "Pending X-ray requests", value: String(requests.count), hint: "Awaiting imaging", icon: "scan-outline" },
      { key: "upcoming", label: "Upcoming follow-ups", value: String(upcoming), hint: "Scheduled from today onward", icon: "calendar-outline" },
    ];
  } else if (role === "radiologic_technologist") {
    const [requests, awaiting, ready] = await Promise.all([
      pendingXrayRequests(hospitalId),
      countExaminations(hospitalId, "Awaiting X-Ray"),
      countExaminations(hospitalId, "X-Ray Ready"),
    ]);
    stats = [
      { key: "requests", label: "Pending X-ray requests", value: String(requests.count), hint: "Requests awaiting action", icon: "clipboard-outline" },
      { key: "awaiting", label: "Awaiting X-ray", value: String(awaiting), hint: "Examinations awaiting imaging", icon: "scan-outline" },
      { key: "ready", label: "X-ray ready", value: String(ready), hint: "Ready examinations", icon: "checkmark-circle-outline" },
      { key: "wait", label: "Longest request wait", value: formatWait(waitingMinutes(requests.oldest, now)), hint: "Oldest pending request", icon: "hourglass-outline" },
    ];
  } else {
    const [total, registered, pending] = await Promise.all([
      countPatients(hospitalId),
      countPatients(hospitalId, now),
      countExaminations(hospitalId, "Pending"),
    ]);
    const followUpsToday = appointments.filter((a) => isActiveAppointment(a.status)).length;
    stats = [
      { key: "total", label: "Total patients", value: String(total), hint: "Registered at your hospital", icon: "people-outline" },
      { key: "registered", label: "Registered today", value: String(registered), hint: "New patients today", icon: "person-add-outline" },
      { key: "pending", label: "Pending examinations", value: String(pending), hint: "Awaiting physician action", icon: "time-outline" },
      { key: "follow_ups", label: "Follow-ups today", value: String(followUpsToday), hint: "Scheduled for today", icon: "calendar-outline" },
    ];
  }

  return { day: manilaDate(now), stats, examinations, appointments };
}
