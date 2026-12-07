-- ============================================================================
-- TJB Attendance System - Leave Validation & Weekend/Overlap Fixes
-- Run once in the Supabase SQL Editor.
-- ============================================================================

-- 1. Support explicit non-contiguous selected leave dates alongside range bounds
ALTER TABLE public."Leave"
  ADD COLUMN IF NOT EXISTS leave_dates date[];

-- 2. Update apply_leave:
--    a) Support explicit `leave_dates` array when applying for non-contiguous multiple days
--    b) Reject Saturdays, Sundays (OfficeWeeklyOff), and Official Holidays
--    c) Validate CL / PL / EL entitlement & remaining balance BEFORE date-overlap checks
--       (so selecting more days than remaining CL reports Insufficient Balance clearly)
--    d) Check overlap accurately using exact `leave_dates` when provided
CREATE OR REPLACE FUNCTION public.apply_leave(p_leave jsonb) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  a public."User"%ROWTYPE;
  e public."Employee"%ROWTYPE;
  v_ent public."EmployeeLeaveEntitlement"%ROWTYPE;
  v_leave_type text;
  v_start date;
  v_end date;
  v_reason text;
  v_raw_days text;
  v_days numeric(6,2);
  v_max_days numeric(6,2);
  v_pending_days numeric(6,2);
  v_year integer;
  v_month integer;
  v_today date := (now() AT TIME ZONE 'Asia/Kolkata')::date;
  v_dates date[];
  v_d date;
  v_day_type text;
  v_row public."Leave"%ROWTYPE;
