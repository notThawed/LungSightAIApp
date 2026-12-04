// DB-layer tests for supabase/migrations/*_mobile_appointments.sql and
// *_mobile_appointment_actions.sql (phase 2).
//
// Runs the real audit-log migration and the real mobile-appointments migration
// inside PGlite (Postgres compiled to WASM), on top of a minimal stub of the
// Supabase pieces they depend on: the anon / authenticated / service_role
// roles, auth.uid(), pg_cron's cron.schedule, the verified columns of roles /
// hospitals / user_profiles / patients / follow_ups, and the own-hospital
// SELECT rules from 20261122000000_mobile_hospital_scope.sql.
//
// Appointment times are set relative to the real clock (now() cannot be
// faked). A "today" case is skipped when its appointment times would fall on
// another Manila day (only shortly after Manila midnight).
//
// Usage: PGLITE_MODULE=<path to @electric-sql/pglite/dist/index.js> node tests/db/mobile_appointments.mjs

import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const modulePath = process.env.PGLITE_MODULE;
if (!modulePath) {
  console.error("PGLITE_MODULE is not set");
  process.exit(2);
}
const { PGlite } = await import(pathToFileURL(modulePath).href);

const here = dirname(fileURLToPath(import.meta.url));
const migrationsDir = join(here, "..", "..", "supabase", "migrations");
const read = (suffix) => readFileSync(join(migrationsDir, readdirSync(migrationsDir).find((f) => f.endsWith(suffix))), "utf8");
const auditSql = read("_create_audit_logs.sql");
const appointmentsSql = read("_mobile_appointments.sql");
const actionsSql = read("_mobile_appointment_actions.sql");

const HOSP_A = "aaaaaaaa-0000-0000-0000-000000000001";
const HOSP_B = "bbbbbbbb-0000-0000-0000-000000000002";
const STAFF_A = "00000000-0000-0000-0000-0000000000da";
const STAFF_B = "00000000-0000-0000-0000-0000000000db";
const RAD_A = "00000000-0000-0000-0000-0000000000ca";
const INACTIVE_STAFF_A = "00000000-0000-0000-0000-0000000000ea";
const PAT_A = "cccccccc-0000-0000-0000-00000000000a";
const PAT_B = "cccccccc-0000-0000-0000-00000000000b";

const STUB = `
create role anon nologin;
create role authenticated nologin;
create role service_role nologin bypassrls;

create schema auth;
create function auth.uid() returns uuid language sql stable as $$
  select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
$$;
grant usage on schema auth to anon, authenticated, service_role;
grant execute on function auth.uid() to anon, authenticated, service_role;
grant usage on schema public to anon, authenticated, service_role;

create schema cron;
create table cron.job (jobname text primary key, schedule text, command text);
create function cron.schedule(p_name text, p_schedule text, p_command text) returns bigint language sql as $$
  insert into cron.job values (p_name, p_schedule, p_command)
  on conflict (jobname) do update set schedule = excluded.schedule, command = excluded.command;
  select 1::bigint
$$;

alter default privileges in schema public grant all on tables to anon, authenticated, service_role;

create table public.roles (role_id bigint primary key, role_name varchar);
create table public.hospitals (hospital_id uuid primary key);
create table public.user_profiles (
  user_id uuid primary key, role_id bigint references public.roles,
  hospital_id uuid references public.hospitals, is_active boolean
);
create table public.patients (patient_id uuid primary key, hospital_id uuid references public.hospitals,
  contact_number varchar, patient_code varchar);
create table public.follow_ups (
  follow_up_id uuid primary key default gen_random_uuid(),
  patient_id uuid not null references public.patients on delete cascade,
  follow_up_date date not null,
  follow_up_time time,
  status text not null check (status in ('Scheduled','Completed','Missed','Cancelled','Rescheduled')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  follow_up_examination_id uuid,
  follow_up_code varchar unique,
  checked_in_at timestamptz,
  checked_in_by uuid,
  source_examination_id uuid,
  previous_follow_up_id uuid references public.follow_ups,
  notes text,
  created_by uuid,
  completed_at timestamptz
);

-- Copy of the live public.allocate_lungsight_followup_code (not granted to app users).
create sequence public.lungsight_followup_code_seq;
create function public.allocate_lungsight_followup_code(p_patient_id uuid)
returns text language plpgsql security definer set search_path = '' as $fn$
declare v_patient_code text; v_normalized text; v_number bigint;
begin
    if p_patient_id is null then raise exception 'Patient ID is required'; end if;
    select p.patient_code into v_patient_code from public.patients as p where p.patient_id = p_patient_id;
    if v_patient_code is null or btrim(v_patient_code) = '' then
        raise exception 'Patient code not found for %', p_patient_id;
    end if;
    v_normalized := regexp_replace(v_patient_code, '^([A-Za-z]+)-([0-9]{4}-)', '\\1\\2');
    v_number := nextval('public.lungsight_followup_code_seq'::regclass);
    return 'FU' || v_normalized || lpad(v_number::text, greatest(3, length(v_number::text)), '0');
end;
$fn$;
revoke all on function public.allocate_lungsight_followup_code(uuid) from public, anon, authenticated;
alter table public.user_profiles enable row level security;
alter table public.roles enable row level security;

insert into public.roles values (1,'Superadmin'),(3,'Radiologist'),(4,'Radiologic Technologist'),(6,'Hospital Admin'),(7,'Staff');
insert into public.hospitals values ('${HOSP_A}'),('${HOSP_B}');
insert into public.user_profiles values
  ('${STAFF_A}',7,'${HOSP_A}',true),
  ('${STAFF_B}',7,'${HOSP_B}',true),
  ('${RAD_A}',3,'${HOSP_A}',true),
  ('${INACTIVE_STAFF_A}',7,'${HOSP_A}',false);
insert into public.patients values ('${PAT_A}','${HOSP_A}','09170000000','LSP-2026-001'),
  ('${PAT_B}','${HOSP_B}','09180000000','LSP-2026-002');
`;

