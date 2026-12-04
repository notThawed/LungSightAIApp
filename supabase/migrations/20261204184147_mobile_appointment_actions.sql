-- LungSight AI — mobile appointments, phase 2 (front-desk actions)
--
-- Adds to 20261204165332_mobile_appointments.sql, for active Staff of the
-- patient's own hospital:
--
--   * Rebook (same code)    an active appointment moves to another date/time
--                           (today or later); a new date makes it Rescheduled,
--                           as on the web
--   * Late                  the patient called: same appointment, a later time
--                           today (the 2-hour grace counts from the new time)
--   * Arrived early         a future appointment moves to today and is arrived
--   * Cancel                with a reason; only before arrival / check-in
--   * Rebook (new code)     a No show (status Missed) gets a new appointment,
--                           linked to it, with a code from
--                           public.allocate_lungsight_followup_code
--   * Unreachable           the existing 'no_answer' call outcome
--
-- Same rules as phase 1: RLS + column grants + validation triggers; the app
-- sends only ids, dates, times and choices; who / when / hospital / code come
-- from the database. Audit rows are trigger-written and never undo a change.
-- The Streamlit app (service role) is not affected by the validation triggers.

begin;

-- ============================================================
-- 1. CANCEL DETAILS
-- ============================================================

alter table public.follow_ups
    add column cancel_reason text,
    add column cancelled_at  timestamptz,
    add column cancelled_by  uuid references public.user_profiles(user_id);

alter table public.follow_ups
    add constraint follow_ups_cancel_reason_check
        check (cancel_reason is null
               or cancel_reason in ('patient_request', 'seen_earlier', 'duplicate', 'other'));

-- ============================================================
-- 2. GRANTS
-- ============================================================

-- Update: phase-1 columns + date/time (moves) + cancel details.
revoke update on public.follow_ups from anon, authenticated;
grant update (status, arrived_at, arrived_by, missed_at, missed_by,
              missed_from_status, hold_until, updated_at,
              follow_up_date, follow_up_time,
              cancel_reason, cancelled_at, cancelled_by)
    on public.follow_ups to authenticated;

-- Insert: only what a rebook sends. Everything else is set by the trigger.
revoke insert on public.follow_ups from anon, authenticated;
grant insert (previous_follow_up_id, follow_up_date, follow_up_time)
    on public.follow_ups to authenticated;

create policy follow_ups_insert_staff_rebook on public.follow_ups
    for insert to authenticated
    with check (
        (select private.is_active_staff())
        and previous_follow_up_id is not null
        and exists (
            select 1 from public.patients p
            where p.patient_id = follow_ups.patient_id
              and p.hospital_id = (select private.current_staff_hospital_id())
        )
    );

-- ============================================================
-- 3. UPDATE VALIDATION (replaces the phase-1 trigger function)
-- ============================================================
-- Recognises one app change per update and rebuilds the row from the stored
-- values, so client-sent who / when / status are never trusted.
--   arrive          arrived_at null -> set   (a future date moves to today)
--   undo arrive     arrived_at set  -> null
--   cancel          status -> 'Cancelled' (with cancel_reason)
--   not coming      status -> 'Missed'
--   on the way      hold_until -> set
--   move            follow_up_date / follow_up_time changed

