// Schedule tab.
//   Arrivals (Staff): today's follow-up appointments, most urgent first, with
//     Arrived / Undo / call outcomes. Every action is checked and recorded by
//     the database (migration 20261204165332_mobile_appointments).
//   Queue: today's patient flow as role queues; the
//     viewer's own queue comes first. Read-only.
//   Calendar: follow-ups as a Day / Week / Month calendar. Read-only. For
//     Staff, today opens Arrivals instead of a second, button-less list.
// Auto-refreshes every 30 seconds while the screen is focused; pull down to refresh.

import { useCallback, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  Linking,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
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
  progressSteps,
  stageLabel,
} from "../lib/flow";
import type { FlowArrival, FlowExam, FlowLane, LaneView, StepState, ViewerRole } from "../lib/flow";
import {
  fetchAppointmentByCode, fetchAppointments, fetchFlow, fetchNoShows, isFrontDeskReady, recheckFrontDesk,
} from "../lib/schedule";
import type { ScheduleAppointment } from "../lib/schedule";
import {
  deskActions,
  deskSections,
  deskState,
  deskStateText,
  followUpCodeQuery,
  lateCount,
  matchesSearch,
} from "../lib/appointments";
import { NO_SHOW_DAYS } from "../lib/appointments";
import type { CancelReason, DeskAction, DeskAppointment, DeskStateKind } from "../lib/appointments";
import {
  cancelAppointment, markArrived, markLate, markUnreachable, rebookNoShow, reschedule, undoArrived,
} from "../lib/appointmentActions";
import { CancelSheet, SlotSheet } from "./AppointmentSheets";
import type { SlotMode } from "./AppointmentSheets";
import { setLateCount } from "../lib/lateBadge";

const REFRESH_MS = 30_000;

type Section = "desk" | "flow" | "appointments";
type CalendarMode = "day" | "week" | "month";
type IconName = React.ComponentProps<typeof Ionicons>["name"];