// Copied from 20261122000000_mobile_hospital_scope.sql (the parts this feature uses).
const SCOPE = `
create function private.current_staff_hospital_id()
returns uuid language sql stable security definer set search_path = '' as $$
    select up.hospital_id from public.user_profiles up
    where up.user_id = (select auth.uid()) and up.is_active
$$;
revoke all on function private.current_staff_hospital_id() from public, anon;
grant execute on function private.current_staff_hospital_id() to authenticated;
alter table public.patients enable row level security;
alter table public.follow_ups enable row level security;
create policy patients_select_own_hospital on public.patients for select to authenticated
    using (hospital_id = (select private.current_staff_hospital_id()));
create policy follow_ups_select_own_hospital on public.follow_ups for select to authenticated
    using (exists (select 1 from public.patients p where p.patient_id = follow_ups.patient_id
                   and p.hospital_id = (select private.current_staff_hospital_id())));
`;

const db = new PGlite();
let failures = 0;
let passes = 0;
let skipped = 0;

function check(name, ok, detail = "") {
  if (ok) {
    passes++;
    console.log(`PASS  ${name}`);
  } else {
    failures++;
    console.log(`FAIL  ${name} ${detail}`);
  }
}

async function as(role, sub, sql, params = []) {
  await db.exec("reset role");
  await db.query("select set_config('request.jwt.claim.sub', $1, false)", [sub ?? ""]);
  if (role) await db.exec(`set role ${role}`);
  try {
    return { rows: (await db.query(sql, params)).rows };
  } catch (e) {
    return { error: e };
  } finally {
    await db.exec("reset role");
    await db.query("select set_config('request.jwt.claim.sub', '', false)");
  }
}

async function expectError(name, role, sub, sql, pattern) {
  const r = await as(role, sub, sql);
  const ok = r.error && (pattern instanceof RegExp ? pattern.test(r.error.message) : r.error.code === pattern);
  check(name, ok, `got ${r.error ? `${r.error.code} ${r.error.message}` : "no error"}`);
}

async function row(id) {
  return (await as(null, "", "select * from public.follow_ups where follow_up_id = $1", [id])).rows[0];
}

async function audits(event, id) {
  return (await as(null, "", "select * from public.audit_logs where event_type = $1 and target_id = $2", [event, id])).rows;
}

// Manila calendar date and time of (now + minutes).
function manila(minutesFromNow) {
  const iso = new Date(Date.now() + minutesFromNow * 60000 + 8 * 3600000).toISOString();
  return { date: iso.slice(0, 10), time: iso.slice(11, 19) };
}