create or replace function private.guard_follow_up_front_desk()
returns trigger language plpgsql set search_path = '' as $$
declare
    v_today        date;
    v_midnight     timestamptz;
    v_starts       timestamptz;
    v_active       boolean := old.status in ('Scheduled', 'Rescheduled');
    v_open         boolean := old.checked_in_at is null and old.follow_up_examination_id is null;
    v_want_arrive  boolean := old.arrived_at is null and new.arrived_at is not null;
    v_want_undo    boolean := old.arrived_at is not null and new.arrived_at is null;
    v_want_cancel  boolean := new.status = 'Cancelled' and old.status is distinct from 'Cancelled';
    v_want_missed  boolean := new.status = 'Missed' and old.status is distinct from 'Missed';
    v_want_hold    boolean := new.hold_until is not null and new.hold_until is distinct from old.hold_until;
    v_want_move    boolean := new.follow_up_date is distinct from old.follow_up_date
                              or new.follow_up_time is distinct from old.follow_up_time;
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

    v_result := old;
    v_result.updated_at := now();

    if v_want_arrive then
        if old.follow_up_date < v_today then
            raise exception 'Only today''s appointments can be marked as arrived.';
        end if;
        if not v_open then
            raise exception 'This patient is already checked in.';
        end if;
        if old.follow_up_date > v_today then
            -- Arrived early: the appointment becomes today's.
            if not v_active then
                raise exception 'A % appointment cannot be marked as arrived.', lower(old.status);
            end if;
            v_result.follow_up_date := v_today;
        elsif old.status = 'Missed' then
            v_result.status := coalesce(old.missed_from_status, 'Scheduled');
        elsif not v_active then
            raise exception 'A % appointment cannot be marked as arrived.', lower(old.status);
        end if;
        v_result.arrived_at := now();
        v_result.arrived_by := (select auth.uid());
        v_result.hold_until := null;

    elsif v_want_undo then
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

    elsif v_want_cancel then
        if not v_active or not v_open then
            raise exception 'Only an active appointment that is not checked in can be cancelled.';
        end if;
        if old.arrived_at is not null then
            raise exception 'The patient is marked as arrived. Undo the arrival first.';
        end if;
        if new.cancel_reason is null
           or new.cancel_reason not in ('patient_request', 'seen_earlier', 'duplicate', 'other') then
            raise exception 'Choose a reason for cancelling.';
        end if;
        v_result.status        := 'Cancelled';
        v_result.cancel_reason := new.cancel_reason;
        v_result.cancelled_at  := now();
        v_result.cancelled_by  := (select auth.uid());
        v_result.hold_until    := null;

    elsif v_want_missed or v_want_hold then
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

    elsif v_want_move then
        if not v_active or old.arrived_at is not null or not v_open then
            raise exception 'Only an active appointment that has not arrived can be moved.';
        end if;
        if new.follow_up_date is null or new.follow_up_date < v_today then
            raise exception 'Choose today or a later date.';
        end if;
        if new.follow_up_date = v_today and (
               new.follow_up_time is null
               or private.follow_up_starts_at(new.follow_up_date, new.follow_up_time) < now() - interval '1 minute') then
            raise exception 'Choose a time later today.';
        end if;
        v_result.follow_up_date := new.follow_up_date;
        v_result.follow_up_time := new.follow_up_time;
        v_result.hold_until     := null;
        if new.follow_up_date <> old.follow_up_date then
            v_result.status := 'Rescheduled';
        end if;

    else
        raise exception 'This change is not allowed from the mobile app.';
    end if;

    return v_result;
end;
$$;

-- ============================================================
-- 4. REBOOK A NO SHOW (new appointment, new code)
-- ============================================================

-- Checks and locks the No show, then reserves a new code for its patient.
-- SECURITY DEFINER only because the code allocator is not granted to app
-- users; it re-checks Staff + own hospital itself and is not exposed by the
-- API (private schema). Called only by the insert trigger below.
create function private.claim_follow_up_rebook(p_previous uuid)
returns table (patient_id uuid, source_examination_id uuid, follow_up_code text)
language plpgsql security definer set search_path = '' as $$
declare
    v_prev public.follow_ups;
begin
    if not private.is_active_staff() then
        raise exception 'Only Staff can rebook appointments.';
    end if;

    select f.* into v_prev
    from public.follow_ups f
    join public.patients p on p.patient_id = f.patient_id
    where f.follow_up_id = p_previous
      and p.hospital_id = private.current_staff_hospital_id()
    for update of f;

    if not found then
        raise exception 'Appointment not found.';
    end if;
    if v_prev.status <> 'Missed' or v_prev.checked_in_at is not null
       or v_prev.follow_up_examination_id is not null then
        raise exception 'Only a no-show appointment can be rebooked.';
    end if;
    if exists (select 1 from public.follow_ups n
               where n.previous_follow_up_id = p_previous and n.status <> 'Cancelled') then
        raise exception 'This appointment has already been rebooked.';
    end if;

    return query select v_prev.patient_id, v_prev.source_examination_id,
                        public.allocate_lungsight_followup_code(v_prev.patient_id);
