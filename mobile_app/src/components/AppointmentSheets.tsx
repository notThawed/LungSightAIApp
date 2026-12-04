// Pop-up forms for front-desk actions (Staff):
//   SlotSheet    Late (new time today) / Rebook (same code, new date+time) /
//                Rebook a No show (new code). Patient details are filled in;
//                staff only pick the date and time.
//   CancelSheet  Cancel with a required reason.
// Dates and times are Asia/Manila regardless of the phone's time zone.

import { useEffect, useState } from "react";
import { ActivityIndicator, Modal, Platform, StyleSheet, Text, TouchableOpacity, View } from "react-native";
import DateTimePicker from "@react-native-community/datetimepicker";
import type { DateTimePickerEvent } from "@react-native-community/datetimepicker";
import { Ionicons } from "@expo/vector-icons";

import { CANCEL_REASONS, manilaClock, startsAt, validateNewSlot } from "../lib/appointments";
import type { CancelReason, DeskAppointment } from "../lib/appointments";
import { formatDayLong } from "../lib/calendar";
import { formatTimeOfDay } from "../lib/time";

const ZONE = "Asia/Manila";
const MINUTE_MS = 60_000;

export type SlotMode = "late" | "rebook" | "rebook_new";

const SLOT_TEXT: Record<SlotMode, { title: string; button: string; note: string }> = {
  late: {
    title: "Patient will be late",
    button: "Save new time",
    note: "Same appointment and code. The 2 hours before no show count from the new time.",
  },
  rebook: {
    title: "Rebook appointment",
    button: "Rebook",
    note: "Same appointment and code, moved to the new date and time.",
  },
  rebook_new: {
    title: "Rebook no show",
    button: "Rebook",
    note: "Creates a new appointment with a new code, linked to the missed one.",
  },
};

function manilaDay(date: Date): string {
  return new Date(date.getTime() + 8 * 3_600_000).toISOString().slice(0, 10);
}

