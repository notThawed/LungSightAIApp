// Count of late follow-up appointments for the Schedule tab badge (Staff).
// Updated by the Schedule screen on every load and by the tab bar's
// one-minute refresh.

import { useEffect, useSyncExternalStore } from "react";

import { lateCount } from "./appointments";
import { fetchAppointments } from "./schedule";
import { manilaDate } from "./time";
import { getCurrentUserProfile } from "./user";

const REFRESH_MS = 60_000;

let count = 0;
const listeners = new Set<() => void>();

export function setLateCount(next: number): void {
  if (next === count) return;
  count = next;
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useLateCount(): number {
  return useSyncExternalStore(subscribe, () => count, () => count);
}

/** Keeps the badge fresh every minute while enabled (Staff tab bar). */
export function useLateCountRefresh(enabled: boolean): void {
  useEffect(() => {
    if (!enabled) return;
    let hospitalId: string | null = null;
    let cancelled = false;

    const refresh = async () => {
      try {
        if (!hospitalId) hospitalId = (await getCurrentUserProfile()).hospitalId;
        if (!hospitalId || cancelled) return;
        const now = new Date();
        const today = manilaDate(now);
        const rows = await fetchAppointments(hospitalId, today, today);
        if (!cancelled) setLateCount(lateCount(rows, now));
      } catch (err) {
        // The badge is a hint only; the Schedule screen shows the real list.
        console.warn("Late badge refresh failed:", err);
      }
    };

    void refresh();
    const timer = setInterval(() => void refresh(), REFRESH_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [enabled]);
}