let seq = 0;
async function appointment({ minutes, status = "Scheduled", patient = PAT_A, date, time, extra = "" }) {
  const when = manila(minutes ?? 0);
  const id = `dddddddd-0000-0000-0000-${String(++seq).padStart(12, "0")}`;
  await db.query(
    `insert into public.follow_ups (follow_up_id, patient_id, follow_up_date, follow_up_time, status, follow_up_code)
     values ($1, $2, $3, $4, $5, $6)`,
    [id, patient, date ?? when.date, time === undefined ? when.time : time, status, `FU-T-${seq}`],
  );
  if (extra) await db.query(`update public.follow_ups set ${extra} where follow_up_id = $1`, [id]);
  return id;
}

// Runs fn only when every given offset (minutes from now) is still today in Manila.
function sameDay(name, offsets, fn) {
  const today = manila(0).date;
  if (offsets.every((m) => manila(m).date === today)) return fn();
  skipped++;
  console.log(`SKIP  ${name} (would cross Manila midnight)`);
}

await db.exec(STUB);
await db.exec(auditSql);
await db.exec(SCOPE);
await db.exec(appointmentsSql);
await db.exec(actionsSql);
check("migrations apply cleanly", true);
check("cron job is registered every 10 minutes",
  (await as(null, "", "select schedule from cron.job where jobname = 'lungsight-mark-missed-follow-ups'")).rows[0]?.schedule === "*/10 * * * *");

// ---------------------------------------------------------------- arrive
await sameDay("arrive", [-30], async () => {
  const id = await appointment({ minutes: -30 });
  const r = await as("authenticated", STAFF_A, "select public.follow_up_mark_arrived($1)", [id]);
  const after = await row(id);
  check("staff can mark today's appointment arrived", !r.error, r.error?.message);
  check("arrived_by is the signed-in user (set by the database)", after.arrived_by === STAFF_A);
  check("arrived_at is set by the database", after.arrived_at instanceof Date);
  check("status stays Scheduled", after.status === "Scheduled");
  const a = await audits("follow_up.arrived", id);
  check("arrival is audited with the actor and hospital",
    a.length === 1 && a[0].actor_user_id === STAFF_A && a[0].hospital_id === HOSP_A && a[0].metadata.late === false);

  await expectError("arriving twice is rejected", "authenticated", STAFF_A,
    `update public.follow_ups set arrived_at = now() - interval '1 day' where follow_up_id = '${id}'`, /not allowed/);

  const u = await as("authenticated", STAFF_A, "select public.follow_up_undo_arrived($1)", [id]);
  const undone = await row(id);
  check("staff can undo an arrival", !u.error && undone.arrived_at === null && undone.arrived_by === null, u.error?.message);
  check("undo is audited", (await audits("follow_up.arrival_undone", id)).length === 1);
});

await sameDay("client values are not trusted", [-10], async () => {
  const id = await appointment({ minutes: -10 });
  const r = await as("authenticated", STAFF_A,
    `update public.follow_ups set arrived_at = '2020-01-01', arrived_by = '${RAD_A}', status = 'Completed'
     where follow_up_id = '${id}'`);
  const after = await row(id);
  check("a direct update with fake who/when/status is rewritten", !r.error
    && after.arrived_by === STAFF_A && after.arrived_at.getUTCFullYear() > 2020 && after.status === "Scheduled",
  r.error?.message);
});

{
  const past = await appointment({ minutes: 0, date: manila(-48 * 60).date, time: "09:00:00" });
  await expectError("an earlier day's appointment cannot be marked arrived", "authenticated", STAFF_A,
    `select public.follow_up_mark_arrived('${past}')`, /Only today/);
  const cancelled = await appointment({ minutes: -5, status: "Cancelled" });
  await sameDay("cancelled", [-5], () => expectError("a cancelled appointment cannot be marked arrived", "authenticated", STAFF_A,
    `select public.follow_up_mark_arrived('${cancelled}')`, /cancelled appointment cannot/));
  const checkedIn = await appointment({ minutes: -5, extra: "checked_in_at = now()" });
  await sameDay("checked in", [-5], () => expectError("an already checked-in appointment cannot be marked arrived", "authenticated", STAFF_A,
    `select public.follow_up_mark_arrived('${checkedIn}')`, /already checked in/));
}

