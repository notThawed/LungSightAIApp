-- LungSight AI — mobile appointments (front desk)
--
-- Lets active Staff on the mobile app record what happens at the front desk
-- for their own hospital's follow-up appointments:
--
--   * Arrived            patient is at the hospital (full check-in with consent
--                        stays on the web and is unchanged)
--   * Undo arrived       until the web check-in is done
--   * Arrived late       a same-day Missed appointment goes back to active
--   * Call log           on_the_way (2-hour hold) / no_answer / not_coming
--   * Automatic Missed   2 hours after the appointment time (pg_cron, every
--                        10 minutes), unless arrived or on hold
--
-- Every rule is enforced here, so it holds for any client:
--   - RLS: only active Staff, only follow-ups of their own hospital.
--   - Column grants: the app can change only the front-desk columns.
--   - A validation trigger allows only the four changes the app makes and
--     fills in who / when itself. The app never sends a user id, hospital id
--     or timestamp that is trusted.
--   - Audit rows are written by trigger; an audit failure never undoes the
--     change and is raised as a WARNING (never silent).
-- The Streamlit app uses the service role and is not affected by the
-- validation trigger.
--
-- Depends on 20261025000000_create_audit_logs.sql (private schema, audit_logs)
-- and 20261122000000_mobile_hospital_scope.sql (current_staff_hospital_id).

begin;

-- ============================================================
-- 1. FRONT-DESK COLUMNS ON follow_ups
-- ============================================================

alter table public.follow_ups
    add column arrived_at         timestamptz,
    add column arrived_by         uuid references public.user_profiles(user_id),
    add column missed_at          timestamptz,
    add column missed_by          uuid references public.user_profiles(user_id), -- null = system
    add column missed_from_status text,         -- restored by "Arrived late"
    add column hold_until         timestamptz;  -- "On the way" hold

alter table public.follow_ups
    add constraint follow_ups_arrived_pair_check
        check ((arrived_at is null) = (arrived_by is null)),
    add constraint follow_ups_missed_from_status_check
        check (missed_from_status is null or missed_from_status in ('Scheduled', 'Rescheduled'));

-- ============================================================
-- 2. CALL LOG
-- ============================================================

create table public.follow_up_contact_attempts (
    contact_attempt_id uuid primary key default gen_random_uuid(),
    follow_up_id       uuid not null references public.follow_ups(follow_up_id) on delete cascade,
    hospital_id        uuid not null references public.hospitals(hospital_id),
    attempted_by       uuid not null references public.user_profiles(user_id),
    attempted_at       timestamptz not null default now(),
    outcome            text not null check (outcome in
        ('on_the_way', 'no_answer', 'not_coming', 'will_reschedule', 'declined', 'wrong_number'))
);

create index follow_up_contact_attempts_follow_up_idx
    on public.follow_up_contact_attempts (follow_up_id, attempted_at desc);

alter table public.follow_up_contact_attempts enable row level security;

-- ============================================================
-- 3. HELPERS
-- ============================================================

-- True when the signed-in user is an active Staff member.
create function private.is_active_staff()
returns boolean language sql stable security definer set search_path = '' as $$
    select exists (
        select 1
        from public.user_profiles up
        join public.roles r on r.role_id = up.role_id
        where up.user_id = (select auth.uid())
          and up.is_active
          and r.role_name = 'Staff'
    )
$$;

-- Appointment start in Manila time (untimed appointments start at midnight).
create function private.follow_up_starts_at(p_date date, p_time time)
returns timestamptz language sql stable set search_path = '' as $$
    select (p_date + coalesce(p_time, time '00:00')) at time zone 'Asia/Manila'
$$;

-- When an appointment becomes Missed: 2 hours after its time, or the end of
-- its day when it has no time.
create function private.follow_up_grace_deadline(p_date date, p_time time)
returns timestamptz language sql stable set search_path = '' as $$
    select case
        when p_time is null then (p_date + 1)::timestamp at time zone 'Asia/Manila'
        else ((p_date + p_time) at time zone 'Asia/Manila') + interval '2 hours'
    end
$$;

revoke all on function private.is_active_staff() from public, anon;
revoke all on function private.follow_up_starts_at(date, time) from public, anon;
revoke all on function private.follow_up_grace_deadline(date, time) from public, anon;
grant execute on function private.is_active_staff() to authenticated;
grant execute on function private.follow_up_starts_at(date, time) to authenticated;
grant execute on function private.follow_up_grace_deadline(date, time) to authenticated;