const STATUS_TONES: Record<string, { bg: string; fg: string }> = {
  Scheduled: { bg: "#dbeafe", fg: "#1d4ed8" },
  Rescheduled: { bg: "#ede9fe", fg: "#6d28d9" },
  Arrived: { bg: "#ccfbf1", fg: "#0f766e" },
  Completed: { bg: "#dcfce7", fg: "#15803d" },
  Cancelled: { bg: "#f1f5f9", fg: "#475569" },
  "No show": { bg: "#fee2e2", fg: "#b91c1c" },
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
  const [desk, setDesk] = useState<ScheduleAppointment[] | null>(null);
  const [noShows, setNoShows] = useState<ScheduleAppointment[]>([]);
  const [mode, setMode] = useState<CalendarMode>("day");
  const [today, setToday] = useState(() => manilaDate());
  const [anchor, setAnchor] = useState(() => manilaDate());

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
        // Staff start on the Front Desk.
        if (profile.role === "staff" && section === "flow") {
          setSection("desk");
          return;
        }
      }
      if (!profile.hospitalId) {
        setError("Your account is not assigned to a hospital. Contact your administrator.");
        return;
      }

      const current = new Date();
      const isStaff = profile.role === "staff";
      if (manual) recheckFrontDesk();

      if (section === "desk") {
        const day = manilaDate(current);
        const [rows, recent] = await Promise.all([
          fetchAppointments(profile.hospitalId, day, day, { withContact: isStaff }),
          isStaff ? fetchNoShows(profile.hospitalId, day) : Promise.resolve([] as ScheduleAppointment[]),
        ]);
        if (stale()) return;
        setDesk(rows);
        setNoShows(recent);
        if (isStaff) setLateCount(lateCount(rows, current));
      } else if (section === "appointments") {
        const { from, to } = range();
        const rows = await fetchAppointments(profile.hospitalId, from, to, { withContact: isStaff });
        if (stale()) return;
        setAppointments(rows);
      } else {
        // Patient Flow is always today (Philippine time).
        const board = await fetchFlow(profile.hospitalId, manilaDate(current), current);
        if (stale()) return;
        setFlow(board);
        if (isStaff) setLateCount(lateCount(board.arrivals as ScheduleAppointment[], current));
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
  }, [section, range]);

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
        options={user?.role === "staff"
          ? [{ key: "desk", label: "Arrivals" }, { key: "flow", label: "Queue" }, { key: "appointments", label: "Calendar" }]
          : [{ key: "flow", label: "Queue" }, { key: "appointments", label: "Calendar" }]}
        value={section}
        onChange={(key) => setSection(key as Section)}
      />

      {error ? (
        <View style={styles.errorBanner}>
          <Ionicons name="warning-outline" size={16} color="#b45309" />
          <Text style={styles.errorText}>{error}</Text>
        </View>
      ) : null}

      {section === "desk" && user ? (
        <FrontDeskView
          rows={desk}
          noShows={noShows}
          today={today}
          now={now}
          hospitalId={user.hospitalId}
          ready={isFrontDeskReady()}
          onChanged={() => void load()}
        />
      ) : section === "appointments" ? (
        <AppointmentsView
          mode={mode}
          anchor={anchor}
          today={today}
          appointments={appointments}
          onMode={setMode}
          onAnchor={setAnchor}
          onOpenDay={(day) => {
            setAnchor(day);
            if (user?.role === "staff" && day === today) setSection("desk");
            else setMode("day");
          }}
          onOpenToday={user?.role === "staff" ? () => setSection("desk") : undefined}
          renderRow={user?.role === "staff"
            ? (a) => <DeskCard key={a.id} appt={a} today={today} now={now} ready={isFrontDeskReady()} onChanged={() => void load()} />
            : undefined}
        />
      ) : (
        <FlowView today={today} flow={flow} now={now} role={user ? viewerRole(user.role) : null} />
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

const OWN_LANE: Record<ViewerRole, FlowLane> = {
  staff: "staff",
  radiologist: "physician",
  radiologic_technologist: "rad_tech",
};

function FlowView({ today, flow, now, role }: {
  today: string;
  flow: { exams: FlowExam[]; arrivals: FlowArrival[] } | null;
  now: Date;
  role: ViewerRole | null;
}) {
  // Examinations created by a follow-up check-in today get a "Follow-up" tag.
  const followUpExams = new Set(
    (flow?.arrivals ?? []).map((a) => (a as Partial<DeskAppointment>).examinationId).filter(Boolean) as string[],
  );
  const own = role ? OWN_LANE[role] : null;
  const lanes = flow ? buildFlowBoard(flow.exams, flow.arrivals) : [];
  // The viewer's own queue first ("Who's here" for physicians and rad techs).
  const ordered = own ? [...lanes.filter((l) => l.lane === own), ...lanes.filter((l) => l.lane !== own)] : lanes;

  return (
    <View>
      <View style={styles.todayRow}>
        <Text style={styles.todayLabel}>Today</Text>
        <Text style={styles.todayDate}>{formatDayLong(today)}</Text>
      </View>
      {flow ? (
        ordered.map((lane) => (
          <Lane key={lane.lane} lane={lane} now={now} mine={lane.lane === own} followUpExams={followUpExams} />
        ))
      ) : (
        <ActivityIndicator style={styles.spinner} color="#2563eb" />
      )}
    </View>
  );
}

function Lane({ lane, now, mine, followUpExams }: {
  lane: LaneView;
  now: Date;
  mine: boolean;
  followUpExams: Set<string>;
}) {
  const tone = LANE_TONES[lane.lane];
  const count = lane.exams.length + lane.arrivals.length;

  return (
    <View style={[styles.lane, mine && styles.laneMine]}>
      <View style={styles.laneHeader}>
        <View style={[styles.laneIcon, { backgroundColor: tone.bg }]}>
          <Ionicons name={tone.icon} size={16} color={tone.fg} />
        </View>
        <Text style={styles.laneTitle}>{lane.title}</Text>
        {mine ? <Text style={styles.mineTag}>Your queue</Text> : null}
        <View style={[styles.countBadge, { backgroundColor: tone.bg }]}>
          <Text style={[styles.countText, { color: tone.fg }]}>{count}</Text>
        </View>
      </View>

      {count === 0 ? <Text style={styles.laneEmpty}>No patients.</Text> : null}
      {lane.arrivals.map((a) => <ArrivalRow key={a.id} arrival={a} now={now} />)}
      {lane.exams.map((e) => <ExamRow key={e.id} exam={e} followUp={followUpExams.has(e.id)} />)}
    </View>
  );
}

function ArrivalRow({ arrival, now }: { arrival: FlowArrival; now: Date }) {
  const desk = arrival as FlowArrival & Partial<DeskAppointment>;
  const state = desk.date ? deskState(desk as DeskAppointment, now) : null;
  return (
    <View style={styles.item}>
      <View style={styles.itemTop}>
        <Text style={styles.name} numberOfLines={1}>{arrival.patientName}</Text>
        <Text style={styles.side}>{formatTimeOfDay(arrival.time)}</Text>
      </View>
      <Text style={[styles.stage, state && { color: DESK_TONES[state.kind].fg }]} numberOfLines={2}>
        Follow-up · {state ? deskStateText(state) : "not checked in"}
      </Text>
    </View>
  );
}

function ExamRow({ exam, followUp }: { exam: FlowExam; followUp: boolean }) {
  const steps = progressSteps(exam);

  return (
    <View style={styles.item}>
      <View style={styles.itemTop}>
        <Text style={styles.name} numberOfLines={1}>{exam.patientName}</Text>
        {followUp ? <Text style={styles.followTag}>Follow-up</Text> : null}
      </View>
      <StepBar steps={steps} />
      <Text style={styles.stage} numberOfLines={1}>
        {stageLabel(exam)}
        {exam.carriedOver ? " · from an earlier day" : ""}
      </Text>
    </View>
  );
}

function StepBar({ steps }: { steps: { key: string; state: StepState }[] }) {
  return (
    <View style={styles.bar}>
      {steps.map((step) => (
        <View key={step.key} style={[styles.barSegment, { backgroundColor: STEP_COLORS[step.state] }]} />
      ))}
    </View>
  );
}

// ------------------------------------------------------------ appointments

type RenderRow = (appointment: ScheduleAppointment) => React.ReactNode;

function AppointmentsView({ mode, anchor, today, appointments, onMode, onAnchor, onOpenDay, onOpenToday, renderRow }: {
  mode: CalendarMode;
  anchor: string;
  today: string;
  appointments: ScheduleAppointment[];
  onMode: (mode: CalendarMode) => void;
  onAnchor: (day: string) => void;
  onOpenDay: (day: string) => void;
  /** Staff: today is worked on Arrivals, so link there instead of listing it twice. */
  onOpenToday?: () => void;
  /** Staff: appointments on other days show as action cards (Rebook, Cancel, ...). */
  renderRow?: RenderRow;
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
        anchor === today && onOpenToday
          ? <TodayHandoff count={byDay[today]?.length ?? 0} onOpen={onOpenToday} />
          : <DayList appointments={byDay[anchor] ?? []} renderRow={renderRow} />
      ) : mode === "week" ? (
        <WeekView anchor={anchor} today={today} byDay={byDay} onOpenDay={onOpenDay} onOpenToday={onOpenToday} renderRow={renderRow} />
      ) : (
        <MonthView year={year} month={month} today={today} byDay={byDay} onOpenDay={onOpenDay} />
      )}
    </View>
  );
}