end;
$$;

revoke all on function private.claim_follow_up_rebook(uuid) from public, anon;
grant execute on function private.claim_follow_up_rebook(uuid) to authenticated;

-- App inserts are rebooks only; the row is filled from the No show.
create function private.prepare_follow_up_rebook()
returns trigger language plpgsql set search_path = '' as $$
declare
    v_today date;
    v_src   record;
begin
    if current_user <> 'authenticated' then
        return new;
    end if;

    v_today := (now() at time zone 'Asia/Manila')::date;
    if new.previous_follow_up_id is null then
        raise exception 'New appointments are booked by the physician on the web.';
    end if;
    if new.follow_up_date is null or new.follow_up_date < v_today then
        raise exception 'Choose today or a later date.';
    end if;
    if new.follow_up_date = v_today and (
           new.follow_up_time is null
           or private.follow_up_starts_at(new.follow_up_date, new.follow_up_time) < now() - interval '1 minute') then
        raise exception 'Choose a time later today.';
    end if;

    select * into v_src from private.claim_follow_up_rebook(new.previous_follow_up_id);

    new.patient_id               := v_src.patient_id;
    new.source_examination_id    := v_src.source_examination_id;
    new.follow_up_code           := v_src.follow_up_code;
    new.status                   := 'Scheduled';
    new.notes                    := null;
    new.created_by               := (select auth.uid());
    new.created_at               := now();
    new.updated_at               := now();
    new.follow_up_examination_id := null;
    new.checked_in_at            := null;
    new.checked_in_by            := null;
    new.completed_at             := null;
    new.arrived_at               := null;
    new.arrived_by               := null;
    new.missed_at                := null;
    new.missed_by                := null;
    new.missed_from_status       := null;
    new.hold_until               := null;
    new.cancel_reason            := null;
    new.cancelled_at             := null;
    new.cancelled_by             := null;
    return new;
end;
$$;

create trigger follow_ups_rebook_prepare
    before insert on public.follow_ups
    for each row execute function private.prepare_follow_up_rebook();

revoke all on function private.prepare_follow_up_rebook() from public, anon, authenticated;

-- ============================================================
-- 5. AUDIT
-- ============================================================

create or replace function private.audit_follow_up_front_desk()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
    v_actor    uuid    := (select auth.uid());
    v_system   boolean := coalesce(current_setting('lungsight.auto_missed', true), '') = 'on';
    v_today    date    := (now() at time zone 'Asia/Manila')::date;
    v_event    text;
    v_meta     jsonb   := '{}'::jsonb;
    v_hospital uuid;
begin
    if v_actor is null and not v_system then
        return null;
    end if;

    if old.arrived_at is null and new.arrived_at is not null then
        v_event := 'follow_up.arrived';
        v_meta  := jsonb_build_object('late', old.status = 'Missed',
                                      'early', old.follow_up_date > v_today);
    elsif old.arrived_at is not null and new.arrived_at is null then
        v_event := 'follow_up.arrival_undone';
    elsif new.status = 'Cancelled' and old.status is distinct from 'Cancelled' then
        v_event := 'follow_up.cancelled';
        v_meta  := jsonb_build_object('reason', coalesce(new.cancel_reason, 'unknown'));
    elsif new.status = 'Missed' and old.status is distinct from 'Missed' then
        v_event := 'follow_up.missed';
        v_meta  := jsonb_build_object('source', case when v_system then 'auto' else 'staff' end);
    elsif new.follow_up_date is distinct from old.follow_up_date then
        v_event := 'follow_up.rescheduled';
    elsif new.follow_up_time is distinct from old.follow_up_time then
        v_event := 'follow_up.time_changed';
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