// ---------------------------------------------------------------- isolation
{
  const otherHospital = await appointment({ minutes: -20, patient: PAT_B });
  await expectError("staff cannot update another hospital's appointment", "authenticated", STAFF_A,
    `select public.follow_up_mark_arrived('${otherHospital}')`, /not found/);
  check("...and it is unchanged", (await row(otherHospital)).arrived_at === null);

  const mine = await appointment({ minutes: -20 });
  await expectError("a radiologist cannot mark arrivals", "authenticated", RAD_A,
    `select public.follow_up_mark_arrived('${mine}')`, /not found/);
  await expectError("an inactive staff member cannot mark arrivals", "authenticated", INACTIVE_STAFF_A,
    `select public.follow_up_mark_arrived('${mine}')`, /not found/);
  await expectError("anon cannot call the actions", "anon", "",
    `select public.follow_up_mark_arrived('${mine}')`, "42501");
  await expectError("staff cannot move an appointment into the past", "authenticated", STAFF_A,
    `update public.follow_ups set follow_up_date = follow_up_date - 3 where follow_up_id = '${mine}'`, /today or a later date/);
  await expectError("staff cannot change other columns (e.g. the patient)", "authenticated", STAFF_A,
    `update public.follow_ups set patient_id = '${PAT_B}' where follow_up_id = '${mine}'`, "42501");
  // RLS has no DELETE policy, so a delete silently matches 0 rows.
  const del = await as("authenticated", STAFF_A, `delete from public.follow_ups where follow_up_id = '${mine}'`);
  check("staff cannot delete appointments", !del.error && Boolean(await row(mine)), del.error?.message);
}

// ---------------------------------------------------------------- calls
await sameDay("calls", [-20, -15], async () => {
  const late = await appointment({ minutes: -20 });
  const r = await as("authenticated", STAFF_A, "select public.follow_up_log_call($1, 'on_the_way')", [late]);
  const held = await row(late);
  check("'on the way' sets a hold", !r.error && held.hold_until instanceof Date, r.error?.message);
  const holdMinutes = (held.hold_until.getTime() - Date.now()) / 60000;
  check("hold is 2 hours (or until midnight)", holdMinutes <= 121 && holdMinutes > 0);
  const log = (await as(null, "", "select * from public.follow_up_contact_attempts where follow_up_id = $1", [late])).rows;
  check("call is logged with database-set user and hospital",
    log.length === 1 && log[0].attempted_by === STAFF_A && log[0].hospital_id === HOSP_A && log[0].outcome === "on_the_way");
  check("call is audited", (await audits("follow_up.contact_logged", late)).length === 1);

  const noAnswer = await appointment({ minutes: -15 });
  await as("authenticated", STAFF_A, "select public.follow_up_log_call($1, 'no_answer')", [noAnswer]);
  const na = await row(noAnswer);
  check("'no answer' only logs", na.status === "Scheduled" && na.hold_until === null);

  const notComing = await appointment({ minutes: -15 });
  const nc = await as("authenticated", STAFF_A, "select public.follow_up_log_call($1, 'not_coming')", [notComing]);
  const missed = await row(notComing);
  check("'not coming' marks Missed now", !nc.error && missed.status === "Missed"
    && missed.missed_by === STAFF_A && missed.missed_from_status === "Scheduled", nc.error?.message);
  check("staff-marked Missed is audited as staff",
    (await audits("follow_up.missed", notComing))[0]?.metadata?.source === "staff");

  const upcoming = await appointment({ minutes: 60 });
  await expectError("an appointment that is not late yet cannot be put on hold", "authenticated", STAFF_A,
    `select public.follow_up_log_call('${upcoming}', 'on_the_way')`, /not late yet/);
  check("...and the failed call is not logged",
    (await as(null, "", "select count(*)::int n from public.follow_up_contact_attempts where follow_up_id = $1", [upcoming])).rows[0].n === 0);

  await expectError("unknown outcomes are rejected", "authenticated", STAFF_A,
    `select public.follow_up_log_call('${late}', 'declined')`, /Unknown call outcome/);
  const otherHospital = await appointment({ minutes: -30, patient: PAT_B });
  await expectError("staff cannot log a call for another hospital", "authenticated", STAFF_A,
    `select public.follow_up_log_call('${otherHospital}', 'no_answer')`, /not found/);
  await expectError("a radiologist cannot log calls", "authenticated", RAD_A,
    `select public.follow_up_log_call('${late}', 'no_answer')`, "42501");
  await expectError("staff cannot edit call log rows", "authenticated", STAFF_A,
    `update public.follow_up_contact_attempts set outcome = 'declined'`, "42501");
});