-- ============================================================
-- 4. RLS + GRANTS
-- ============================================================

-- follow_ups: the existing own-hospital SELECT policy stays. Add UPDATE for
-- active Staff of the same hospital, limited to the front-desk columns.
create policy follow_ups_update_staff_own_hospital on public.follow_ups
    for update to authenticated
    using (
        (select private.is_active_staff())
        and exists (
            select 1 from public.patients p
            where p.patient_id = follow_ups.patient_id
              and p.hospital_id = (select private.current_staff_hospital_id())
        )
    )
    with check (
        (select private.is_active_staff())
        and exists (
            select 1 from public.patients p
            where p.patient_id = follow_ups.patient_id
              and p.hospital_id = (select private.current_staff_hospital_id())
        )
    );

revoke update on public.follow_ups from anon, authenticated;
grant update (status, arrived_at, arrived_by, missed_at, missed_by,
              missed_from_status, hold_until, updated_at)
    on public.follow_ups to authenticated;

-- Call log: own hospital can read; active Staff can add rows for their own
-- hospital as themselves. Nobody in the app can change or delete a row.
create policy follow_up_contact_attempts_select_own_hospital
    on public.follow_up_contact_attempts
    for select to authenticated
    using (hospital_id = (select private.current_staff_hospital_id()));

create policy follow_up_contact_attempts_insert_staff
    on public.follow_up_contact_attempts
    for insert to authenticated
    with check (
        (select private.is_active_staff())
        and hospital_id = (select private.current_staff_hospital_id())
        and attempted_by = (select auth.uid())
    );

revoke all on public.follow_up_contact_attempts from anon, authenticated;
grant select, insert on public.follow_up_contact_attempts to authenticated;

-- ============================================================
-- 5. VALIDATION TRIGGERS (app users only)
-- ============================================================

-- follow_ups: recognises exactly four app changes and rebuilds the row from
-- the stored values, so client-sent who / when / status are never trusted.
--   arrive        arrived_at null -> set
--   undo arrive   arrived_at set  -> null
--   not coming    status          -> 'Missed'
--   on the way    hold_until      -> set
create function private.guard_follow_up_front_desk()
returns trigger language plpgsql set search_path = '' as $$
declare
    v_today        date;
    v_midnight     timestamptz;
    v_starts       timestamptz;
    v_active       boolean     := old.status in ('Scheduled', 'Rescheduled');
    v_open         boolean     := old.checked_in_at is null and old.follow_up_examination_id is null;
    v_want_arrive  boolean     := old.arrived_at is null and new.arrived_at is not null;
    v_want_undo    boolean     := old.arrived_at is not null and new.arrived_at is null;
    v_want_missed  boolean     := new.status = 'Missed' and old.status is distinct from 'Missed';
    v_want_hold    boolean     := new.hold_until is not null and new.hold_until is distinct from old.hold_until;
    v_result       public.follow_ups;
begin
    -- Server-side writers (Streamlit service role, cron, migrations) are
    -- trusted. Checked first: they are not granted the helpers used below.
    if current_user <> 'authenticated' then
        return new;
    end if;

    v_today    := (now() at time zone 'Asia/Manila')::date;
    v_midnight := (v_today + 1)::timestamp at time zone 'Asia/Manila';
    v_starts   := private.follow_up_starts_at(old.follow_up_date, old.follow_up_time);

    -- Start from the stored row; each action changes only its own fields.
    v_result := old;
    v_result.updated_at := now();

    if v_want_arrive then
        -- Arrive, or "Arrived late" for a same-day Missed appointment.
        if old.follow_up_date <> v_today then
            raise exception 'Only today''s appointments can be marked as arrived.';
        end if;
        if not v_open then
            raise exception 'This patient is already checked in.';
        end if;
        if old.status = 'Missed' then
            v_result.status := coalesce(old.missed_from_status, 'Scheduled');
        elsif not v_active then
            raise exception 'A % appointment cannot be marked as arrived.', lower(old.status);
        end if;
        v_result.arrived_at := now();
        v_result.arrived_by := (select auth.uid());
        v_result.hold_until := null;

    elsif v_want_undo then
        -- Undo, until the web check-in. A late arrival goes back to Missed.
        if not v_open then
            raise exception 'This patient is already checked in, so the arrival cannot be undone.';
        end if;
        if old.follow_up_date <> v_today then
            raise exception 'Only today''s arrivals can be undone.';
        end if;
        v_result.arrived_at := null;
        v_result.arrived_by := null;
        if old.missed_at is not null then
            v_result.status := 'Missed';
        end if;

    elsif v_want_missed or v_want_hold then
        -- Not coming / On the way: only for a late appointment that has not arrived.
        if not v_active or old.arrived_at is not null or not v_open then
            raise exception 'Only a late appointment that has not arrived can be updated this way.';
        end if;
        if now() < v_starts then
            raise exception 'This appointment is not late yet.';
        end if;
        if v_want_missed then
            v_result.status             := 'Missed';
            v_result.missed_from_status := old.status;
            v_result.missed_at          := now();
            v_result.missed_by          := (select auth.uid());
            v_result.hold_until         := null;
        else
            v_result.hold_until := least(now() + interval '2 hours', v_midnight);
        end if;

    else
        raise exception 'This change is not allowed from the mobile app.';
    end if;

    return v_result;
