// Dashboard data for the mobile app: the four stat cards only. Reads run
// with the signed-in user's session, so the database only returns the
// user's own hospital (migration 20261122000000_mobile_hospital_scope). The
// explicit hospital filters below are an extra guard, not the isolation
// boundary.
//
// Stat cards mirror the Streamlit dashboards card for card:
//   * Staff (pages/staff/dashboard.py): Total Patients, Registered Today,
//     Pending Examinations, Follow-Ups Today (Scheduled/Rescheduled, today).
//   * Physician (pages/physician/dashboard.py): Patients to review (unique
//     patients with an X-Ray Ready examination), Pending examinations,
//     Pending X-ray requests, Upcoming follow-ups (active, today onward).
//   * Rad tech (pages/radtech/dashboard.py): Pending X-ray requests,
//     Awaiting X-ray, X-ray ready, Longest request wait.

import { supabase } from "./supabase";
import { manilaDate, manilaDayRange } from "./time";
import { ACTIVE_APPOINTMENT_STATUSES, formatWait, waitingMinutes } from "./flow";

export type MobileRole = "staff" | "radiologist" | "radiologic_technologist";

export type StatCard = { key: string; label: string; value: string; hint: string; icon: string };

export type DashboardData = {
  day: string;
  stats: StatCard[];
};

function fail(what: string, error: { message?: string } | null): never {
  throw new Error(`Could not load ${what}${error?.message ? `: ${error.message}` : ""}`);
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

/** Active follow-ups dated today, or (onward) from today on. */
async function countFollowUps(hospitalId: string, now: Date, onward: boolean): Promise<number> {
  const today = manilaDate(now);
  let query = supabase
    .from("follow_ups")
    .select("follow_up_id, patients!inner(hospital_id)", { count: "exact", head: true })
    .eq("patients.hospital_id", hospitalId)
    .in("status", ACTIVE_APPOINTMENT_STATUSES);
  query = onward ? query.gte("follow_up_date", today) : query.eq("follow_up_date", today);

  const { count, error } = await query;
  if (error) fail(onward ? "upcoming follow-ups" : "today's follow-ups", error);
  return count ?? 0;
}

export async function loadDashboardData(role: MobileRole, hospitalId: string, now: Date = new Date()): Promise<DashboardData> {
  let stats: StatCard[];

  if (role === "radiologist") {
    const [toReview, pending, requests, upcoming] = await Promise.all([
      countPatientsToReview(hospitalId),
      countExaminations(hospitalId, "Pending"),
      pendingXrayRequests(hospitalId),
      countFollowUps(hospitalId, now, true),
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
    const [total, registered, pending, followUpsToday] = await Promise.all([
      countPatients(hospitalId),
      countPatients(hospitalId, now),
      countExaminations(hospitalId, "Pending"),
      countFollowUps(hospitalId, now, false),
    ]);
    stats = [
      { key: "total", label: "Total patients", value: String(total), hint: "Registered at your hospital", icon: "people-outline" },
      { key: "registered", label: "Registered today", value: String(registered), hint: "New patients today", icon: "person-add-outline" },
      { key: "pending", label: "Pending examinations", value: String(pending), hint: "Awaiting physician action", icon: "time-outline" },
      { key: "follow_ups", label: "Follow-ups today", value: String(followUpsToday), hint: "Scheduled for today", icon: "calendar-outline" },
    ];
  }

  return { day: manilaDate(now), stats };
}