// ---------------------------------------------------------------- automatic missed
{
  const overdue = await appointment({ minutes: -130 });
  const inGrace = await appointment({ minutes: -100 });
  const heldOverdue = await appointment({ minutes: -150, extra: "hold_until = now() + interval '30 minutes'" });
  const heldEnded = await appointment({ minutes: -150, extra: "hold_until = now() - interval '1 minute'" });
  const arrived = await appointment({ minutes: -200, extra: `arrived_at = now(), arrived_by = '${STAFF_A}'` });
  const checkedIn = await appointment({ minutes: -200, extra: "checked_in_at = now()" });
  const oldRescheduled = await appointment({ minutes: 0, date: manila(-5 * 24 * 60).date, time: "08:00:00", status: "Rescheduled" });
  const untimedToday = await appointment({ minutes: 0, time: null });
  const untimedYesterday = await appointment({ minutes: 0, date: manila(-24 * 60 - 60).date, time: null });
  const completed = await appointment({ minutes: -300, status: "Completed" });

  const run = await as(null, "", "select private.mark_overdue_follow_ups_missed() as n");
  check("job runs", !run.error, run.error?.message);

  const status = async (id) => (await row(id)).status;
  check("overdue (2h+) becomes Missed", (await status(overdue)) === "Missed");
  check("Missed by the system has no actor", (await row(overdue)).missed_by === null);
  check("system Missed is audited as auto",
    (await audits("follow_up.missed", overdue))[0]?.metadata?.source === "auto"
    && (await audits("follow_up.missed", overdue))[0]?.actor_user_id === null);
  check("within the 2h grace stays Scheduled", (await status(inGrace)) === "Scheduled");
  check("an active 'on the way' hold is respected", (await status(heldOverdue)) === "Scheduled");
  check("an ended hold no longer protects it", (await status(heldEnded)) === "Missed");
  check("arrived patients are never auto-missed", (await status(arrived)) === "Scheduled");
  check("checked-in patients are never auto-missed", (await status(checkedIn)) === "Scheduled");
  check("old appointments are included", (await status(oldRescheduled)) === "Missed"
    && (await row(oldRescheduled)).missed_from_status === "Rescheduled");
  check("untimed appointment stays until the end of its day", (await status(untimedToday)) === "Scheduled");
  check("untimed appointment from yesterday becomes Missed", (await status(untimedYesterday)) === "Missed");
  check("completed appointments are untouched", (await status(completed)) === "Completed");
  check("the audit flag does not leak after the job",
    (await as(null, "", "select coalesce(current_setting('lungsight.auto_missed', true), '') as v")).rows[0].v !== "on");
  await expectError("the app cannot run the job", "authenticated", STAFF_A,
    "select private.mark_overdue_follow_ups_missed()", "42501");

  // ------------------------------------------------------------ arrived late
  await sameDay("arrived late", [-20], async () => {
    // Same-day appointment already marked Missed (as the job would after 2 h).
    const lateToday = await appointment({ minutes: -20, status: "Missed",
      extra: "missed_from_status = 'Rescheduled', missed_at = now()" });
    const r = await as("authenticated", STAFF_A, "select public.follow_up_mark_arrived($1)", [lateToday]);
    const after = await row(lateToday);
    check("'Arrived late' restores the previous status", !r.error && after.status === "Rescheduled"
      && after.arrived_by === STAFF_A && after.missed_at instanceof Date, r.error?.message);
    check("late arrival is audited as late", (await audits("follow_up.arrived", lateToday))[0]?.metadata?.late === true);
    const u = await as("authenticated", STAFF_A, "select public.follow_up_undo_arrived($1)", [lateToday]);
    check("undoing a late arrival goes back to Missed", !u.error && (await status(lateToday)) === "Missed", u.error?.message);
  });
  await expectError("a Missed appointment from an earlier day cannot be marked arrived", "authenticated", STAFF_A,
    `select public.follow_up_mark_arrived('${oldRescheduled}')`, /Only today/);
}