create function private.audit_follow_up_rebook()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
    v_actor    uuid := (select auth.uid());
    v_hospital uuid;
begin
    -- App rebooks only (the web logs its own bookings).
    if v_actor is null or new.previous_follow_up_id is null then
        return null;
    end if;

    begin
        select p.hospital_id into v_hospital
        from public.patients p where p.patient_id = new.patient_id;

        insert into public.audit_logs
            (actor_user_id, hospital_id, event_type, target_type, target_id, outcome, metadata)
        values
            (v_actor, v_hospital, 'follow_up.rebooked', 'follow_up', new.follow_up_id::text, 'success',
             jsonb_build_object('previous_follow_up_id', new.previous_follow_up_id::text));
    exception when others then
        raise warning 'audit write failed for follow_up.rebooked on follow-up %: %', new.follow_up_id, sqlerrm;
    end;
    return null;
end;
$$;

create trigger follow_ups_rebook_audit
    after insert on public.follow_ups
    for each row execute function private.audit_follow_up_rebook();

revoke all on function private.audit_follow_up_rebook() from public, anon, authenticated;

-- ============================================================
-- 6. APP ACTIONS (SECURITY INVOKER)
-- ============================================================

-- Rebook with the same code: another date (and time) today or later.
create function public.follow_up_reschedule(p_follow_up_id uuid, p_date date, p_time time)
returns void language plpgsql security invoker set search_path = '' as $$
begin
    update public.follow_ups
       set follow_up_date = p_date, follow_up_time = p_time
     where follow_up_id = p_follow_up_id;
    if not found then
        raise exception 'Appointment not found, or you are not allowed to update it.';
    end if;
end;
$$;

-- The patient called and will be late: a later time today, call logged.
create function public.follow_up_late(p_follow_up_id uuid, p_time time)
returns void language plpgsql security invoker set search_path = '' as $$
begin
    insert into public.follow_up_contact_attempts (follow_up_id, hospital_id, attempted_by, outcome)
    values (p_follow_up_id, null, null, 'on_the_way');

    update public.follow_ups
       set follow_up_date = (now() at time zone 'Asia/Manila')::date, follow_up_time = p_time
     where follow_up_id = p_follow_up_id;
    if not found then
        raise exception 'Appointment not found, or you are not allowed to update it.';
    end if;
end;
$$;

create function public.follow_up_cancel(p_follow_up_id uuid, p_reason text)
returns void language plpgsql security invoker set search_path = '' as $$
begin
    update public.follow_ups
       set status = 'Cancelled', cancel_reason = p_reason
     where follow_up_id = p_follow_up_id;
    if not found then
        raise exception 'Appointment not found, or you are not allowed to update it.';
    end if;
end;
$$;

-- Rebook a No show: a new linked appointment; returns its new code.
create function public.follow_up_rebook(p_follow_up_id uuid, p_date date, p_time time)
returns text language plpgsql security invoker set search_path = '' as $$
declare
    v_code text;
begin
    insert into public.follow_ups (previous_follow_up_id, follow_up_date, follow_up_time)
    values (p_follow_up_id, p_date, p_time)
    returning follow_up_code into v_code;
    return v_code;
end;
$$;

revoke all on function public.follow_up_reschedule(uuid, date, time) from public, anon;
revoke all on function public.follow_up_late(uuid, time) from public, anon;
revoke all on function public.follow_up_cancel(uuid, text) from public, anon;
revoke all on function public.follow_up_rebook(uuid, date, time) from public, anon;
grant execute on function public.follow_up_reschedule(uuid, date, time) to authenticated;
grant execute on function public.follow_up_late(uuid, time) to authenticated;
grant execute on function public.follow_up_cancel(uuid, text) to authenticated;
grant execute on function public.follow_up_rebook(uuid, date, time) to authenticated;

commit;