function AppointmentRow({ appointment }: { appointment: ScheduleAppointment }) {
  const status = appointmentDisplayStatus(appointment.status, appointment.arrived || Boolean(appointment.atDesk));
  const muted = status === "Cancelled" || status === "No show";
  return (
    <View style={[styles.apptRow, muted && styles.faded]}>
      <Text style={styles.apptTime}>{formatTimeOfDay(appointment.time)}</Text>
      <Text style={styles.apptName} numberOfLines={1}>{appointment.patientName}</Text>
      <StatusPill status={status} />
    </View>
  );
}

function TodayHandoff({ count, onOpen }: { count: number; onOpen: () => void }) {
  const text = count === 0 ? "No appointments today." : `${count} appointment${count === 1 ? "" : "s"} today.`;
  return (
    <TouchableOpacity style={[styles.card, styles.handoff]} onPress={onOpen} accessibilityRole="button"
      accessibilityLabel={`${text} Open Arrivals`}>
      <Ionicons name="desktop-outline" size={18} color="#1d4ed8" />
      <View style={styles.handoffBody}>
        <Text style={styles.handoffTitle}>{text}</Text>
        <Text style={styles.handoffSub}>Today is managed on Arrivals.</Text>
      </View>
      <Text style={styles.handoffLink}>Open</Text>
      <Ionicons name="chevron-forward" size={16} color="#1d4ed8" />
    </TouchableOpacity>
  );
}