// ================================================================ PHASE 2
const tomorrow = manila(24 * 60).date;
const attempts = async (id) =>
  (await as(null, "", "select outcome from public.follow_up_contact_attempts where follow_up_id = $1 order by attempted_at", [id])).rows;

// ---------------------------------------------------------------- arrived early
{
  const future = await appointment({ minutes: 0, date: manila(48 * 60).date, time: "09:00:00" });
  const r = await as("authenticated", STAFF_A, "select public.follow_up_mark_arrived($1)", [future]);
  const after = await row(future);
  check("a future appointment can be marked 'arrived early'", !r.error, r.error?.message);
  check("...it moves to today and is arrived", after.follow_up_date.toISOString().slice(0, 10) === manila(0).date
    && after.arrived_by === STAFF_A);
  check("early arrival is audited as early", (await audits("follow_up.arrived", future))[0]?.metadata?.early === true);
}

// ---------------------------------------------------------------- rebook (same code)
{
  const id = await appointment({ minutes: 0, date: tomorrow, time: "09:00:00" });
  const r = await as("authenticated", STAFF_A, `select public.follow_up_reschedule($1, $2, '14:30')`, [id, manila(3 * 24 * 60).date]);
  const after = await row(id);
  check("staff can move an appointment to another day", !r.error, r.error?.message);
  check("...same code, new date/time, status Rescheduled", after.follow_up_code === `FU-T-${seq}`
    && after.follow_up_date.toISOString().slice(0, 10) === manila(3 * 24 * 60).date
    && after.follow_up_time === "14:30:00" && after.status === "Rescheduled");
  check("move is audited as rescheduled", (await audits("follow_up.rescheduled", id)).length === 1);

  await expectError("moving into the past is rejected", "authenticated", STAFF_A,
    `select public.follow_up_reschedule('${id}', '${manila(-24 * 60).date}', '09:00')`, /today or a later date/);
  const other = await appointment({ minutes: 0, date: tomorrow, time: "09:00:00", patient: PAT_B });
  await expectError("staff cannot move another hospital's appointment", "authenticated", STAFF_A,
    `select public.follow_up_reschedule('${other}', '${tomorrow}', '10:00')`, /not found/);
  await expectError("a radiologist cannot move appointments", "authenticated", RAD_A,
    `select public.follow_up_reschedule('${id}', '${tomorrow}', '10:00')`, /not found/);
  const missed = await appointment({ minutes: 0, date: manila(-24 * 60).date, time: "09:00:00", status: "Missed" });
  await expectError("a No show cannot be moved (it is rebooked instead)", "authenticated", STAFF_A,
    `select public.follow_up_reschedule('${missed}', '${tomorrow}', '10:00')`, /Only an active appointment/);
}

await sameDay("move today", [-30, 60], async () => {
  const arrived = await appointment({ minutes: -30, extra: `arrived_at = now(), arrived_by = '${STAFF_A}'` });
  await expectError("an arrived appointment cannot be moved", "authenticated", STAFF_A,
    `select public.follow_up_reschedule('${arrived}', '${tomorrow}', '10:00')`, /has not arrived/);
});

// ---------------------------------------------------------------- late (patient called)
await sameDay("late", [-30, 45, -60], async () => {
  const id = await appointment({ minutes: -30 });
  const newTime = manila(45).time.slice(0, 5);
  const r = await as("authenticated", STAFF_A, `select public.follow_up_late($1, $2)`, [id, newTime]);
  const after = await row(id);
  check("'Late' moves the time later today", !r.error && after.follow_up_time === `${newTime}:00`
    && after.status === "Scheduled", r.error?.message);
  check("...logs the call as on the way", (await attempts(id)).map((a) => a.outcome).join() === "on_the_way");
  check("...is audited as a time change", (await audits("follow_up.time_changed", id)).length === 1);

  const before = await appointment({ minutes: -30 });
  await expectError("'Late' with a time that has passed is rejected", "authenticated", STAFF_A,
    `select public.follow_up_late('${before}', '${manila(-60).time.slice(0, 5)}')`, /later today/);
  check("...and its call is not logged (all or nothing)", (await attempts(before)).length === 0);

  const overdueLate = await appointment({ minutes: -125 });
  await as("authenticated", STAFF_A, `select public.follow_up_late($1, $2)`, [overdueLate, newTime]);
  await as(null, "", "select private.mark_overdue_follow_ups_missed()");
  check("after 'Late' the 2-hour grace counts from the new time", (await row(overdueLate)).status === "Scheduled");
});