BEGIN
  a := public._attendance_actor();

  IF a.user_role NOT IN ('employee', 'admin') THEN
    RAISE EXCEPTION 'Only active Employees or Admins can apply for leave' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO e FROM public."Employee" WHERE emp_id = a."user_Id" FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Employee profile not found' USING ERRCODE = 'P0002';
  END IF;

  IF p_leave IS NULL OR jsonb_typeof(p_leave) <> 'object' THEN
    RAISE EXCEPTION 'Leave payload must be a JSON object' USING ERRCODE = '22023';
  END IF;

  v_leave_type := upper(btrim(coalesce(
    p_leave->>'leave_type',
    p_leave->>'leave_category',
    p_leave->>'category',
    ''
  )));
  IF v_leave_type NOT IN ('CL', 'PL', 'EL') THEN
    RAISE EXCEPTION 'leave_type must be one of CL, PL, EL' USING ERRCODE = '22023';
  END IF;

  IF p_leave ? 'leave_dates' AND jsonb_typeof(p_leave->'leave_dates') = 'array' THEN
    BEGIN
      SELECT array_agg(DISTINCT elem::date ORDER BY elem::date)
      INTO v_dates
      FROM jsonb_array_elements_text(p_leave->'leave_dates') AS elem
      WHERE nullif(btrim(elem), '') IS NOT NULL;
    EXCEPTION WHEN OTHERS THEN
      RAISE EXCEPTION 'leave_dates must contain valid YYYY-MM-DD dates' USING ERRCODE = '22023';
    END;
  END IF;

  BEGIN
    v_start := coalesce(
      nullif(btrim(coalesce(
        p_leave->>'leave_start_from',
        p_leave->>'start_date',
        p_leave->>'from_date',
        ''
      )), '')::date,
      v_dates[1]
    );
    v_end := coalesce(
      nullif(btrim(coalesce(
        p_leave->>'leave_end_on',
        p_leave->>'end_date',
        p_leave->>'to_date',
        ''
      )), '')::date,
      v_dates[array_length(v_dates, 1)]
    );
  EXCEPTION WHEN OTHERS THEN
    RAISE EXCEPTION 'leave_start_from and leave_end_on must be valid YYYY-MM-DD dates' USING ERRCODE = '22023';
  END;

  IF v_start IS NULL OR v_end IS NULL THEN
    RAISE EXCEPTION 'leave_start_from and leave_end_on are required' USING ERRCODE = '22023';
  END IF;

  IF v_end < v_start THEN
    RAISE EXCEPTION 'leave_end_on cannot be earlier than leave_start_from' USING ERRCODE = '22023';
  END IF;

  v_reason := public._attendance_reason(coalesce(p_leave->>'leave_reason', p_leave->>'reason'));

  IF v_dates IS NOT NULL AND array_length(v_dates, 1) > 0 THEN
    FOREACH v_d IN ARRAY v_dates LOOP
      IF v_d < v_start OR v_d > v_end THEN
        RAISE EXCEPTION 'All selected leave dates must fall between leave_start_from and leave_end_on' USING ERRCODE = '22023';
      END IF;
      IF extract(isodow FROM v_d)::int IN (6, 7) THEN
        RAISE EXCEPTION 'Saturdays and Sundays cannot be selected for leave' USING ERRCODE = '22023';
      END IF;
      v_day_type := public._attendance_day_type(e.emp_official_id, v_d);
      IF v_day_type IN ('weekly_off', 'official_holiday') THEN
        RAISE EXCEPTION 'Weekly offs and official holidays (%) cannot be selected for leave', v_d USING ERRCODE = '22023';
      END IF;
    END LOOP;
    v_max_days := array_length(v_dates, 1)::numeric(6,2);
  ELSE
    IF extract(isodow FROM v_start)::int IN (6, 7) OR extract(isodow FROM v_end)::int IN (6, 7) THEN
      RAISE EXCEPTION 'Saturdays and Sundays cannot be selected for leave' USING ERRCODE = '22023';
    END IF;
    IF NOT EXISTS (
      SELECT 1
      FROM generate_series(v_start, v_end, interval '1 day') AS gs(d)
      WHERE extract(isodow FROM gs.d::date)::int NOT IN (6, 7)
        AND public._attendance_day_type(e.emp_official_id, gs.d::date) = 'working_day'
    ) THEN
      RAISE EXCEPTION 'Selected dates contain no working days (Saturdays, Sundays, and holidays cannot be applied as leave)' USING ERRCODE = '22023';
    END IF;
    v_max_days := (v_end - v_start + 1)::numeric(6,2);
  END IF;

  v_raw_days := nullif(btrim(coalesce(
    p_leave->>'no_of_leave',
    p_leave->>'no._of_leave',
    p_leave->>'days',
    ''
  )), '');

  IF v_raw_days IS NULL THEN
    v_days := v_max_days;
  ELSE
    BEGIN
      v_days := v_raw_days::numeric(6,2);
    EXCEPTION WHEN OTHERS THEN
      RAISE EXCEPTION 'no_of_leave must be a valid positive number' USING ERRCODE = '22023';
    END;
  END IF;

  IF v_days <= 0 OR v_days > v_max_days THEN
    RAISE EXCEPTION 'no_of_leave (%) must be > 0 and <= % day(s) in date selection',
      v_days, v_max_days USING ERRCODE = '22023';
  END IF;

  -- Check entitlement & balance BEFORE date overlap check
  v_year := extract(year FROM v_start)::integer;
  v_month := extract(month FROM v_start)::integer;

  SELECT * INTO v_ent
  FROM public."EmployeeLeaveEntitlement" ent
  WHERE ent.emp_id = a."user_Id"
    AND ent.leave_category = v_leave_type
    AND (
      (ent.period_type = 'monthly' AND ent.period_year = v_year AND ent.period_month = v_month)
      OR
      (ent.period_type = 'annual' AND ent.period_year = v_year AND ent.period_month IS NULL)
    )
  ORDER BY CASE WHEN ent.period_type = 'monthly' THEN 0 ELSE 1 END
  LIMIT 1
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'No % leave entitlement configured for %', v_leave_type, v_year USING ERRCODE = '23514';
  END IF;

  IF NOT v_ent.is_applicable THEN
    RAISE EXCEPTION '% leave category is not applicable for this employee', v_leave_type USING ERRCODE = '23514';
  END IF;

  IF v_ent.period_type = 'monthly'
     AND (extract(year FROM v_end)::integer <> v_year OR extract(month FROM v_end)::integer <> v_month) THEN
    RAISE EXCEPTION 'Monthly % leave request must fall within a single calendar month', v_leave_type USING ERRCODE = '22023';
  END IF;

  SELECT coalesce(sum(l."no._of_leave"), 0)::numeric(6,2)
  INTO v_pending_days
  FROM public."Leave" l
  WHERE l.emp_id = a."user_Id"
    AND l.entitlement_id = v_ent.entitlement_id
    AND l.leave_status = 'pending';

  IF (v_ent.used_days + v_pending_days + v_days) > v_ent.allocated_days THEN
    RAISE EXCEPTION 'Insufficient % leave balance (available: %, requested: %)',
      v_leave_type,
      GREATEST(v_ent.allocated_days - v_ent.used_days - v_pending_days, 0),
      v_days
      USING ERRCODE = '23514';
  END IF;

  -- Check overlap using exact `leave_dates` when provided, or date range otherwise
  IF v_dates IS NOT NULL AND array_length(v_dates, 1) > 0 THEN
    IF EXISTS (
      SELECT 1 FROM public."Leave" l
      WHERE l.emp_id = a."user_Id"
        AND l.leave_status IN ('pending', 'approved')
        AND EXISTS (
          SELECT 1 FROM unnest(v_dates) AS sel(d)
          WHERE (l.leave_dates IS NOT NULL AND sel.d = ANY(l.leave_dates))
             OR (l.leave_dates IS NULL AND sel.d BETWEEN l.leave_start_from AND l.leave_end_on)
        )
    ) THEN
      RAISE EXCEPTION 'Overlapping leave request already exists for these dates' USING ERRCODE = '23505';
    END IF;
  ELSE
    IF EXISTS (
      SELECT 1 FROM public."Leave" l
      WHERE l.emp_id = a."user_Id"
        AND l.leave_status IN ('pending', 'approved')
        AND (
          (l.leave_dates IS NOT NULL AND EXISTS (
            SELECT 1 FROM unnest(l.leave_dates) AS ed(d)
            WHERE ed.d BETWEEN v_start AND v_end
          ))
          OR
          (l.leave_dates IS NULL AND daterange(l.leave_start_from, l.leave_end_on, '[]') && daterange(v_start, v_end, '[]'))
        )
    ) THEN
      RAISE EXCEPTION 'Overlapping leave request already exists for these dates' USING ERRCODE = '23505';
    END IF;
  END IF;

  INSERT INTO public."Leave" (
    emp_id, leave_applied_date, leave_reason, leave_status,
    "no._of_leave", leave_start_from, leave_end_on, leave_dates, leave_type, entitlement_id
  )
  VALUES (
    a."user_Id", v_today, v_reason, 'pending',
    v_days, v_start, v_end, v_dates, v_leave_type, v_ent.entitlement_id
  )
  RETURNING * INTO v_row;

  RETURN jsonb_build_object(
    'success', true,
    'leave', jsonb_build_object(
      'id', v_row.id,
      'emp_id', v_row.emp_id,
      'emp_name', e.emp_name,
      'employee_code', e.employee_code,
      'office_id', e.emp_official_id,
      'leave_type', v_row.leave_type,
      'leave_applied_date', v_row.leave_applied_date,
      'leave_start_from', v_row.leave_start_from,
      'leave_end_on', v_row.leave_end_on,
      'leave_dates', v_row.leave_dates,
      'no_of_leave', v_row."no._of_leave",
      'leave_reason', v_row.leave_reason,
      'leave_status', v_row.leave_status::text,
      'entitlement_id', v_row.entitlement_id
    )
  );