end;
$$;

create trigger follow_ups_front_desk_guard
    before update on public.follow_ups
    for each row execute function private.guard_follow_up_front_desk();

-- Call log rows: who / when / hospital come from the database, not the app.
create function private.fill_follow_up_contact_attempt()
returns trigger language plpgsql set search_path = '' as $$
begin
    if current_user <> 'authenticated' then
        return new;
    end if;

    new.attempted_by := (select auth.uid());
    new.attempted_at := now();
    -- Read through the caller's own RLS: another hospital's follow-up is invisible.
    select p.hospital_id into new.hospital_id
    from public.follow_ups f
    join public.patients p on p.patient_id = f.patient_id
    where f.follow_up_id = new.follow_up_id;

    if new.hospital_id is null then
        raise exception 'Appointment not found.';
    end if;
    return new;
end;
$$;

create trigger follow_up_contact_attempts_fill
    before insert on public.follow_up_contact_attempts
    for each row execute function private.fill_follow_up_contact_attempt();

-- ============================================================
-- 6. AUDIT (trigger-written; failures never undo the change)
-- ============================================================
-- Logs app actions (a signed-in user) and the automatic Missed job (which
-- sets lungsight.auto_missed). Streamlit changes are not logged here; the web
-- app records its own events.

create function private.audit_follow_up_front_desk()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
    v_actor    uuid    := (select auth.uid());
    v_system   boolean := coalesce(current_setting('lungsight.auto_missed', true), '') = 'on';
    v_event    text;
    v_meta     jsonb   := '{}'::jsonb;
    v_hospital uuid;
begin
    if v_actor is null and not v_system then
        return null;
    end if;

    if old.arrived_at is null and new.arrived_at is not null then
        v_event := 'follow_up.arrived';
        v_meta  := jsonb_build_object('late', old.status = 'Missed');
    elsif old.arrived_at is not null and new.arrived_at is null then
        v_event := 'follow_up.arrival_undone';
    elsif new.status = 'Missed' and old.status is distinct from 'Missed' then
        v_event := 'follow_up.missed';
        v_meta  := jsonb_build_object('source', case when v_system then 'auto' else 'staff' end);
    else
        return null; -- hold changes are covered by the call-log event
    end if;

    begin
        select p.hospital_id into v_hospital
        from public.patients p where p.patient_id = new.patient_id;

        insert into public.audit_logs
            (actor_user_id, hospital_id, event_type, target_type, target_id, outcome, metadata)
        values
            (case when v_system then null else v_actor end, v_hospital, v_event,
             'follow_up', new.follow_up_id::text, 'success', v_meta);
    exception when others then
        raise warning 'audit write failed for % on follow-up %: %', v_event, new.follow_up_id, sqlerrm;
    end;
    return null;
end;
$$;

create trigger follow_ups_front_desk_audit
    after update on public.follow_ups
    for each row execute function private.audit_follow_up_front_desk();

create function private.audit_follow_up_contact_attempt()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
    begin
        insert into public.audit_logs
            (actor_user_id, hospital_id, event_type, target_type, target_id, outcome, metadata)
        values
            (new.attempted_by, new.hospital_id, 'follow_up.contact_logged', 'follow_up',
             new.follow_up_id::text, 'success', jsonb_build_object('outcome', new.outcome));
    exception when others then
        raise warning 'audit write failed for follow_up.contact_logged on follow-up %: %',
            new.follow_up_id, sqlerrm;
    end;
    return null;