// ---------------------------------------------------------------- cancel
{
  const id = await appointment({ minutes: 0, date: tomorrow, time: "09:00:00" });
  await expectError("cancelling needs a reason", "authenticated", STAFF_A,
    `select public.follow_up_cancel('${id}', null)`, /Choose a reason/);
  await expectError("an unknown reason is rejected", "authenticated", STAFF_A,
    `select public.follow_up_cancel('${id}', 'bored')`, /Choose a reason/);
  const r = await as("authenticated", STAFF_A, `select public.follow_up_cancel($1, 'seen_earlier')`, [id]);
  const after = await row(id);
  check("staff can cancel with a reason", !r.error && after.status === "Cancelled"
    && after.cancel_reason === "seen_earlier" && after.cancelled_by === STAFF_A
    && after.cancelled_at instanceof Date, r.error?.message);
  check("cancel is audited with the reason", (await audits("follow_up.cancelled", id))[0]?.metadata?.reason === "seen_earlier");
  const fake = await as("authenticated", STAFF_A,
    `update public.follow_ups set status = 'Cancelled', cancel_reason = 'other', cancelled_by = '${RAD_A}', cancelled_at = '2020-01-01'
     where follow_up_id = '${await appointment({ minutes: 0, date: tomorrow, time: "10:00:00" })}' returning cancelled_by, cancelled_at`);
  check("a direct cancel with fake who/when is rewritten", !fake.error && fake.rows[0]?.cancelled_by === STAFF_A
    && fake.rows[0]?.cancelled_at.getUTCFullYear() > 2020, fake.error?.message);

  const checkedIn = await appointment({ minutes: 0, date: tomorrow, time: "11:00:00", extra: "checked_in_at = now()" });
  await expectError("a checked-in appointment cannot be cancelled", "authenticated", STAFF_A,
    `select public.follow_up_cancel('${checkedIn}', 'other')`, /not checked in/);
  const missed = await appointment({ minutes: 0, date: manila(-24 * 60).date, time: "09:00:00", status: "Missed" });
  await expectError("a No show cannot be cancelled", "authenticated", STAFF_A,
    `select public.follow_up_cancel('${missed}', 'other')`, /Only an active/);
}
await sameDay("cancel arrived", [-10], async () => {
  const arrived = await appointment({ minutes: -10, extra: `arrived_at = now(), arrived_by = '${STAFF_A}'` });
  await expectError("an arrived appointment must be undone before cancelling", "authenticated", STAFF_A,
    `select public.follow_up_cancel('${arrived}', 'other')`, /Undo the arrival/);
});

