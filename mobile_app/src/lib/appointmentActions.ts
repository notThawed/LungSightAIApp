// Front-desk actions for follow-up appointments (Staff only).
//
// Each action is one call to a database function from migrations
// 20261204165332_mobile_appointments and *_mobile_appointment_actions. The
// database checks every rule (Staff only, own hospital only, dates, ...) and
// records who and when itself; the app sends only the appointment id and the
// chosen date / time / outcome / reason.

import { supabase } from "./supabase";
import type { CancelReason } from "./appointments";

export type CallOutcome = "on_the_way" | "no_answer" | "not_coming";

type RpcError = { code?: string; message?: string } | null;

/** Turns a database error into something a staff member can act on. */
export function friendlyError(error: RpcError): string {
  if (!error) return "Something went wrong. Please try again.";
  // Rule messages raised by the database are written for staff.
  if (error.code === "P0001" && error.message) return error.message;
  // The database functions are missing: migration not applied yet.
  if (error.code === "PGRST202" || error.code === "42883") {
    return "This action is not set up on the server yet. Ask your administrator.";
  }
  if (error.code === "42501") return "You are not allowed to do this.";
  return "Couldn't save. Check your connection and try again.";
}

async function run<T = void>(fn: string, args: Record<string, string | null>): Promise<T> {
  const { data, error } = await supabase.rpc(fn, args);
  if (error) throw new Error(friendlyError(error));
  return data as T;
}

/** "HH:MM" → "HH:MM:00"; null stays null (no time). */
function asTime(time: string | null): string | null {
  return time ? (time.length === 5 ? `${time}:00` : time) : null;
}

export function markArrived(followUpId: string): Promise<void> {
  return run("follow_up_mark_arrived", { p_follow_up_id: followUpId });
}

export function undoArrived(followUpId: string): Promise<void> {
  return run("follow_up_undo_arrived", { p_follow_up_id: followUpId });
}

export function logCall(followUpId: string, outcome: CallOutcome): Promise<void> {
  return run("follow_up_log_call", { p_follow_up_id: followUpId, p_outcome: outcome });
}

/** Unreachable = a call with no answer (logged; the appointment stays as it is). */
export function markUnreachable(followUpId: string): Promise<void> {
  return logCall(followUpId, "no_answer");
}

/** The patient will be late: same appointment, a later time today. */
export function markLate(followUpId: string, time: string): Promise<void> {
  return run("follow_up_late", { p_follow_up_id: followUpId, p_time: asTime(time) });
}

/** Rebook with the same code: another date and time. */
export function reschedule(followUpId: string, date: string, time: string | null): Promise<void> {
  return run("follow_up_reschedule", { p_follow_up_id: followUpId, p_date: date, p_time: asTime(time) });
}

/** Rebook a No show: a new linked appointment. Returns the new code. */
export function rebookNoShow(followUpId: string, date: string, time: string | null): Promise<string> {
  return run<string>("follow_up_rebook", { p_follow_up_id: followUpId, p_date: date, p_time: asTime(time) });
}

export function cancelAppointment(followUpId: string, reason: CancelReason): Promise<void> {
  return run("follow_up_cancel", { p_follow_up_id: followUpId, p_reason: reason });
}
