// Schedule tab (read-only): the day's patient flow as role queues, and
// follow-up appointments as a Day / Week / Month calendar. Auto-refreshes
// every 30 seconds while the screen is focused; pull down to refresh.

import { useCallback, useRef, useState } from "react";
import {
  ActivityIndicator,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from "react-native";
import { router, useFocusEffect } from "expo-router";
import Ionicons from "@expo/vector-icons/Ionicons";

import { supabase } from "../lib/supabase";
import { getCurrentUserProfile } from "../lib/user";
import type { UserProfile } from "../lib/user";
import { formatManilaTime, formatTimeOfDay, manilaDate } from "../lib/time";
import {
  addDays,
  dayOfMonth,
  formatDayLong,
  formatDayShort,
  formatMonth,
  formatWeekRange,
  groupByDay,
  monthGrid,
  monthGridRange,
  shiftDayByMonth,
  WEEKDAY_SHORT,
  weekDays,
  yearMonthOf,
} from "../lib/calendar";
import {
  appointmentDisplayStatus,
  buildFlowBoard,
  formatWait,
  progressSteps,
  stageLabel,
  waitingMinutes,
  waitingSince,
} from "../lib/flow";
import type { FlowArrival, FlowExam, FlowLane, LaneView, StepState, ViewerRole } from "../lib/flow";
import { fetchAppointments, fetchFlow } from "../lib/schedule";
import type { ScheduleAppointment } from "../lib/schedule";

const REFRESH_MS = 30_000;

type Section = "flow" | "appointments";
type CalendarMode = "day" | "week" | "month";
type IconName = React.ComponentProps<typeof Ionicons>["name"];

const STATUS_TONES: Record<string, { bg: string; fg: string }> = {
  Scheduled: { bg: "#dbeafe", fg: "#1d4ed8" },
  Rescheduled: { bg: "#ede9fe", fg: "#6d28d9" },
  Arrived: { bg: "#ccfbf1", fg: "#0f766e" },
  Completed: { bg: "#dcfce7", fg: "#15803d" },
  Cancelled: { bg: "#f1f5f9", fg: "#475569" },
  Missed: { bg: "#fee2e2", fg: "#b91c1c" },
};

const LANE_TONES: Record<FlowLane, { bg: string; fg: string; icon: IconName }> = {
  staff: { bg: "#ecfeff", fg: "#0e7490", icon: "people-outline" },
  physician: { bg: "#eff6ff", fg: "#1d4ed8", icon: "medkit-outline" },
  rad_tech: { bg: "#fff7ed", fg: "#c2410c", icon: "scan-outline" },
  inpatient: { bg: "#fdf2f8", fg: "#be185d", icon: "bed-outline" },
  done: { bg: "#f0fdf4", fg: "#15803d", icon: "checkmark-done-outline" },
};

const STEP_COLORS: Record<StepState, string> = {
  done: "#2563eb",
  current: "#f59e0b",
  skipped: "#e2e8f0",
  todo: "#e2e8f0",
  cancelled: "#94a3b8",
};

function viewerRole(role: UserProfile["role"]): ViewerRole | null {
  return role === "staff" || role === "radiologist" || role === "radiologic_technologist" ? role : null;
}

export default function Schedule() {
  const [user, setUser] = useState<UserProfile | null>(null);
  const [section, setSection] = useState<Section>("flow");
  const [mode, setMode] = useState<CalendarMode>("day");
  const [today, setToday] = useState(() => manilaDate());
  const [anchor, setAnchor] = useState(() => manilaDate());
  const [flowDay, setFlowDay] = useState(() => manilaDate());

  const [appointments, setAppointments] = useState<ScheduleAppointment[]>([]);
  const [flow, setFlow] = useState<{ exams: FlowExam[]; arrivals: FlowArrival[] } | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState("");
  const [updatedAt, setUpdatedAt] = useState<string | null>(null);
  const [now, setNow] = useState(() => new Date());
  // Newest request wins: results of a superseded load are discarded, so
  // changing the date during an auto-refresh is never ignored.
  const sequence = useRef(0);
  const profileRef = useRef<UserProfile | null>(null);

  const role = user ? viewerRole(user.role) : null;

  const range = useCallback((): { from: string; to: string } => {
    if (mode === "day") return { from: anchor, to: anchor };
    if (mode === "week") {
      const days = weekDays(anchor);
      return { from: days[0], to: days[6] };
    }
    const { year, month } = yearMonthOf(anchor);
    return monthGridRange(year, month);
  }, [mode, anchor]);

  const load = useCallback(async (manual = false) => {
    const id = ++sequence.current;
    const stale = () => id !== sequence.current;
    if (manual) setRefreshing(true);

    try {
      let profile = profileRef.current;
      if (!profile) {
        profile = await getCurrentUserProfile();
        if (!viewerRole(profile.role)) {
          await supabase.auth.signOut();
          router.replace("/login");
          return;
        }
        profileRef.current = profile;
        setUser(profile);
      }
      if (!profile.hospitalId) {
        setError("Your account is not assigned to a hospital. Contact your administrator.");
        return;
      }

      const current = new Date();

      if (section === "appointments") {
        const { from, to } = range();
        const rows = await fetchAppointments(profile.hospitalId, from, to);
        if (stale()) return;
        setAppointments(rows);
      } else {
        const board = await fetchFlow(profile.hospitalId, flowDay, current);
        if (stale()) return;
        setFlow(board);
      }
      setNow(current);
      setToday(manilaDate(current));
      setError("");
      setUpdatedAt(current.toISOString());
    } catch (err) {
      if (stale()) return;
      console.error("Schedule error:", err);
      setError("Couldn't load the schedule. Pull down to try again.");
    } finally {
      if (!stale()) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, [section, range, flowDay]);

  // Loads on focus and whenever the view/date changes, then auto-refreshes
  // every 30 seconds while this tab is on screen.
  useFocusEffect(
    useCallback(() => {
      void load();
      const timer = setInterval(() => void load(), REFRESH_MS);
      return () => clearInterval(timer);
    }, [load]),
  );

  if (loading && !user) {
    return (
      <View style={styles.center}>
        <ActivityIndicator size="large" color="#2563eb" />
        <Text style={styles.muted}>Loading schedule...</Text>
      </View>
    );
  }

  return (
    <ScrollView
      style={styles.container}
      contentContainerStyle={styles.content}
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => void load(true)} colors={["#2563eb"]} tintColor="#2563eb" />}
    >
      <View style={styles.headerRow}>
        <Text style={styles.title}>Schedule</Text>
        {updatedAt ? (
          <View style={styles.live}>
            <View style={styles.liveDot} />
            <Text style={styles.liveText}>{formatManilaTime(updatedAt)}</Text>
          </View>
        ) : null}
      </View>

      <Segmented
        options={[{ key: "flow", label: "Patient Flow" }, { key: "appointments", label: "Appointments" }]}
        value={section}
        onChange={(key) => setSection(key as Section)}
      />

      {error ? (
        <View style={styles.errorBanner}>
          <Ionicons name="warning-outline" size={16} color="#b45309" />
          <Text style={styles.errorText}>{error}</Text>
        </View>
      ) : null}

      {section === "appointments" ? (
        <AppointmentsView
          mode={mode}
          anchor={anchor}
          today={today}
          appointments={appointments}
          onMode={setMode}
          onAnchor={setAnchor}
          onOpenDay={(day) => { setAnchor(day); setMode("day"); }}
        />
      ) : (
        <FlowView
          day={flowDay}
          today={today}
          role={role}
          flow={flow}
          now={now}
          onDay={(day) => { setFlow(null); setFlowDay(day); }}
        />
      )}
    </ScrollView>
  );
}

// ------------------------------------------------------------ shared bits

function Segmented({ options, value, onChange }: {
  options: { key: string; label: string }[];
  value: string;
  onChange: (key: string) => void;
}) {
  return (
    <View style={styles.segmented}>
      {options.map((option) => {
        const active = option.key === value;
        return (
          <TouchableOpacity
            key={option.key}
            accessibilityRole="button"
            accessibilityState={{ selected: active }}
            style={[styles.segment, active && styles.segmentActive]}
            onPress={() => onChange(option.key)}
          >
            <Text style={[styles.segmentText, active && styles.segmentTextActive]}>{option.label}</Text>
          </TouchableOpacity>
        );
      })}
    </View>
  );
}

function DateNav({ label, onPrev, onNext, onToday, showToday }: {
  label: string;
  onPrev: () => void;
  onNext: () => void;
  onToday: () => void;
  showToday: boolean;
}) {
  return (
    <View style={styles.dateNav}>
      <TouchableOpacity accessibilityLabel="Previous" style={styles.navButton} onPress={onPrev}>
        <Ionicons name="chevron-back" size={18} color="#0f172a" />
      </TouchableOpacity>
      <TouchableOpacity accessibilityLabel="Go to today" style={styles.dateCenter} onPress={onToday} disabled={!showToday}>
        <Text style={styles.dateLabel} numberOfLines={1}>{label}</Text>
        {showToday ? <Text style={styles.todayLink}>Back to today</Text> : null}
      </TouchableOpacity>
      <TouchableOpacity accessibilityLabel="Next" style={styles.navButton} onPress={onNext}>
        <Ionicons name="chevron-forward" size={18} color="#0f172a" />
      </TouchableOpacity>
    </View>
  );
}

function StatusPill({ status }: { status: string }) {
  const tone = STATUS_TONES[status] ?? { bg: "#f1f5f9", fg: "#475569" };
  return (
    <View style={[styles.pill, { backgroundColor: tone.bg }]}>
      <Text style={[styles.pillText, { color: tone.fg }]}>{status}</Text>
    </View>
  );
}

function Empty({ text }: { text: string }) {
  return <Text style={styles.empty}>{text}</Text>;
}

// ------------------------------------------------------------ patient flow

function FlowView({ day, today, role, flow, now, onDay }: {
  day: string;
  today: string;
  role: ViewerRole | null;
  flow: { exams: FlowExam[]; arrivals: FlowArrival[] } | null;
  now: Date;
  onDay: (day: string) => void;
}) {
  const nav = (
    <DateNav
      label={day === today ? "Today" : formatDayShort(day)}
      onPrev={() => onDay(addDays(day, -1))}
      onNext={() => onDay(addDays(day, 1))}
      onToday={() => onDay(today)}
      showToday={day !== today}
    />
  );

  if (!flow || !role) {
    return <View>{nav}<ActivityIndicator style={styles.spinner} color="#2563eb" /></View>;
  }

  // Your own queue always shows; other queues only when they have patients.
  const lanes = buildFlowBoard(flow.exams, flow.arrivals, role)
    .filter((lane) => lane.mine || lane.exams.length + lane.arrivals.length > 0);

  return (
    <View>
      {nav}
      {lanes.map((lane) => <Lane key={lane.lane} lane={lane} now={now} />)}
    </View>
  );
}

function Lane({ lane, now }: { lane: LaneView; now: Date }) {
  const tone = LANE_TONES[lane.lane];
  const count = lane.exams.length + lane.arrivals.length;

  return (
    <View style={[styles.lane, lane.mine && { borderColor: tone.fg }]}>
      <View style={styles.laneHeader}>
        <View style={[styles.laneIcon, { backgroundColor: tone.bg }]}>
          <Ionicons name={tone.icon} size={16} color={tone.fg} />
        </View>
        <Text style={styles.laneTitle}>{lane.title}</Text>
        {lane.mine ? <Text style={[styles.mineTag, { color: tone.fg }]}>You</Text> : null}
        <View style={[styles.countBadge, { backgroundColor: tone.bg }]}>
          <Text style={[styles.countText, { color: tone.fg }]}>{count}</Text>
        </View>
      </View>

      {count === 0 ? <Text style={styles.laneEmpty}>Nobody waiting.</Text> : null}
      {lane.arrivals.map((a) => <ArrivalRow key={a.id} arrival={a} />)}
      {lane.exams.map((e) => <ExamRow key={e.id} exam={e} now={now} />)}
    </View>
  );
}

function ArrivalRow({ arrival }: { arrival: FlowArrival }) {
  return (
    <View style={styles.item}>
      <View style={styles.itemTop}>
        <Text style={styles.name} numberOfLines={1}>{arrival.patientName}</Text>
        <Text style={styles.side}>{formatTimeOfDay(arrival.time)}</Text>
      </View>
      <Text style={styles.stage}>Follow-up · not checked in</Text>
    </View>
  );
}

function ExamRow({ exam, now }: { exam: FlowExam; now: Date }) {
  const steps = progressSteps(exam);
  const wait = waitingMinutes(waitingSince(exam), now);

  return (
    <View style={styles.item}>
      <View style={styles.itemTop}>
        <Text style={styles.name} numberOfLines={1}>{exam.patientName}</Text>
        {wait !== null ? <Text style={styles.side}>{formatWait(wait)}</Text> : null}
      </View>
      <View style={styles.bar}>
        {steps.map((step) => (
          <View
            key={step.key}
            style={[styles.barSegment, { backgroundColor: STEP_COLORS[step.state] }]}
          />
        ))}
      </View>
      <Text style={styles.stage} numberOfLines={1}>
        {stageLabel(exam)}
        {exam.carriedOver ? " · from an earlier day" : ""}
      </Text>
    </View>
  );
}

// ------------------------------------------------------------ appointments

function AppointmentsView({ mode, anchor, today, appointments, onMode, onAnchor, onOpenDay }: {
  mode: CalendarMode;
  anchor: string;
  today: string;
  appointments: ScheduleAppointment[];
  onMode: (mode: CalendarMode) => void;
  onAnchor: (day: string) => void;
  onOpenDay: (day: string) => void;
}) {
  const byDay = groupByDay(appointments);
  const { year, month } = yearMonthOf(anchor);

  const step = (direction: number) => {
    if (mode === "day") onAnchor(addDays(anchor, direction));
    else if (mode === "week") onAnchor(addDays(anchor, 7 * direction));
    else onAnchor(shiftDayByMonth(anchor, direction));
  };

  const label = mode === "day"
    ? (anchor === today ? "Today" : formatDayShort(anchor))
    : mode === "week" ? formatWeekRange(anchor) : formatMonth(year, month);
  const showToday = mode === "day" ? anchor !== today
    : mode === "week" ? !weekDays(anchor).includes(today)
      : yearMonthOf(today).year !== year || yearMonthOf(today).month !== month;

  return (
    <View>
      <Segmented
        options={[{ key: "day", label: "Day" }, { key: "week", label: "Week" }, { key: "month", label: "Month" }]}
        value={mode}
        onChange={(key) => onMode(key as CalendarMode)}
      />
      <DateNav label={label} onPrev={() => step(-1)} onNext={() => step(1)} onToday={() => onAnchor(today)} showToday={showToday} />

      {mode === "day" ? (
        <DayList appointments={byDay[anchor] ?? []} />
      ) : mode === "week" ? (
        <WeekView anchor={anchor} today={today} byDay={byDay} onOpenDay={onOpenDay} />
      ) : (
        <MonthView year={year} month={month} today={today} byDay={byDay} onOpenDay={onOpenDay} />
      )}
    </View>
  );
}

function AppointmentRow({ appointment }: { appointment: ScheduleAppointment }) {
  const status = appointmentDisplayStatus(appointment.status, appointment.arrived);
  const muted = status === "Cancelled" || status === "Missed";
  return (
    <View style={[styles.apptRow, muted && styles.faded]}>
      <Text style={styles.apptTime}>{formatTimeOfDay(appointment.time)}</Text>
      <Text style={styles.apptName} numberOfLines={1}>{appointment.patientName}</Text>
      <StatusPill status={status} />
    </View>
  );
}

function DayList({ appointments }: { appointments: ScheduleAppointment[] }) {
  if (appointments.length === 0) return <Empty text="No appointments." />;
  return <View style={styles.card}>{appointments.map((a) => <AppointmentRow key={a.id} appointment={a} />)}</View>;
}

function WeekView({ anchor, today, byDay, onOpenDay }: {
  anchor: string;
  today: string;
  byDay: Record<string, ScheduleAppointment[]>;
  onOpenDay: (day: string) => void;
}) {
  const days = weekDays(anchor);
  const total = days.reduce((sum, d) => sum + (byDay[d]?.length ?? 0), 0);

  return (
    <View>
      <View style={styles.weekStrip}>
        {days.map((day, i) => {
          const count = byDay[day]?.length ?? 0;
          const isToday = day === today;
          return (
            <TouchableOpacity key={day} style={[styles.weekCell, isToday && styles.weekCellToday]} onPress={() => onOpenDay(day)}>
              <Text style={[styles.weekDayName, isToday && styles.onBlue]}>{WEEKDAY_SHORT[i].slice(0, 1)}</Text>
              <Text style={[styles.weekDayNum, isToday && styles.onBlue]}>{dayOfMonth(day)}</Text>
              <View style={[styles.weekDot, count === 0 && styles.hidden, isToday && styles.weekDotOnBlue]} />
            </TouchableOpacity>
          );
        })}
      </View>

      {total === 0 ? <Empty text="No appointments this week." /> : days.map((day) => {
        const rows = byDay[day] ?? [];
        if (rows.length === 0) return null;
        return (
          <View key={day}>
            <Text style={styles.groupHeader}>{day === today ? "Today" : formatDayShort(day)}</Text>
            <View style={styles.card}>{rows.map((a) => <AppointmentRow key={a.id} appointment={a} />)}</View>
          </View>
        );
      })}
    </View>
  );
}

function MonthView({ year, month, today, byDay, onOpenDay }: {
  year: number;
  month: number;
  today: string;
  byDay: Record<string, ScheduleAppointment[]>;
  onOpenDay: (day: string) => void;
}) {
  const grid = monthGrid(year, month);
  return (
    <View style={styles.card}>
      <View style={styles.monthRow}>
        {WEEKDAY_SHORT.map((name) => <Text key={name} style={styles.monthHead}>{name.slice(0, 1)}</Text>)}
      </View>
      {grid.map((row) => (
        <View key={row[0].day} style={styles.monthRow}>
          {row.map((cell) => {
            const count = byDay[cell.day]?.length ?? 0;
            const isToday = cell.day === today;
            return (
              <TouchableOpacity
                key={cell.day}
                accessibilityLabel={`${formatDayLong(cell.day)}, ${count} appointments`}
                style={styles.monthCell}
                onPress={() => onOpenDay(cell.day)}
              >
                <View style={[styles.monthNumWrap, isToday && styles.monthNumToday]}>
                  <Text style={[styles.monthNum, !cell.inMonth && styles.monthNumOut, isToday && styles.onBlue]}>
                    {dayOfMonth(cell.day)}
                  </Text>
                </View>
                {count > 0 ? <Text style={[styles.monthCount, !cell.inMonth && styles.monthNumOut]}>{count}</Text> : null}
              </TouchableOpacity>
            );
          })}
        </View>
      ))}
    </View>
  );
}

// ------------------------------------------------------------ styles

const styles = StyleSheet.create({
  center: { flex: 1, justifyContent: "center", alignItems: "center", backgroundColor: "#f8fafc" },
  container: { flex: 1, backgroundColor: "#f8fafc" },
  content: { padding: 20, paddingTop: 56, paddingBottom: 32 },
  muted: { marginTop: 10, fontSize: 14, color: "#64748b" },
  spinner: { marginTop: 24 },
  faded: { opacity: 0.5 },
  hidden: { opacity: 0 },
  onBlue: { color: "#ffffff" },

  headerRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", marginBottom: 14 },
  title: { fontSize: 26, fontWeight: "800", color: "#0f172a" },
  live: { flexDirection: "row", alignItems: "center", gap: 6 },
  liveDot: { width: 7, height: 7, borderRadius: 4, backgroundColor: "#22c55e" },
  liveText: { fontSize: 11, color: "#64748b" },

  segmented: { flexDirection: "row", backgroundColor: "#e2e8f0", borderRadius: 12, padding: 3, marginBottom: 12 },
  segment: { flex: 1, paddingVertical: 8, borderRadius: 10, alignItems: "center" },
  segmentActive: { backgroundColor: "#ffffff" },
  segmentText: { fontSize: 13, fontWeight: "700", color: "#64748b" },
  segmentTextActive: { color: "#0f172a" },

  errorBanner: {
    flexDirection: "row", alignItems: "center", gap: 8, backgroundColor: "#fffbeb",
    borderRadius: 12, padding: 10, marginBottom: 12,
  },
  errorText: { flex: 1, fontSize: 12, color: "#92400e" },

  dateNav: { flexDirection: "row", alignItems: "center", gap: 8, marginBottom: 14 },
  navButton: { width: 36, height: 36, borderRadius: 18, alignItems: "center", justifyContent: "center", backgroundColor: "#ffffff" },
  dateCenter: { flex: 1, alignItems: "center" },
  dateLabel: { fontSize: 16, fontWeight: "800", color: "#0f172a" },
  todayLink: { fontSize: 11, fontWeight: "700", color: "#2563eb", marginTop: 2 },

  empty: { fontSize: 13, color: "#94a3b8", textAlign: "center", paddingVertical: 24 },
  card: { backgroundColor: "#ffffff", borderRadius: 16, paddingHorizontal: 14, paddingVertical: 4, marginBottom: 10 },

  lane: { backgroundColor: "#ffffff", borderRadius: 16, borderWidth: 1.5, borderColor: "transparent", paddingHorizontal: 14, paddingVertical: 12, marginBottom: 12 },
  laneHeader: { flexDirection: "row", alignItems: "center", gap: 10 },
  laneIcon: { width: 30, height: 30, borderRadius: 9, alignItems: "center", justifyContent: "center" },
  laneTitle: { flex: 1, fontSize: 15, fontWeight: "800", color: "#0f172a" },
  mineTag: { fontSize: 11, fontWeight: "800" },
  countBadge: { minWidth: 28, height: 24, borderRadius: 12, paddingHorizontal: 8, alignItems: "center", justifyContent: "center" },
  countText: { fontSize: 12, fontWeight: "800" },
  laneEmpty: { fontSize: 12, color: "#94a3b8", marginTop: 10 },

  item: { borderTopWidth: 1, borderTopColor: "#f1f5f9", paddingTop: 10, marginTop: 10 },
  itemTop: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 },
  name: { flex: 1, fontSize: 14, fontWeight: "700", color: "#0f172a" },
  side: { fontSize: 12, fontWeight: "700", color: "#64748b" },
  bar: { flexDirection: "row", gap: 3, marginTop: 8 },
  barSegment: { flex: 1, height: 5, borderRadius: 3 },
  stage: { fontSize: 12, color: "#64748b", marginTop: 6 },

  apptRow: { flexDirection: "row", alignItems: "center", gap: 10, paddingVertical: 10, borderBottomWidth: 1, borderBottomColor: "#f1f5f9" },
  apptTime: { width: 66, fontSize: 12, fontWeight: "700", color: "#1e3a8a" },
  apptName: { flex: 1, fontSize: 14, fontWeight: "600", color: "#0f172a" },
  pill: { borderRadius: 999, paddingHorizontal: 8, paddingVertical: 3 },
  pillText: { fontSize: 10, fontWeight: "800" },
  groupHeader: { fontSize: 12, fontWeight: "800", color: "#64748b", marginTop: 6, marginBottom: 6, textTransform: "uppercase", letterSpacing: 0.5 },

  weekStrip: { flexDirection: "row", justifyContent: "space-between", marginBottom: 12 },
  weekCell: { width: "13.2%", alignItems: "center", paddingVertical: 8, borderRadius: 14, backgroundColor: "#ffffff" },
  weekCellToday: { backgroundColor: "#2563eb" },
  weekDayName: { fontSize: 10, color: "#94a3b8", fontWeight: "700" },
  weekDayNum: { fontSize: 16, fontWeight: "800", color: "#0f172a", marginTop: 2 },
  weekDot: { width: 5, height: 5, borderRadius: 3, backgroundColor: "#2563eb", marginTop: 4 },
  weekDotOnBlue: { backgroundColor: "#ffffff" },

  monthRow: { flexDirection: "row" },
  monthHead: { flex: 1, textAlign: "center", fontSize: 10, fontWeight: "800", color: "#94a3b8", paddingVertical: 8 },
  monthCell: { flex: 1, height: 50, alignItems: "center", paddingTop: 2 },
  monthNumWrap: { width: 28, height: 28, borderRadius: 14, alignItems: "center", justifyContent: "center" },
  monthNumToday: { backgroundColor: "#2563eb" },
  monthNum: { fontSize: 13, fontWeight: "600", color: "#0f172a" },
  monthNumOut: { color: "#cbd5e1" },
  monthCount: { fontSize: 10, fontWeight: "800", color: "#2563eb" },
});