END;
$$;

-- 3. Include leave_dates in get_leaves output
CREATE OR REPLACE FUNCTION public.get_leaves(
  p_office_id uuid DEFAULT NULL::uuid,
  p_emp_id uuid DEFAULT NULL::uuid,
  p_status text DEFAULT NULL::text,
  p_from date DEFAULT NULL::date,
  p_to date DEFAULT NULL::date
) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  a public."User"%ROWTYPE;
  v_status text := nullif(lower(btrim(coalesce(p_status, ''))), '');
BEGIN
  a := public._attendance_actor();

  IF v_status IS NOT NULL AND v_status NOT IN ('pending', 'approved', 'rejected', 'cancelled') THEN
    RAISE EXCEPTION 'status must be pending, approved, rejected, or cancelled' USING ERRCODE = '22023';
  END IF;

  IF p_from IS NOT NULL AND p_to IS NOT NULL AND p_to < p_from THEN
    RAISE EXCEPTION 'p_to must be on or after p_from' USING ERRCODE = '22023';
  END IF;

  IF a.user_role = 'employee' THEN
    IF p_emp_id IS NOT NULL AND p_emp_id <> a."user_Id" THEN
      RAISE EXCEPTION 'Not authorized to view other employees leaves' USING ERRCODE = '42501';
    END IF;
    IF p_office_id IS NOT NULL AND p_office_id <> a.office_id THEN
      RAISE EXCEPTION 'Not authorized for this office' USING ERRCODE = '42501';
    END IF;
  ELSIF a.user_role = 'admin' THEN
    IF p_office_id IS NOT NULL AND NOT (
      a.office_id = p_office_id
      OR EXISTS (
        SELECT 1 FROM public."AdminOffice" ao
        WHERE ao.admin_id = a."user_Id" AND ao.office_id = p_office_id
      )
    ) THEN
      RAISE EXCEPTION 'Not authorized for this office' USING ERRCODE = '42501';
    END IF;
  END IF;

  RETURN coalesce((
    SELECT jsonb_agg(
      jsonb_build_object(
        'id', l.id,
        'emp_id', l.emp_id,
        'emp_name', e.emp_name,
        'employee_code', e.employee_code,
        'emp_desig', e.emp_desig,
        'office_id', e.emp_official_id,
        'office_name', o.office_name,
        'leave_type', l.leave_type,
        'leave_applied_date', l.leave_applied_date,
        'leave_start_from', l.leave_start_from,
        'leave_end_on', l.leave_end_on,
        'leave_dates', l.leave_dates,
        'no_of_leave', l."no._of_leave",
        'leave_reason', l.leave_reason,
        'leave_status', l.leave_status::text,
        'leave_accepted_by_admin_id', l.leave_accepted_by_admin_id,
        'admin_id', l.admin_id,
        'entitlement_id', l.entitlement_id,
        'review_reason', l.review_reason,
        'reviewed_at', l.reviewed_at
      )
      ORDER BY l.leave_applied_date DESC NULLS LAST, l.leave_start_from DESC
    )
    FROM public."Leave" l
    JOIN public."Employee" e ON e.emp_id = l.emp_id
    LEFT JOIN public."Office" o ON o.office_id = e.emp_official_id
    WHERE (p_emp_id IS NULL OR l.emp_id = p_emp_id)
      AND (p_office_id IS NULL OR e.emp_official_id = p_office_id)
      AND (v_status IS NULL OR l.leave_status::text = v_status)
      AND (p_from IS NULL OR l.leave_end_on >= p_from)
      AND (p_to IS NULL OR l.leave_start_from <= p_to)
      AND (
        a.user_role = 'super_admin'
        OR (a.user_role = 'employee' AND l.emp_id = a."user_Id")
        OR (
          a.user_role = 'admin'
          AND (
            l.emp_id = a."user_Id"
            OR e.emp_official_id = a.office_id
            OR EXISTS (
              SELECT 1 FROM public."AdminOffice" ao
              WHERE ao.admin_id = a."user_Id" AND ao.office_id = e.emp_official_id
            )
          )
        )
      )
  ), '[]'::jsonb);
END;
$$;
