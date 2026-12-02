// Schedule tab (read-only): follow-up appointments as a Day / Week / Month
// calendar, and the day's patient flow as role queues. Auto-refreshes every
// 30 seconds while the screen is focused; pull down to refresh manually.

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
  nextRole,
  progressSteps,
  stageCounts,
  stageLabel,
  waitingMinutes,
  waitingSince,
} from "../lib/flow";
import type { FlowArrival, FlowExam, FlowLane, LaneView, StepState, ViewerRole } from "../lib/flow";
import { fetchAppointments, fetchFlow } from "../lib/schedule";
import type { ScheduleAppointment } from "../lib/schedule";

const REFRESH_MS = 30_000;

type Section = "appointments" | "flow";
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
  skipped: "#cbd5e1",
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
  const [laneFilter, setLaneFilter] = useState<FlowLane | null>(null);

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
      setError("Some schedule information could not be loaded. Pull down to try again.");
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
      <Text style={styles.eyebrow}>SCHEDULE</Text>
      <Text style={styles.title}>{section === "flow" ? "Patient Flow" : "Appointments"}</Text>
      <Text style={styles.subtitle}>
        {section === "flow"
          ? "Where each patient is in the visit, by role. Read-only."
          : "Follow-up appointments. Read-only; manage them in LungSight web."}
      </Text>

      <Segmented
        options={[{ key: "flow", label: "Patient Flow" }, { key: "appointments", label: "Appointments" }]}
        value={section}
        onChange={(key) => { setSection(key as Section); setLaneFilter(null); }}
      />

      <View style={styles.updatedRow}>
        <Ionicons name="sync-outline" size={13} color="#64748b" />
        <Text style={styles.updatedText}>
          {updatedAt ? `Updated ${formatManilaTime(updatedAt)} · refreshes every 30 seconds` : "Refreshes every 30 seconds"}
        </Text>
      </View>

      {error ? (
        <View style={styles.errorBanner}>
          <Ionicons name="warning-outline" size={18} color="#b45309" />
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
          laneFilter={laneFilter}
          onLaneFilter={setLaneFilter}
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
      <Text style={styles.dateLabel} numberOfLines={1}>{label}</Text>
      <TouchableOpacity accessibilityLabel="Next" style={styles.navButton} onPress={onNext}>
        <Ionicons name="chevron-forward" size={18} color="#0f172a" />
      </TouchableOpacity>
      {showToday ? (
        <TouchableOpacity style={styles.todayButton} onPress={onToday}>
          <Text style={styles.todayText}>Today</Text>
        </TouchableOpacity>
      ) : null}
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
  return (
    <View style={styles.emptyCard}>
      <Text style={styles.emptyText}>{text}</Text>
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

  const label = mode === "day" ? formatDayLong(anchor) : mode === "week" ? formatWeekRange(anchor) : formatMonth(year, month);

  return (
    <View>
      <Segmented
        options={[{ key: "day", label: "Day" }, { key: "week", label: "Week" }, { key: "month", label: "Month" }]}
        value={mode}
        onChange={(key) => onMode(key as CalendarMode)}
      />
      <DateNav
        label={label}
        onPrev={() => step(-1)}
        onNext={() => step(1)}
        onToday={() => onAnchor(today)}
        showToday={anchor !== today}
      />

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

function AppointmentCard({ appointment }: { appointment: ScheduleAppointment }) {
  const status = appointmentDisplayStatus(appointment.status, appointment.arrived);
  const muted = status === "Cancelled" || status === "Missed";
  return (
    <View style={[styles.rowCard, muted && styles.muted60]}>
      <View style={styles.timeBox}>
        <Ionicons name="time-outline" size={14} color="#2563eb" />
        <Text style={styles.timeText}>{formatTimeOfDay(appointment.time)}</Text>
      </View>
      <View style={styles.rowBody}>
        <Text style={styles.rowTitle} numberOfLines={1}>{appointment.patientName}</Text>
        <Text style={styles.rowMeta} numberOfLines={1}>
          {[appointment.patientCode, appointment.code].filter(Boolean).join(" · ") || "Follow-up appointment"}
        </Text>
      </View>
      <StatusPill status={status} />
    </View>
  );
}

function DayList({ appointments }: { appointments: ScheduleAppointment[] }) {
  if (appointments.length === 0) return <Empty text="No appointments on this day." />;
  return <>{appointments.map((a) => <AppointmentCard key={a.id} appointment={a} />)}</>;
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
          return (
            <TouchableOpacity key={day} style={[styles.weekCell, day === today && styles.weekCellToday]} onPress={() => onOpenDay(day)}>
              <Text style={styles.weekDayName}>{WEEKDAY_SHORT[i]}</Text>
              <Text style={[styles.weekDayNum, day === today && styles.todayNum]}>{dayOfMonth(day)}</Text>
              <View style={[styles.countDot, count === 0 && styles.countDotEmpty]}>
                <Text style={[styles.countDotText, count === 0 && styles.countDotTextEmpty]}>{count}</Text>
              </View>
            </TouchableOpacity>
          );
        })}
      </View>

      {total === 0 ? <Empty text="No appointments this week." /> : days.map((day) => {
        const rows = byDay[day] ?? [];
        if (rows.length === 0) return null;
        return (
          <View key={day}>
            <Text style={styles.groupHeader}>{formatDayShort(day)}{day === today ? " · Today" : ""} ({rows.length})</Text>
            {rows.map((a) => <AppointmentCard key={a.id} appointment={a} />)}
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
    <View style={styles.monthCard}>
      <View style={styles.monthRow}>
        {WEEKDAY_SHORT.map((name) => <Text key={name} style={styles.monthHead}>{name}</Text>)}
      </View>
      {grid.map((row) => (
        <View key={row[0].day} style={styles.monthRow}>
          {row.map((cell) => {
            const count = byDay[cell.day]?.length ?? 0;
            return (
              <TouchableOpacity
                key={cell.day}
                accessibilityLabel={`${formatDayLong(cell.day)}, ${count} appointments`}
                style={[styles.monthCell, cell.day === today && styles.monthCellToday]}
                onPress={() => onOpenDay(cell.day)}
              >
                <Text style={[styles.monthNum, !cell.inMonth && styles.monthNumOut, cell.day === today && styles.todayNum]}>
                  {dayOfMonth(cell.day)}
                </Text>
                {count > 0 ? (
                  <View style={styles.monthBadge}><Text style={styles.monthBadgeText}>{count}</Text></View>
                ) : null}
              </TouchableOpacity>
            );
          })}
        </View>
      ))}
      <Text style={styles.caption}>Tap a day to see its appointments.</Text>
    </View>
  );
}

// ------------------------------------------------------------ patient flow

function FlowView({ day, today, role, flow, now, laneFilter, onLaneFilter, onDay }: {
  day: string;
  today: string;
  role: ViewerRole | null;
  flow: { exams: FlowExam[]; arrivals: FlowArrival[] } | null;
  now: Date;
  laneFilter: FlowLane | null;
  onLaneFilter: (lane: FlowLane | null) => void;
  onDay: (day: string) => void;
}) {
  const nav = (
    <DateNav
      label={day === today ? `Today · ${formatDayShort(day)}` : formatDayLong(day)}
      onPrev={() => onDay(addDays(day, -1))}
      onNext={() => onDay(addDays(day, 1))}
      onToday={() => onDay(today)}
      showToday={day !== today}
    />
  );

  if (!flow || !role) {
    return <View>{nav}<ActivityIndicator style={{ marginTop: 24 }} color="#2563eb" /></View>;
  }

  const lanes = buildFlowBoard(flow.exams, flow.arrivals, role);
  const counts = stageCounts(flow.exams, flow.arrivals);
  const shown = laneFilter ? lanes.filter((l) => l.lane === laneFilter) : lanes;

  return (
    <View>
      {nav}
      {day !== today ? (
        <Text style={styles.caption}>
          Showing examinations registered on this day with their current stage. Unfinished patients from earlier days appear on today's board.
        </Text>
      ) : null}

      <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.chipBar}>
        <TouchableOpacity style={[styles.chip, !laneFilter && styles.chipActive]} onPress={() => onLaneFilter(null)}>
          <Text style={[styles.chipText, !laneFilter && styles.chipTextActive]}>All</Text>
        </TouchableOpacity>
        {counts.map((c) => {
          const active = laneFilter === c.lane;
          return (
            <TouchableOpacity
              key={c.label}
              style={[styles.chip, active && styles.chipActive]}
              onPress={() => onLaneFilter(active ? null : c.lane)}
            >
              <Text style={[styles.chipText, active && styles.chipTextActive]}>{c.label} {c.count}</Text>
            </TouchableOpacity>
          );
        })}
      </ScrollView>

      {shown.map((lane) => <Lane key={lane.lane} lane={lane} now={now} />)}

      <View style={styles.infoCard}>
        <Ionicons name="information-circle-outline" size={18} color="#2563eb" />
        <Text style={styles.infoText}>
          Shows workflow stage only, not diagnoses or AI results. "Waiting" for X-ray-ready patients is counted from the
          examination's last update.
        </Text>
      </View>
    </View>
  );
}

function Lane({ lane, now }: { lane: LaneView; now: Date }) {
  const tone = LANE_TONES[lane.lane];
  const count = lane.lane === "staff" ? lane.arrivals.length : lane.exams.length;

  return (
    <View style={[styles.lane, lane.mine && styles.laneMine]}>
      <View style={styles.laneHeader}>
        <View style={[styles.laneIcon, { backgroundColor: tone.bg }]}>
          <Ionicons name={tone.icon} size={18} color={tone.fg} />
        </View>
        <View style={styles.rowBody}>
          <View style={styles.laneTitleRow}>
            <Text style={[styles.laneRole, { color: tone.fg }]}>{lane.role.toUpperCase()}</Text>
            {lane.mine ? <Text style={styles.mineTag}>YOUR QUEUE</Text> : null}
          </View>
          <Text style={styles.laneTitle}>{lane.title}</Text>
          <Text style={styles.rowMeta}>{lane.subtitle}</Text>
        </View>
        <View style={[styles.countBadge, { backgroundColor: tone.bg }]}>
          <Text style={[styles.countText, { color: tone.fg }]}>{count}</Text>
        </View>
      </View>

      {lane.breakdown.length > 0 ? (
        <Text style={styles.breakdown}>{lane.breakdown.map((b) => `${b.label} ${b.count}`).join(" · ")}</Text>
      ) : null}

      {count === 0 ? (
        <Text style={styles.laneEmpty}>No patients here.</Text>
      ) : lane.lane === "staff" ? (
        lane.arrivals.map((a) => <ArrivalCard key={a.id} arrival={a} />)
      ) : (
        lane.exams.map((e) => <ExamCard key={e.id} exam={e} now={now} />)
      )}
    </View>
  );
}

function ArrivalCard({ arrival }: { arrival: FlowArrival }) {
  return (
    <View style={styles.flowCard}>
      <View style={styles.flowTop}>
        <Text style={styles.rowTitle} numberOfLines={1}>{arrival.patientName}</Text>
        <Text style={styles.flowTime}>{formatTimeOfDay(arrival.time)}</Text>
      </View>
      <Text style={styles.rowMeta} numberOfLines={1}>
        {[arrival.patientCode, arrival.code, "Follow-up appointment"].filter(Boolean).join(" · ")}
      </Text>
      <Text style={styles.nowLine}>Now: not yet checked in · Staff registers on arrival</Text>
    </View>
  );
}

function ExamCard({ exam, now }: { exam: FlowExam; now: Date }) {
  const steps = progressSteps(exam);
  const who = nextRole(exam.status);
  const wait = waitingMinutes(waitingSince(exam), now);

  return (
    <View style={styles.flowCard}>
      <View style={styles.flowTop}>
        <Text style={styles.rowTitle} numberOfLines={1}>{exam.patientName}</Text>
        <Text style={styles.flowTime}>in {formatManilaTime(exam.timeIn ?? exam.createdAt)}</Text>
      </View>
      <Text style={styles.rowMeta} numberOfLines={1}>
        {[exam.patientCode, exam.type].filter(Boolean).join(" · ")}
        {exam.carriedOver ? " · from an earlier day" : ""}
      </Text>

      <View style={styles.steps}>
        {steps.map((step, i) => (
          <View key={step.key} style={styles.step}>
            <View style={styles.stepLineRow}>
              <View style={[styles.stepLine, { backgroundColor: i === 0 ? "transparent" : STEP_COLORS[steps[i - 1].state === "todo" ? "todo" : step.state] }]} />
              <View style={[styles.stepDot, { backgroundColor: STEP_COLORS[step.state] }, step.state === "current" && styles.stepDotCurrent]} />
              <View style={[styles.stepLine, { backgroundColor: i === steps.length - 1 ? "transparent" : STEP_COLORS[steps[i + 1].state === "todo" ? "todo" : steps[i + 1].state] }]} />
            </View>
            <Text style={[styles.stepLabel, step.state === "current" && styles.stepLabelCurrent, step.state === "skipped" && styles.stepLabelSkipped]}>
              {step.state === "skipped" && step.key === "xray" ? "No X-ray" : step.label}
            </Text>
          </View>
        ))}
      </View>

      <Text style={styles.nowLine}>
        {who ? `Now: ${stageLabel(exam)} · ${who}` : stageLabel(exam)}
        {wait !== null ? ` · waiting ${formatWait(wait)}` : ""}
        {exam.followUpDate ? ` · follow-up ${formatDayShort(exam.followUpDate)}` : ""}
      </Text>
    </View>
  );
}

// ------------------------------------------------------------ styles

const styles = StyleSheet.create({
  center: { flex: 1, justifyContent: "center", alignItems: "center", backgroundColor: "#f8fafc" },
  container: { flex: 1, backgroundColor: "#f8fafc" },
  content: { padding: 20, paddingTop: 56, paddingBottom: 32 },
  muted: { marginTop: 10, fontSize: 14, color: "#64748b" },
  muted60: { opacity: 0.6 },
  eyebrow: { fontSize: 11, fontWeight: "800", letterSpacing: 1.5, color: "#2563eb" },
  title: { fontSize: 25, fontWeight: "800", color: "#0f172a", marginTop: 6 },
  subtitle: { fontSize: 13, color: "#64748b", marginTop: 5, marginBottom: 14 },
  caption: { fontSize: 11, color: "#64748b", marginTop: 4, marginBottom: 8 },

  segmented: { flexDirection: "row", backgroundColor: "#e2e8f0", borderRadius: 12, padding: 3, marginBottom: 10 },
  segment: { flex: 1, paddingVertical: 8, borderRadius: 10, alignItems: "center" },
  segmentActive: { backgroundColor: "#ffffff" },
  segmentText: { fontSize: 13, fontWeight: "700", color: "#64748b" },
  segmentTextActive: { color: "#0f172a" },

  updatedRow: { flexDirection: "row", alignItems: "center", gap: 5, marginBottom: 10 },
  updatedText: { fontSize: 11, color: "#64748b" },

  errorBanner: {
    flexDirection: "row", alignItems: "center", gap: 8, backgroundColor: "#fffbeb",
    borderColor: "#fde68a", borderWidth: 1, borderRadius: 12, padding: 12, marginBottom: 10,
  },
  errorText: { flex: 1, fontSize: 12, color: "#92400e" },

  dateNav: { flexDirection: "row", alignItems: "center", gap: 8, marginBottom: 10 },
  navButton: {
    width: 36, height: 36, borderRadius: 10, backgroundColor: "#ffffff", borderWidth: 1,
    borderColor: "#e2e8f0", alignItems: "center", justifyContent: "center",
  },
  dateLabel: { flex: 1, fontSize: 14, fontWeight: "800", color: "#0f172a", textAlign: "center" },
  todayButton: { paddingHorizontal: 10, paddingVertical: 8, borderRadius: 10, backgroundColor: "#dbeafe" },
  todayText: { fontSize: 12, fontWeight: "800", color: "#1d4ed8" },

  rowCard: {
    flexDirection: "row", alignItems: "center", gap: 12, backgroundColor: "#ffffff", borderRadius: 14,
    borderWidth: 1, borderColor: "#edf2f7", padding: 12, marginBottom: 8,
  },
  timeBox: { width: 74, alignItems: "center", gap: 3, paddingVertical: 6, borderRadius: 10, backgroundColor: "#eff6ff" },
  timeText: { fontSize: 11, fontWeight: "700", color: "#1e3a8a", textAlign: "center" },
  rowBody: { flex: 1, minWidth: 0 },
  rowTitle: { flexShrink: 1, fontSize: 14, fontWeight: "700", color: "#0f172a" },
  rowMeta: { fontSize: 12, color: "#64748b", marginTop: 2 },
  pill: { borderRadius: 999, paddingHorizontal: 9, paddingVertical: 4 },
  pillText: { fontSize: 10, fontWeight: "800" },
  emptyCard: {
    backgroundColor: "#ffffff", borderRadius: 14, borderWidth: 1, borderStyle: "dashed",
    borderColor: "#cbd5e1", padding: 16, marginBottom: 8,
  },
  emptyText: { fontSize: 13, color: "#64748b", textAlign: "center" },
  groupHeader: { fontSize: 13, fontWeight: "800", color: "#334155", marginTop: 12, marginBottom: 6 },

  weekStrip: { flexDirection: "row", justifyContent: "space-between", marginBottom: 6 },
  weekCell: {
    width: "13.4%", alignItems: "center", paddingVertical: 8, borderRadius: 12,
    backgroundColor: "#ffffff", borderWidth: 1, borderColor: "#edf2f7",
  },
  weekCellToday: { borderColor: "#2563eb" },
  weekDayName: { fontSize: 10, color: "#64748b", fontWeight: "700" },
  weekDayNum: { fontSize: 16, fontWeight: "800", color: "#0f172a", marginTop: 2 },
  todayNum: { color: "#2563eb" },
  countDot: { marginTop: 4, minWidth: 20, height: 20, borderRadius: 10, backgroundColor: "#2563eb", alignItems: "center", justifyContent: "center", paddingHorizontal: 4 },
  countDotEmpty: { backgroundColor: "#f1f5f9" },
  countDotText: { fontSize: 10, fontWeight: "800", color: "#ffffff" },
  countDotTextEmpty: { color: "#94a3b8" },

  monthCard: { backgroundColor: "#ffffff", borderRadius: 16, borderWidth: 1, borderColor: "#edf2f7", padding: 8 },
  monthRow: { flexDirection: "row" },
  monthHead: { flex: 1, textAlign: "center", fontSize: 10, fontWeight: "800", color: "#64748b", paddingVertical: 6 },
  monthCell: { flex: 1, aspectRatio: 1, alignItems: "center", justifyContent: "flex-start", paddingTop: 6, borderRadius: 10 },
  monthCellToday: { backgroundColor: "#eff6ff" },
  monthNum: { fontSize: 13, fontWeight: "700", color: "#0f172a" },
  monthNumOut: { color: "#cbd5e1" },
  monthBadge: { marginTop: 3, minWidth: 18, height: 18, borderRadius: 9, backgroundColor: "#2563eb", alignItems: "center", justifyContent: "center", paddingHorizontal: 4 },
  monthBadgeText: { fontSize: 10, fontWeight: "800", color: "#ffffff" },

  chipBar: { flexGrow: 0, marginBottom: 12 },
  chip: { paddingHorizontal: 12, paddingVertical: 7, borderRadius: 999, backgroundColor: "#ffffff", borderWidth: 1, borderColor: "#e2e8f0", marginRight: 8 },
  chipActive: { backgroundColor: "#2563eb", borderColor: "#2563eb" },
  chipText: { fontSize: 12, fontWeight: "700", color: "#334155" },
  chipTextActive: { color: "#ffffff" },

  lane: { backgroundColor: "#ffffff", borderRadius: 16, borderWidth: 1, borderColor: "#edf2f7", padding: 12, marginBottom: 12 },
  laneMine: { borderColor: "#2563eb", borderWidth: 2 },
  laneHeader: { flexDirection: "row", alignItems: "center", gap: 10 },
  laneIcon: { width: 36, height: 36, borderRadius: 11, alignItems: "center", justifyContent: "center" },
  laneTitleRow: { flexDirection: "row", alignItems: "center", gap: 6 },
  laneRole: { fontSize: 10, fontWeight: "800", letterSpacing: 1 },
  mineTag: { fontSize: 9, fontWeight: "800", color: "#ffffff", backgroundColor: "#2563eb", borderRadius: 6, paddingHorizontal: 6, paddingVertical: 2, overflow: "hidden" },
  laneTitle: { fontSize: 15, fontWeight: "800", color: "#0f172a", marginTop: 1 },
  countBadge: { minWidth: 30, height: 30, borderRadius: 15, paddingHorizontal: 8, alignItems: "center", justifyContent: "center" },
  countText: { fontSize: 13, fontWeight: "800" },
  breakdown: { fontSize: 11, color: "#475569", marginTop: 8 },
  laneEmpty: { fontSize: 12, color: "#94a3b8", marginTop: 10 },

  flowCard: { borderTopWidth: 1, borderTopColor: "#f1f5f9", paddingTop: 10, marginTop: 10 },
  flowTop: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 },
  flowTime: { fontSize: 11, fontWeight: "700", color: "#64748b" },
  nowLine: { fontSize: 12, color: "#334155", marginTop: 6, fontWeight: "600" },

  steps: { flexDirection: "row", marginTop: 10 },
  step: { flex: 1, alignItems: "center" },
  stepLineRow: { flexDirection: "row", alignItems: "center", width: "100%" },
  stepLine: { flex: 1, height: 3 },
  stepDot: { width: 12, height: 12, borderRadius: 6 },
  stepDotCurrent: { width: 16, height: 16, borderRadius: 8, borderWidth: 3, borderColor: "#fde68a" },
  stepLabel: { fontSize: 9, color: "#64748b", marginTop: 4, fontWeight: "600" },
  stepLabelCurrent: { color: "#b45309", fontWeight: "800" },
  stepLabelSkipped: { color: "#94a3b8", fontStyle: "italic" },

  infoCard: { flexDirection: "row", gap: 8, backgroundColor: "#eff6ff", borderRadius: 14, padding: 12, marginTop: 6 },
  infoText: { flex: 1, fontSize: 11, lineHeight: 16, color: "#475569" },
});