// ---------------------------------------------------------------- rebook a No show (new code)
{
  const SOURCE = "eeeeeeee-0000-0000-0000-000000000001";
  const noShow = await appointment({ minutes: 0, date: manila(-24 * 60).date, time: "09:00:00", status: "Missed",
    extra: `source_examination_id = '${SOURCE}', missed_from_status = 'Scheduled', missed_at = now()` });
  const r = await as("authenticated", STAFF_A, `select public.follow_up_rebook($1, $2, '10:00') as code`, [noShow, tomorrow]);
  const code = r.rows?.[0]?.code;
  check("staff can rebook a No show", !r.error && /^FULSP2026-001\d{3}$/.test(code ?? ""), r.error?.message ?? code);
  const created = (await as(null, "", "select * from public.follow_ups where follow_up_code = $1", [code])).rows[0];
  check("...as a new appointment linked to the No show", created && created.previous_follow_up_id === noShow
    && created.patient_id === PAT_A && created.source_examination_id === SOURCE
    && created.status === "Scheduled" && created.created_by === STAFF_A
    && created.follow_up_date.toISOString().slice(0, 10) === tomorrow && created.follow_up_time === "10:00:00");
  check("...and the No show stays Missed", (await row(noShow)).status === "Missed");
  check("rebook is audited", (await audits("follow_up.rebooked", created?.follow_up_id))[0]?.metadata?.previous_follow_up_id === noShow);

  await expectError("a No show cannot be rebooked twice", "authenticated", STAFF_A,
    `select public.follow_up_rebook('${noShow}', '${tomorrow}', '11:00')`, /already been rebooked/);
  await as(null, "", "update public.follow_ups set status = 'Cancelled' where follow_up_id = $1", [created.follow_up_id]);
  const again = await as("authenticated", STAFF_A, `select public.follow_up_rebook($1, $2, '11:00') as code`, [noShow, tomorrow]);
  check("...unless the rebooked appointment was cancelled", !again.error, again.error?.message);

  const active = await appointment({ minutes: 0, date: tomorrow, time: "09:00:00" });
  await expectError("only a No show can be rebooked with a new code", "authenticated", STAFF_A,
    `select public.follow_up_rebook('${active}', '${tomorrow}', '11:00')`, /Only a no-show/);
  const noShow2 = await appointment({ minutes: 0, date: manila(-24 * 60).date, time: "09:00:00", status: "Missed" });
  await expectError("rebooking into the past is rejected", "authenticated", STAFF_A,
    `select public.follow_up_rebook('${noShow2}', '${manila(-24 * 60).date}', '11:00')`, /today or a later date/);
  const otherNoShow = await appointment({ minutes: 0, date: manila(-24 * 60).date, time: "09:00:00", status: "Missed", patient: PAT_B });
  await expectError("staff cannot rebook another hospital's No show", "authenticated", STAFF_A,
    `select public.follow_up_rebook('${otherNoShow}', '${tomorrow}', '11:00')`, /not found/);
  await expectError("a radiologist cannot rebook", "authenticated", RAD_A,
    `select public.follow_up_rebook('${noShow2}', '${tomorrow}', '11:00')`, /Only Staff/);
  await expectError("anon cannot rebook", "anon", "",
    `select public.follow_up_rebook('${noShow2}', '${tomorrow}', '11:00')`, "42501");
  await expectError("the app cannot insert an appointment for any patient", "authenticated", STAFF_A,
    `insert into public.follow_ups (patient_id, follow_up_date, status) values ('${PAT_A}', '${tomorrow}', 'Scheduled')`, "42501");
  await expectError("the app cannot choose the code", "authenticated", STAFF_A,
    `insert into public.follow_ups (previous_follow_up_id, follow_up_date, follow_up_code) values ('${noShow2}', '${tomorrow}', 'FUFAKE')`, "42501");
  await expectError("the app cannot create a new (unlinked) appointment", "authenticated", STAFF_A,
    `insert into public.follow_ups (follow_up_date) values ('${tomorrow}')`, /booked by the physician/);
  await expectError("the app cannot call the code allocator", "authenticated", STAFF_A,
    `select public.allocate_lungsight_followup_code('${PAT_A}')`, "42501");

  const web = await as("service_role", "",
    `insert into public.follow_ups (patient_id, follow_up_date, status, follow_up_code) values ('${PAT_A}', '${tomorrow}', 'Scheduled', 'FU-WEB-1') returning follow_up_id`);
  check("the web app (service role) still creates appointments as before", !web.error && web.rows[0]?.follow_up_id, web.error?.message);
}

// ---------------------------------------------------------------- server side unaffected
{
  const id = await appointment({ minutes: -20 });
  const r = await as("service_role", "", `update public.follow_ups set status = 'Completed', checked_in_at = now() where follow_up_id = '${id}'`);
  check("service role (web app) updates are not blocked by the app rules", !r.error && (await row(id)).status === "Completed", r.error?.message);
  check("web updates are not audited by this trigger", (await audits("follow_up.missed", id)).length === 0);
}

// ---------------------------------------------------------------- audit failure is not fatal
await sameDay("audit failure", [-25], async () => {
  const id = await appointment({ minutes: -25 });
  await db.exec("alter table public.audit_logs add constraint test_block_audit check (false) not valid");
  const r = await as("authenticated", STAFF_A, "select public.follow_up_mark_arrived($1)", [id]);
  check("an audit write failure does not undo the arrival", !r.error && (await row(id)).arrived_by === STAFF_A, r.error?.message);
  await db.exec("alter table public.audit_logs drop constraint test_block_audit");
});

console.log(`\n${passes} passed, ${failures} failed, ${skipped} skipped`);
process.exit(failures ? 1 : 0);
