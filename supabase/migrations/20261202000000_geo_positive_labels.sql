-- Align mobile geospatial case counting with Streamlit.
--
-- backend/geospatial_backend/incidence_cases.py POSITIVE_LABELS (changed
-- 2026-11-25) counts four confirmed labels as pneumonia; the mobile RPC from
-- 20261122000000_mobile_hospital_scope.sql only counted two. This redefines
-- the same function with the same signature, security mode (invoker),
-- search_path and grants; only the label list changes. No data is modified.
--
-- Rollback: re-run the hospital_barangay_cases definition from
-- 20261122000000_mobile_hospital_scope.sql (create or replace).

create or replace function public.hospital_barangay_cases(p_year integer, p_month integer)
returns table (
    barangay_key text,
    province     text,
    city         text,
    barangay     text,
    latitude     double precision,
    longitude    double precision,
    cases        integer
)
language plpgsql stable security invoker set search_path = '' as $$
#variable_conflict use_column
declare
    v_hospital uuid := private.current_staff_hospital_id();
    v_start    timestamptz;
    v_end      timestamptz;
begin
    if v_hospital is null or p_month is null or p_year is null
       or p_month not between 1 and 12 or p_year not between 2000 and 2100 then
        return;
    end if;

    v_start := make_timestamptz(p_year, p_month, 1, 0, 0, 0, 'Asia/Manila');
    v_end   := make_timestamptz(
                   case when p_month = 12 then p_year + 1 else p_year end,
                   case when p_month = 12 then 1 else p_month + 1 end,
                   1, 0, 0, 0, 'Asia/Manila');

    return query
    with pts as (
        select p.patient_id,
               nullif(btrim(coalesce(p.psgc_barangay_code::text, '')), '') as code,
               coalesce(p.province::text, '') as province,
               coalesce(p.city::text, '')     as city,
               coalesce(p.barangay::text, '') as barangay,
               p.latitude::double precision   as lat,
               p.longitude::double precision  as lng,
               p.location_precision::text     as precision,
               private.geo_normalize(p.province::text)             as prov_n,
               private.geo_normalize(p.city::text, 'city')         as city_n,
               private.geo_normalize(p.barangay::text, 'barangay') as brgy_n
        from public.patients p
        where p.hospital_id = v_hospital
    ),
    lookup as (
        select prov_n, city_n, brgy_n, min(code) as code
        from pts
        where code is not null and city_n <> '' and brgy_n <> ''
        group by prov_n, city_n, brgy_n
        having count(distinct code) = 1
    ),
    keyed as (
        select t.*,
               coalesce(t.code, l.code,
                        case when t.city_n <> '' and t.brgy_n <> ''
                             then 'legacy:' || t.prov_n || '|' || t.city_n || '|' || t.brgy_n end) as gkey
        from pts t
        left join lookup l
               on l.prov_n = t.prov_n and l.city_n = t.city_n and l.brgy_n = t.brgy_n
    ),
    catalog as (
        select k.gkey,
               (array_agg(k.province order by (k.code is not null) desc, k.patient_id))[1] as province,
               (array_agg(k.city     order by (k.code is not null) desc, k.patient_id))[1] as city,
               (array_agg(k.barangay order by (k.code is not null) desc, k.patient_id))[1] as barangay,
               (array_agg(k.lat order by k.patient_id)
                    filter (where k.precision = 'barangay' and k.lat is not null and k.lng is not null))[1] as lat,
               (array_agg(k.lng order by k.patient_id)
                    filter (where k.precision = 'barangay' and k.lat is not null and k.lng is not null))[1] as lng
        from keyed k
        where k.gkey is not null
        group by k.gkey
    ),
    first_confirmed as (
        select e.patient_id, min(coalesce(e.reviewed_at, e.examination_date)) as confirmed_at
        from public.examinations e
        join keyed k on k.patient_id = e.patient_id and k.gkey is not null
        where e.status in ('Completed', 'Admitted', 'Discharged')
          and e.confirmed_label in ('bacterial_pneumonia', 'viral_pneumonia',
                                    'covid19_pneumonia', 'pneumonia_unspecified')
          and e.examination_date < v_end
          and coalesce(e.reviewed_at, e.examination_date) < v_end
        group by e.patient_id
    ),
    counts as (
        select k.gkey, count(*)::integer as n
        from first_confirmed f
        join keyed k on k.patient_id = f.patient_id
        where f.confirmed_at >= v_start and f.confirmed_at < v_end
        group by k.gkey
    )
    select c.gkey, c.province, c.city, c.barangay, c.lat, c.lng, coalesce(n.n, 0)
    from catalog c
    left join counts n on n.gkey = c.gkey
    order by c.gkey;
end;
$$;

revoke all on function public.hospital_barangay_cases(integer, integer) from public, anon;
grant execute on function public.hospital_barangay_cases(integer, integer) to authenticated;