function DayList({ appointments, renderRow }: { appointments: ScheduleAppointment[]; renderRow?: RenderRow }) {
  if (appointments.length === 0) return <Empty text="No appointments." />;
  return (
    <View style={styles.card}>
      {appointments.map((a) => renderRow ? renderRow(a) : <AppointmentRow key={a.id} appointment={a} />)}
    </View>
  );
}

function WeekView({ anchor, today, byDay, onOpenDay, onOpenToday, renderRow }: {
  anchor: string;
  today: string;
  byDay: Record<string, ScheduleAppointment[]>;
  onOpenDay: (day: string) => void;
  onOpenToday?: () => void;
  renderRow?: RenderRow;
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
            {day === today && onOpenToday
              ? <TodayHandoff count={rows.length} onOpen={onOpenToday} />
              : <View style={styles.card}>{rows.map((a) => renderRow ? renderRow(a) : <AppointmentRow key={a.id} appointment={a} />)}</View>}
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

// ------------------------------------------------------------ front desk

const DESK_TONES: Record<DeskStateKind, { bg: string; fg: string; icon: IconName }> = {
  upcoming: { bg: "#eff6ff", fg: "#1d4ed8", icon: "time-outline" },
  missed: { bg: "#fffbeb", fg: "#b45309", icon: "alarm-outline" },
  overdue: { bg: "#fef2f2", fg: "#b91c1c", icon: "alert-circle-outline" },
  at_desk: { bg: "#f0fdfa", fg: "#0f766e", icon: "person-outline" },
  in_flow: { bg: "#eef2ff", fg: "#4338ca", icon: "medkit-outline" },
  completed: { bg: "#f0fdf4", fg: "#15803d", icon: "checkmark-done-outline" },
  no_show: { bg: "#fef2f2", fg: "#b91c1c", icon: "close-circle-outline" },
  cancelled: { bg: "#f1f5f9", fg: "#475569", icon: "ban-outline" },
};

const ACTION_LABELS: Record<DeskAction, { label: string; icon: IconName; tone: "primary" | "plain" | "danger" }> = {
  arrive: { label: "Arrived", icon: "checkmark-circle-outline", tone: "primary" },
  arrive_early: { label: "Arrived early", icon: "checkmark-circle-outline", tone: "primary" },
  arrive_late: { label: "Arrived late", icon: "checkmark-circle-outline", tone: "primary" },
  undo: { label: "Undo arrival", icon: "arrow-undo-outline", tone: "plain" },
  call: { label: "Call", icon: "call-outline", tone: "plain" },
  late: { label: "Late", icon: "hourglass-outline", tone: "plain" },
  rebook: { label: "Rebook", icon: "calendar-outline", tone: "plain" },
  rebook_new: { label: "Rebook", icon: "calendar-outline", tone: "plain" },
  cancel: { label: "Cancel", icon: "close-circle-outline", tone: "danger" },
  unreachable: { label: "Unreachable", icon: "call-outline", tone: "plain" },
};

function FrontDeskView({ rows, noShows, today, now, hospitalId, ready, onChanged }: {
  rows: ScheduleAppointment[] | null;
  noShows: ScheduleAppointment[];
  today: string;
  now: Date;
  hospitalId: string | null;
  ready: boolean;
  onChanged: () => void;
}) {
  const [query, setQuery] = useState("");
  const [found, setFound] = useState<ScheduleAppointment | null>(null);
  const [lookupNote, setLookupNote] = useState("");
  const [looking, setLooking] = useState(false);

  if (!rows) return <ActivityIndicator style={styles.spinner} color="#2563eb" />;

  const filtered = rows.filter((r) => matchesSearch(r, query));
  const recent = noShows.filter((r) => matchesSearch(r, query));
  const sections = deskSections(filtered, now);
  const code = followUpCodeQuery(query);

  const lookUp = async () => {
    if (!code || !hospitalId) return;
    setLooking(true);
    setLookupNote("");
    try {
      const appt = await fetchAppointmentByCode(hospitalId, code, { withContact: true });
      setFound(appt);
      if (!appt) setLookupNote(`No appointment with code ${code} in your hospital.`);
    } catch {
      setLookupNote("Couldn't search right now. Try again.");
    } finally {
      setLooking(false);
    }
  };

  const changed = () => {
    setFound(null);
    onChanged();
  };

  const groups: { key: string; title: string; kind: DeskStateKind; list: ScheduleAppointment[] }[] = [
    { key: "missed", title: "Missed", kind: "missed", list: sections.missed as ScheduleAppointment[] },
    { key: "desk", title: "Arrived · waiting for check-in", kind: "at_desk", list: sections.atDesk as ScheduleAppointment[] },
    { key: "upcoming", title: "Upcoming", kind: "upcoming", list: sections.upcoming as ScheduleAppointment[] },
    { key: "flow", title: "Checked in", kind: "in_flow", list: sections.inFlow as ScheduleAppointment[] },
    { key: "noshow", title: "No show", kind: "no_show", list: sections.noShow as ScheduleAppointment[] },
    { key: "closed", title: "Completed / cancelled", kind: "completed", list: sections.closed as ScheduleAppointment[] },
  ];

  return (
    <View>
      <View style={styles.todayRow}>
        <Text style={styles.todayLabel}>Today</Text>
        <Text style={styles.todayDate}>{formatDayLong(today)}</Text>
      </View>

      {!ready ? (
        <View style={styles.errorBanner}>
          <Ionicons name="information-circle-outline" size={16} color="#b45309" />
          <Text style={styles.errorText}>
            View only: front-desk actions appear after the database update is applied. Pull down to check again.
          </Text>
        </View>
      ) : null}

      <View style={styles.searchBox}>
        <Ionicons name="search" size={16} color="#94a3b8" />
        <TextInput
          style={styles.searchInput}
          value={query}
          onChangeText={(text) => { setQuery(text); setFound(null); setLookupNote(""); }}
          placeholder="Follow-up code or patient name"
          placeholderTextColor="#94a3b8"
          autoCapitalize="characters"
          autoCorrect={false}
          returnKeyType="search"
          onSubmitEditing={() => { if (filtered.length === 0) void lookUp(); }}
        />
        {query ? (
          <TouchableOpacity accessibilityLabel="Clear search" onPress={() => { setQuery(""); setFound(null); setLookupNote(""); }}>
            <Ionicons name="close-circle" size={18} color="#94a3b8" />
          </TouchableOpacity>
        ) : null}
      </View>

      <View style={styles.chips}>
        {groups.slice(0, 5).map((g) => (
          <View key={g.key} style={[styles.chip, { backgroundColor: DESK_TONES[g.kind].bg }]}>
            <Text style={[styles.chipText, { color: DESK_TONES[g.kind].fg }]}>{g.title.split(" ·")[0]} {g.list.length}</Text>
          </View>
        ))}
      </View>

      {query && filtered.length === 0 && recent.length === 0 ? (
        <View style={styles.card}>
          {found ? (
            <DeskCard appt={found} today={today} now={now} ready={ready} onChanged={changed} startOpen />
          ) : code ? (
            <TouchableOpacity style={styles.lookupButton} onPress={() => void lookUp()} disabled={looking}>
              {looking ? <ActivityIndicator color="#2563eb" /> : (
                <Text style={styles.lookupText}>Find {code} on any date</Text>
              )}
            </TouchableOpacity>
          ) : (
            <Empty text="No appointment today matches your search." />
          )}
          {lookupNote ? <Text style={styles.lookupNote}>{lookupNote}</Text> : null}
        </View>
      ) : null}

      {rows.length === 0 ? <Empty text="No follow-up appointments today." /> : null}

      {groups.map((g) => g.list.length === 0 ? null : (
        <View key={g.key}>
          <Text style={[styles.groupHeader, { color: DESK_TONES[g.kind].fg }]}>{g.title} · {g.list.length}</Text>
          <View style={styles.card}>
            {g.list.map((a) => <DeskCard key={a.id} appt={a} today={today} now={now} ready={ready} onChanged={onChanged} />)}
          </View>
        </View>
      ))}

      {recent.length > 0 ? (
        <View>
          <Text style={[styles.groupHeader, { color: DESK_TONES.no_show.fg }]}>
            No shows · last {NO_SHOW_DAYS} days · {recent.length}
          </Text>
          <View style={styles.card}>
            {recent.map((a) => <DeskCard key={a.id} appt={a} today={today} now={now} ready={ready} onChanged={onChanged} />)}
          </View>
        </View>
      ) : null}
    </View>
  );
}

function DeskCard({ appt, today, now, ready, onChanged, startOpen = false }: {
  appt: ScheduleAppointment;
  today: string;
  now: Date;
  ready: boolean;
  onChanged: () => void;
  startOpen?: boolean;
}) {
  const [open, setOpen] = useState(startOpen);
  const [busy, setBusy] = useState<DeskAction | null>(null);
  const [slot, setSlot] = useState<SlotMode | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const state = deskState(appt, now);
  const tone = DESK_TONES[state.kind];
  const stateText = deskStateText(state, appt);
  // Without the database update only calling is possible.
  const actions = deskActions(appt, today, now).filter((a) => ready || a === "call");

  const perform = async (action: DeskAction, work: () => Promise<void>) => {
    setBusy(action);
    try {
      await work();
      onChanged();
    } catch (err) {
      Alert.alert("Not saved", err instanceof Error ? err.message : "Please try again.");
    } finally {
      setBusy(null);
    }
  };

  const confirm = (title: string, message: string, action: DeskAction, work: () => Promise<void>) => {
    Alert.alert(title, message, [
      { text: "Back", style: "cancel" },
      { text: "Yes", onPress: () => void perform(action, work) },
    ]);
  };

  const press = (action: DeskAction) => {
    switch (action) {
      case "arrive":
      case "arrive_late":
        return perform(action, () => markArrived(appt.id));
      case "arrive_early":
        return confirm("Arrived early?", `${appt.patientName}'s appointment on ${formatDayLong(appt.date)} will move to today.`,
          action, () => markArrived(appt.id));
      case "undo":
        return confirm("Undo arrival?", `${appt.patientName} will no longer show as arrived.`, action, () => undoArrived(appt.id));
      case "unreachable":
        return perform(action, () => markUnreachable(appt.id));
      case "late":
        return setSlot("late");
      case "rebook":
        return setSlot("rebook");
      case "rebook_new":
        return setSlot("rebook_new");
      case "cancel":
        return setCancelling(true);
      case "call": {
        const number = String(appt.contactNumber ?? "").replace(/[^\d+]/g, "");
        if (!number) return;
        return Linking.openURL(`tel:${number}`).catch(() => Alert.alert("Can't call", "This device can't make phone calls."));
      }
    }
  };

  const submitSlot = async (date: string, time: string | null) => {
    if (slot === "late") {
      await markLate(appt.id, time ?? "");
    } else if (slot === "rebook") {
      await reschedule(appt.id, date, time);
    } else if (slot === "rebook_new") {
      const code = await rebookNoShow(appt.id, date, time);
      Alert.alert("Rebooked", `New appointment ${code ?? ""} on ${formatDayLong(date)}${time ? `, ${formatTimeOfDay(time)}` : ""}.`);
    }
    setSlot(null);
    onChanged();
  };

  const submitCancel = async (reason: CancelReason) => {
    await cancelAppointment(appt.id, reason);
    setCancelling(false);
    onChanged();
  };

  return (
    <View style={styles.deskCard}>
      <TouchableOpacity accessibilityRole="button" accessibilityLabel={`${appt.patientName}, ${stateText}`}
        onPress={() => setOpen((v) => !v)}>
        <View style={styles.itemTop}>
          <View style={[styles.deskIcon, { backgroundColor: tone.bg }]}>
            <Ionicons name={tone.icon} size={15} color={tone.fg} />
          </View>
          <Text style={styles.name} numberOfLines={1}>{appt.patientName}</Text>
          <Text style={styles.side}>
            {appt.date === today ? formatTimeOfDay(appt.time) : `${formatDayShort(appt.date)}${appt.time ? ` · ${formatTimeOfDay(appt.time)}` : ""}`}
          </Text>
        </View>
        <Text style={[styles.deskState, { color: tone.fg }]}>{stateText}</Text>
      </TouchableOpacity>

      {open ? (
        <View style={styles.details}>
          <Detail label="Follow-up code" value={appt.code ?? "—"} />
          <Detail label="Patient code" value={appt.patientCode ?? "—"} />
          {appt.date !== today ? <Detail label="Date" value={formatDayLong(appt.date)} /> : null}
          {appt.previousCode ? <Detail label="Rebooked from" value={appt.previousCode} /> : null}
          {appt.rebookedCode ? <Detail label="Rebooked as" value={appt.rebookedCode} /> : null}
          {appt.contactNumber ? <Detail label="Phone" value={appt.contactNumber} /> : null}
          {appt.missedAt && state.kind !== "no_show" ? <Detail label="Note" value="Was marked no show earlier today" /> : null}
          {state.kind === "in_flow" && appt.examStatus ? (
            <View style={styles.detailFlow}>
              <Text style={styles.detailLabel}>Patient flow</Text>
              <StepBar steps={progressSteps({ status: appt.examStatus, hasXrayRequest: false })} />
              <Text style={styles.stage}>{stageLabel({ status: appt.examStatus, disposition: null })}</Text>
            </View>
          ) : null}
        </View>
      ) : null}

      {actions.length > 0 ? (
        <View style={styles.actions}>
          {actions.map((action) => {
            const meta = ACTION_LABELS[action];
            return (
              <TouchableOpacity
                key={action}
                accessibilityRole="button"
                disabled={busy !== null}
                onPress={() => void press(action)}
                style={[
                  styles.actionButton,
                  meta.tone === "primary" && styles.actionPrimary,
                  meta.tone === "danger" && styles.actionDanger,
                  busy !== null && busy !== action && styles.faded,
                ]}
              >
                {busy === action ? (
                  <ActivityIndicator size="small" color={meta.tone === "primary" ? "#ffffff" : "#2563eb"} />
                ) : (
                  <>
                    <Ionicons name={meta.icon} size={14}
                      color={meta.tone === "primary" ? "#ffffff" : meta.tone === "danger" ? "#b91c1c" : "#0f172a"} />
                    <Text style={[
                      styles.actionText,
                      meta.tone === "primary" && styles.onBlue,
                      meta.tone === "danger" && styles.actionDangerText,
                    ]}>{meta.label}</Text>
                  </>
                )}
              </TouchableOpacity>
            );
          })}
        </View>
      ) : null}

      <SlotSheet mode={slot} appt={slot ? appt : null} today={today} now={now} onClose={() => setSlot(null)} onSubmit={submitSlot} />
      <CancelSheet appt={cancelling ? appt : null} onClose={() => setCancelling(false)} onSubmit={submitCancel} />
    </View>
  );
}

function Detail({ label, value }: { label: string; value: string }) {
  return (
    <View style={styles.detailRow}>
      <Text style={styles.detailLabel}>{label}</Text>
      <Text style={styles.detailValue} selectable>{value}</Text>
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
  handoff: { flexDirection: "row", alignItems: "center", gap: 10, paddingVertical: 14 },
  handoffBody: { flex: 1 },
  handoffTitle: { fontSize: 15, fontWeight: "600", color: "#0f172a" },
  handoffSub: { marginTop: 2, fontSize: 13, color: "#64748b" },
  handoffLink: { fontSize: 14, fontWeight: "600", color: "#1d4ed8" },

  todayRow: { flexDirection: "row", alignItems: "baseline", gap: 8, marginBottom: 14 },
  todayLabel: { fontSize: 16, fontWeight: "800", color: "#0f172a" },
  todayDate: { fontSize: 13, color: "#64748b" },

  lane: { backgroundColor: "#ffffff", borderRadius: 16, paddingHorizontal: 14, paddingVertical: 12, marginBottom: 12 },
  laneHeader: { flexDirection: "row", alignItems: "center", gap: 10 },
  laneIcon: { width: 30, height: 30, borderRadius: 9, alignItems: "center", justifyContent: "center" },
  laneTitle: { flex: 1, fontSize: 15, fontWeight: "800", color: "#0f172a" },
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

  laneMine: { borderWidth: 1.5, borderColor: "#93c5fd" },
  mineTag: { fontSize: 10, fontWeight: "800", color: "#1d4ed8", backgroundColor: "#dbeafe", borderRadius: 999, paddingHorizontal: 8, paddingVertical: 3 },
  followTag: { fontSize: 10, fontWeight: "800", color: "#6d28d9", backgroundColor: "#ede9fe", borderRadius: 999, paddingHorizontal: 7, paddingVertical: 2 },

  searchBox: {
    flexDirection: "row", alignItems: "center", gap: 8, backgroundColor: "#ffffff",
    borderRadius: 12, paddingHorizontal: 12, marginBottom: 10, borderWidth: 1, borderColor: "#e2e8f0",
  },
  searchInput: { flex: 1, paddingVertical: 10, fontSize: 14, color: "#0f172a" },
  chips: { flexDirection: "row", flexWrap: "wrap", gap: 6, marginBottom: 10 },
  chip: { borderRadius: 999, paddingHorizontal: 10, paddingVertical: 4 },
  chipText: { fontSize: 11, fontWeight: "800" },
  lookupButton: { paddingVertical: 14, alignItems: "center" },
  lookupText: { fontSize: 13, fontWeight: "800", color: "#2563eb" },
  lookupNote: { fontSize: 12, color: "#64748b", textAlign: "center", paddingBottom: 12 },

  deskCard: { paddingVertical: 12, borderBottomWidth: 1, borderBottomColor: "#f1f5f9" },
  deskIcon: { width: 26, height: 26, borderRadius: 8, alignItems: "center", justifyContent: "center" },
  deskState: { fontSize: 12, fontWeight: "700", marginTop: 6, marginLeft: 34 },
  details: { marginTop: 10, marginLeft: 34, gap: 6 },
  detailRow: { flexDirection: "row", justifyContent: "space-between", gap: 10 },
  detailLabel: { fontSize: 12, color: "#64748b" },
  detailValue: { flexShrink: 1, fontSize: 12, fontWeight: "700", color: "#0f172a", textAlign: "right" },
  detailFlow: { marginTop: 4 },
  actions: { flexDirection: "row", flexWrap: "wrap", gap: 6, marginTop: 10, marginLeft: 34 },
  actionButton: {
    flexDirection: "row", alignItems: "center", gap: 4, minHeight: 34, paddingHorizontal: 10,
    borderRadius: 10, backgroundColor: "#f1f5f9",
  },
  actionPrimary: { backgroundColor: "#0f766e" },
  actionDanger: { backgroundColor: "#fef2f2" },
  actionText: { fontSize: 12, fontWeight: "800", color: "#0f172a" },
  actionDangerText: { color: "#b91c1c" },
});