function addDays(day: string, days: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

/** Next quarter hour at least 30 minutes from now (Manila "HH:MM"). */
function soonTime(now: Date): string {
  const t = new Date(Math.ceil((now.getTime() + 30 * MINUTE_MS) / (15 * MINUTE_MS)) * 15 * MINUTE_MS);
  return manilaClock(t);
}

function defaults(mode: SlotMode, appt: DeskAppointment, today: string, now: Date): { date: string; time: string | null } {
  const time = appt.time ? appt.time.slice(0, 5) : null;
  if (mode === "late") return { date: today, time: soonTime(now) };
  if (mode === "rebook" && appt.date > today) return { date: appt.date, time };
  return { date: addDays(today, 1), time: time ?? "09:00" };
}

export function SlotSheet({ mode, appt, today, now, onClose, onSubmit }: {
  mode: SlotMode | null;
  appt: DeskAppointment | null;
  today: string;
  now: Date;
  onClose: () => void;
  onSubmit: (date: string, time: string | null) => Promise<void>;
}) {
  const [date, setDate] = useState(today);
  const [time, setTime] = useState<string | null>(null);
  const [picker, setPicker] = useState<"date" | "time" | null>(null);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!mode || !appt) return;
    const d = defaults(mode, appt, today, now);
    setDate(d.date);
    setTime(d.time);
    setError("");
    setPicker(null);
    // Reset only when the sheet opens for an appointment.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, appt?.id]);

  if (!mode || !appt) return null;
  const text = SLOT_TEXT[mode];

  const pickerValue = picker === "date" ? startsAt(date, "12:00") : startsAt(date, time ?? "09:00");
  const onPick = (event: DateTimePickerEvent, selected?: Date) => {
    if (Platform.OS !== "ios") setPicker(null);
    if (event.type !== "set" || !selected) return;
    setError("");
    if (picker === "date") setDate(manilaDay(selected));
    else setTime(manilaClock(selected));
  };

  const save = async () => {
    const problem = validateNewSlot(date, time, today, new Date());
    if (problem) {
      setError(problem);
      return;
    }
    setSaving(true);
    setError("");
    try {
      await onSubmit(date, time);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't save. Try again.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal visible transparent animationType="slide" onRequestClose={onClose}>
      <View style={styles.backdrop}>
        <View style={styles.sheet}>
          <Text style={styles.title}>{text.title}</Text>
          <Text style={styles.patient}>{appt.patientName}</Text>
          <Text style={styles.muted}>{appt.code ?? "No code"}{appt.patientCode ? ` · ${appt.patientCode}` : ""}</Text>
          <Text style={styles.muted}>
            Was: {formatDayLong(appt.date)}{appt.time ? `, ${formatTimeOfDay(appt.time)}` : ""}
          </Text>

          {mode !== "late" ? (
            <Field icon="calendar-outline" label="Date" value={formatDayLong(date)} onPress={() => setPicker("date")} />
          ) : null}
          <Field icon="time-outline" label="Time" value={time ? formatTimeOfDay(time) : "No time set"} onPress={() => setPicker("time")} />

          {picker ? (
            <DateTimePicker
              value={pickerValue}
              mode={picker}
              display={Platform.OS === "ios" ? "spinner" : "default"}
              timeZoneName={ZONE}
              minimumDate={picker === "date" ? startsAt(today, "00:00") : undefined}
              onChange={onPick}
            />
          ) : null}

          <Text style={styles.note}>{text.note}</Text>
          {error ? <Text style={styles.error}>{error}</Text> : null}

          <View style={styles.buttons}>
            <TouchableOpacity style={styles.secondary} onPress={onClose} disabled={saving}>
              <Text style={styles.secondaryText}>Close</Text>
            </TouchableOpacity>
            <TouchableOpacity style={styles.primary} onPress={() => void save()} disabled={saving}>
              {saving ? <ActivityIndicator color="#ffffff" /> : <Text style={styles.primaryText}>{text.button}</Text>}
            </TouchableOpacity>
          </View>
        </View>
      </View>
    </Modal>
  );
}

function Field({ icon, label, value, onPress }: {
  icon: React.ComponentProps<typeof Ionicons>["name"];
  label: string;
  value: string;
  onPress: () => void;
}) {
  return (
    <TouchableOpacity style={styles.field} onPress={onPress} accessibilityRole="button" accessibilityLabel={`${label}: ${value}. Change`}>
      <Ionicons name={icon} size={18} color="#2563eb" />
      <View style={styles.fieldBody}>
        <Text style={styles.fieldLabel}>{label}</Text>
        <Text style={styles.fieldValue}>{value}</Text>
      </View>
      <Text style={styles.change}>Change</Text>
    </TouchableOpacity>
  );
}

export function CancelSheet({ appt, onClose, onSubmit }: {
  appt: DeskAppointment | null;
  onClose: () => void;
  onSubmit: (reason: CancelReason) => Promise<void>;
}) {
  const [reason, setReason] = useState<CancelReason | null>(null);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setReason(null);
    setError("");
  }, [appt?.id]);

  if (!appt) return null;

  const save = async () => {
    if (!reason) {
      setError("Choose a reason.");
      return;
    }
    setSaving(true);
    setError("");
    try {
      await onSubmit(reason);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't save. Try again.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal visible transparent animationType="slide" onRequestClose={onClose}>
      <View style={styles.backdrop}>
        <View style={styles.sheet}>
          <Text style={styles.title}>Cancel appointment?</Text>
          <Text style={styles.patient}>{appt.patientName}</Text>
          <Text style={styles.muted}>
            {appt.code ?? "No code"} · {formatDayLong(appt.date)}{appt.time ? `, ${formatTimeOfDay(appt.time)}` : ""}
          </Text>

          <Text style={styles.fieldLabel}>Reason</Text>
          {CANCEL_REASONS.map((r) => (
            <TouchableOpacity key={r.key} style={styles.reason} onPress={() => { setReason(r.key); setError(""); }}
              accessibilityRole="radio" accessibilityState={{ selected: reason === r.key }}>
              <Ionicons name={reason === r.key ? "radio-button-on" : "radio-button-off"} size={18}
                color={reason === r.key ? "#b91c1c" : "#94a3b8"} />
              <Text style={styles.reasonText}>{r.label}</Text>
            </TouchableOpacity>
          ))}

          <Text style={styles.note}>This can't be undone from the app.</Text>
          {error ? <Text style={styles.error}>{error}</Text> : null}

          <View style={styles.buttons}>
            <TouchableOpacity style={styles.secondary} onPress={onClose} disabled={saving}>
              <Text style={styles.secondaryText}>Keep</Text>
            </TouchableOpacity>
            <TouchableOpacity style={[styles.primary, styles.danger]} onPress={() => void save()} disabled={saving}>
              {saving ? <ActivityIndicator color="#ffffff" /> : <Text style={styles.primaryText}>Cancel appointment</Text>}
            </TouchableOpacity>
          </View>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, justifyContent: "flex-end", backgroundColor: "rgba(15, 23, 42, 0.45)" },
  sheet: { backgroundColor: "#ffffff", borderTopLeftRadius: 20, borderTopRightRadius: 20, padding: 20, paddingBottom: 32, gap: 6 },
  title: { fontSize: 18, fontWeight: "700", color: "#0f172a", marginBottom: 4 },
  patient: { fontSize: 15, fontWeight: "600", color: "#0f172a" },
  muted: { fontSize: 13, color: "#64748b" },
  field: {
    flexDirection: "row", alignItems: "center", gap: 10, marginTop: 10, padding: 12,
    borderRadius: 12, borderWidth: 1, borderColor: "#e2e8f0",
  },
  fieldBody: { flex: 1 },
  fieldLabel: { fontSize: 12, color: "#64748b", marginTop: 6 },
  fieldValue: { fontSize: 15, fontWeight: "600", color: "#0f172a" },
  change: { fontSize: 13, fontWeight: "600", color: "#2563eb" },
  note: { fontSize: 13, color: "#475569", marginTop: 10 },
  error: { fontSize: 13, color: "#b91c1c", marginTop: 4 },
  reason: { flexDirection: "row", alignItems: "center", gap: 10, paddingVertical: 8 },
  reasonText: { fontSize: 15, color: "#0f172a" },
  buttons: { flexDirection: "row", gap: 10, marginTop: 14 },
  secondary: { flex: 1, alignItems: "center", paddingVertical: 12, borderRadius: 12, backgroundColor: "#f1f5f9" },
  secondaryText: { fontSize: 15, fontWeight: "600", color: "#0f172a" },
  primary: { flex: 1, alignItems: "center", paddingVertical: 12, borderRadius: 12, backgroundColor: "#2563eb" },
  danger: { backgroundColor: "#b91c1c" },
  primaryText: { fontSize: 15, fontWeight: "600", color: "#ffffff" },
});