end;
$$;

create trigger follow_up_contact_attempts_audit
    after insert on public.follow_up_contact_attempts
    for each row execute function private.audit_follow_up_contact_attempt();

revoke all on function private.guard_follow_up_front_desk() from public, anon, authenticated;
revoke all on function private.fill_follow_up_contact_attempt() from public, anon, authenticated;
revoke all on function private.audit_follow_up_front_desk() from public, anon, authenticated;
revoke all on function private.audit_follow_up_contact_attempt() from public, anon, authenticated;

-- ============================================================
-- 7. APP ACTIONS (SECURITY INVOKER: run with the caller's own rights)
-- ============================================================
-- Thin wrappers so the app makes one call per action. RLS, the column grants
-- and the validation trigger above do the checking.

create function public.follow_up_mark_arrived(p_follow_up_id uuid)
returns void language plpgsql security invoker set search_path = '' as $$
begin
    update public.follow_ups set arrived_at = now() where follow_up_id = p_follow_up_id;
    if not found then
        raise exception 'Appointment not found, or you are not allowed to update it.';
    end if;
end;
$$;

create function public.follow_up_undo_arrived(p_follow_up_id uuid)
returns void language plpgsql security invoker set search_path = '' as $$
begin
    update public.follow_ups set arrived_at = null where follow_up_id = p_follow_up_id;
    if not found then
        raise exception 'Appointment not found, or you are not allowed to update it.';
    end if;
end;
$$;

-- Records a call and applies its effect in one transaction:
--   on_the_way -> 2-hour hold, not_coming -> Missed now, no_answer -> log only.
create function public.follow_up_log_call(p_follow_up_id uuid, p_outcome text)
returns void language plpgsql security invoker set search_path = '' as $$
begin
    if p_outcome not in ('on_the_way', 'no_answer', 'not_coming') then
        raise exception 'Unknown call outcome.';
    end if;

    insert into public.follow_up_contact_attempts (follow_up_id, hospital_id, attempted_by, outcome)
    values (p_follow_up_id, null, null, p_outcome);

    if p_outcome = 'on_the_way' then
        update public.follow_ups set hold_until = now() where follow_up_id = p_follow_up_id;
    elsif p_outcome = 'not_coming' then
        update public.follow_ups set status = 'Missed' where follow_up_id = p_follow_up_id;
    end if;
end;
$$;

revoke all on function public.follow_up_mark_arrived(uuid) from public, anon;
revoke all on function public.follow_up_undo_arrived(uuid) from public, anon;
revoke all on function public.follow_up_log_call(uuid, text) from public, anon;
grant execute on function public.follow_up_mark_arrived(uuid) to authenticated;
grant execute on function public.follow_up_undo_arrived(uuid) to authenticated;
grant execute on function public.follow_up_log_call(uuid, text) to authenticated;

-- ============================================================
-- 8. AUTOMATIC MISSED (pg_cron, every 10 minutes)
-- ============================================================
-- Marks active, not-arrived, not-checked-in appointments Missed once their
-- 2-hour grace has passed and any "On the way" hold has ended. Includes
-- appointments from earlier days (decided 2026-12-05).

create function private.mark_overdue_follow_ups_missed()
returns integer language plpgsql security definer set search_path = '' as $$
declare
    v_count integer;
begin
    -- Lets the audit trigger record these as system actions.
    perform set_config('lungsight.auto_missed', 'on', true);

    update public.follow_ups f
       set missed_from_status = f.status,
           status             = 'Missed',
           missed_at          = now(),
           missed_by          = null,
           hold_until         = null,
           updated_at         = now()
     where f.status in ('Scheduled', 'Rescheduled')
       and f.arrived_at is null
       and f.checked_in_at is null
       and f.follow_up_examination_id is null
       and (f.hold_until is null or f.hold_until <= now())
       and private.follow_up_grace_deadline(f.follow_up_date, f.follow_up_time) <= now();

    get diagnostics v_count = row_count;
    perform set_config('lungsight.auto_missed', 'off', true);
    return v_count;
end;
$$;

revoke all on function private.mark_overdue_follow_ups_missed() from public, anon, authenticated;

select cron.schedule(
    'lungsight-mark-missed-follow-ups',
    '*/10 * * * *',
    $$select private.mark_overdue_follow_ups_missed()$$
);

commit;
