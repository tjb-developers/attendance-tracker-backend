-- ============================================================================
-- Global Attendance Override RPC (Super Admin Only)
-- Allows active Super Admins to create or update an employee/admin daily
-- attendance record (or retrospective single-day leave) for any date via
-- public.super_admin_override_attendance(p_override jsonb).
--
-- Required because direct table privileges on public."Attendance", "Leave",
-- "Employee", "User", and "Overtime" are restricted to SECURITY DEFINER RPCs.
-- ============================================================================

CREATE OR REPLACE FUNCTION public.super_admin_override_attendance(p_override jsonb) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
DECLARE
  a public."User"%ROWTYPE;
  v_emp public."Employee"%ROWTYPE;
  v_target_user public."User"%ROWTYPE;
  v_existing public."Attendance"%ROWTYPE;
  v_att public."Attendance"%ROWTYPE;
  v_leave public."Leave"%ROWTYPE;

  v_emp_id uuid;
  v_office_id uuid;
  v_date date;
  v_status text;
  v_remarks text;
  v_leave_type text;
  v_leave_reason text;

  v_now timestamptz := clock_timestamp();
  v_day_type text;
  v_db_status text;

  v_office_mins integer := 0;
  v_visit_mins integer := 0;
  v_break_mins integer := 0;
  v_confirmed_mins integer := 0;

  v_check_in_at timestamptz;
  v_check_out_at timestamptz;
  v_break_start_at timestamptz;
  v_break_end_at timestamptz;
  v_visit_start_at timestamptz;
  v_visit_end_at timestamptz;
  v_has_approved_visit boolean := false;
  v_ot_ids uuid[];
BEGIN
  -- 1. Actor verification (Super Admin ONLY)
  a := public._attendance_actor();
  IF a.user_role <> 'super_admin' THEN
    RAISE EXCEPTION 'Only active Super Admins are authorized to override attendance'
      USING ERRCODE = '42501';
  END IF;

  IF p_override IS NULL OR jsonb_typeof(p_override) <> 'object' THEN
    RAISE EXCEPTION 'Invalid override payload' USING ERRCODE = '22023';
  END IF;

  -- 2. Parse core fields
  v_emp_id := nullif(btrim(coalesce(p_override->>'employee_id', p_override->>'emp_id', '')), '')::uuid;
  v_date := nullif(btrim(coalesce(p_override->>'attendance_date', '')), '')::date;
  v_status := lower(btrim(coalesce(p_override->>'status', p_override->>'active_status', '')));
  IF v_status = 'present' THEN
    v_status := 'checked_out';
  END IF;
  v_remarks := nullif(btrim(coalesce(p_override->>'admin_remarks', p_override->>'remarks', p_override->>'reason', '')), '');

  IF v_emp_id IS NULL OR v_date IS NULL OR v_status NOT IN ('working', 'on_break', 'on_official_work', 'checked_out', 'on_leave', 'absent') THEN
    RAISE EXCEPTION 'employee_id, attendance_date, and valid status are required' USING ERRCODE = '22023';
  END IF;

  IF v_remarks IS NULL THEN
    RAISE EXCEPTION 'admin_remarks is required for attendance overrides' USING ERRCODE = '22023';
  END IF;

  -- 3. Verify target workforce member & office
  SELECT * INTO v_emp FROM public."Employee" WHERE emp_id = v_emp_id FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Employee not found' USING ERRCODE = 'P0002';
  END IF;

  SELECT * INTO v_target_user FROM public."User" WHERE "user_Id" = v_emp_id FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Employee not found' USING ERRCODE = 'P0002';
  END IF;

  IF v_target_user.user_status <> 'active' OR v_target_user.user_role NOT IN ('employee', 'admin') THEN
    RAISE EXCEPTION 'Attendance override requires an active employee or admin account' USING ERRCODE = '22023';
  END IF;

  v_office_id := coalesce(
    nullif(btrim(coalesce(p_override->>'office_id', '')), '')::uuid,
    v_emp.emp_official_id,
    v_target_user.office_id
  );

  IF v_office_id IS NULL THEN
    RAISE EXCEPTION 'Employee office_id is required for attendance override' USING ERRCODE = '22023';
  END IF;

  PERFORM 1 FROM public."Office" WHERE office_id = v_office_id FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Office not found' USING ERRCODE = 'P0002';
  END IF;

  SELECT * INTO v_existing
  FROM public."Attendance"
  WHERE emp_id = v_emp_id AND attendance_date = v_date
  FOR UPDATE;

  -- 4. Handle On Leave override
  IF v_status = 'on_leave' THEN
    v_leave_reason := nullif(btrim(coalesce(p_override->>'leave_reason', '')), '');
    IF v_leave_reason IS NULL THEN
      RAISE EXCEPTION 'leave_reason is required when overriding status to on_leave' USING ERRCODE = '22023';
    END IF;
    v_leave_type := coalesce(nullif(btrim(coalesce(p_override->>'leave_type', '')), ''), 'casual');

    IF v_existing.attendance_id IS NOT NULL THEN
      SELECT coalesce(array_agg(overtime_id), ARRAY[]::uuid[])
      INTO v_ot_ids
      FROM public."Overtime"
      WHERE attendance_id = v_existing.attendance_id;

      IF coalesce(array_length(v_ot_ids, 1), 0) > 0 THEN
        DELETE FROM public."OvertimeReviewAudit" WHERE overtime_id = ANY(v_ot_ids);
        DELETE FROM public."Overtime" WHERE overtime_id = ANY(v_ot_ids);
      END IF;
      DELETE FROM public."Attendance" WHERE attendance_id = v_existing.attendance_id;
    END IF;

    SELECT * INTO v_leave
    FROM public."Leave"
    WHERE emp_id = v_emp_id
      AND leave_start_from = v_date
      AND leave_end_on = v_date
    ORDER BY updated_at DESC
    LIMIT 1
    FOR UPDATE;

    IF FOUND THEN
      UPDATE public."Leave"
      SET
        leave_status = 'approved'::public.attendance_leave_status,
        leave_type = v_leave_type,
        leave_reason = v_leave_reason,
        leave_accepted_by_admin_id = a."user_Id",
        review_reason = v_remarks,
        reviewed_at = v_now,
        updated_at = v_now
      WHERE id = v_leave.id
      RETURNING * INTO v_leave;
    ELSE
      INSERT INTO public."Leave" (
        emp_id, leave_applied_date, leave_start_from, leave_end_on,
        "no._of_leave", leave_type, leave_reason, leave_status,
        leave_accepted_by_admin_id, admin_id, review_reason, reviewed_at, updated_at
      ) VALUES (
        v_emp_id, v_date, v_date, v_date,
        1, v_leave_type, v_leave_reason, 'approved'::public.attendance_leave_status,
        a."user_Id", a."user_Id", v_remarks, v_now, v_now
      )
      RETURNING * INTO v_leave;
    END IF;

    RETURN jsonb_build_object(
      'success', true,
      'attendance', jsonb_build_object(
        'id', v_leave.id,
        'employee_id', v_emp_id,
        'emp_id', v_emp_id,
        'office_id', v_office_id,
        'attendance_date', v_date,
        'status', 'on_leave',
        'active_status', 'on_leave',
        'attendance_status', 'on_leave',
        'check_in', false,
        'check_out', false,
        'check_in_time', NULL,
        'check_out_time', NULL,
        'office_working_minutes', 0,
        'approved_official_work_minutes', 0,
        'actual_break_minutes', 0,
        'confirmed_working_minutes', 0,
        'leave_type', v_leave.leave_type,
        'leave_reason', v_leave.leave_reason,
        'admin_remarks', v_remarks
      ),
      'leave', to_jsonb(v_leave)
    );
  END IF;

  -- Resolve day type safely
  IF v_existing.day_type IN ('working_day', 'official_holiday', 'weekly_off') THEN
    v_day_type := v_existing.day_type;
  ELSE
    v_day_type := public._attendance_day_type(v_office_id, v_date);
  END IF;

  -- Cancel exact single-day leaves covering v_date when overriding to absent or working statuses
  UPDATE public."Leave"
  SET
    leave_status = 'cancelled'::public.attendance_leave_status,
    review_reason = v_remarks,
    reviewed_at = v_now,
    updated_at = v_now
  WHERE emp_id = v_emp_id
    AND leave_start_from = v_date
    AND leave_end_on = v_date
    AND leave_status IN ('pending', 'approved');

  -- 5. Handle Absent override
  IF v_status = 'absent' THEN
    IF v_existing.attendance_id IS NOT NULL THEN
      SELECT coalesce(array_agg(overtime_id), ARRAY[]::uuid[])
      INTO v_ot_ids
      FROM public."Overtime"
      WHERE attendance_id = v_existing.attendance_id;

      IF coalesce(array_length(v_ot_ids, 1), 0) > 0 THEN
        DELETE FROM public."OvertimeReviewAudit" WHERE overtime_id = ANY(v_ot_ids);
        DELETE FROM public."Overtime" WHERE overtime_id = ANY(v_ot_ids);
      END IF;
    END IF;

    INSERT INTO public."Attendance" (
      emp_id, office_id, attendance_date, attendance_stauts,
      check_in, check_out, check_in_at, check_out_at,
      break_start_at, break_end_at, break_duration,
      office_visit_start_at, office_visit_end_at, office_visit_duration,
      office_visit_review_status, office_visit_reviewed_by, office_visit_reviewed_at, office_visit_rejection_reason,
      regular_work_duration, total_work_duration, total_overtime_duration,
      working_hours, late_duration, early_exit_duration,
      day_type, finalized_at, updated_at
    ) VALUES (
      v_emp_id, v_office_id, v_date, 'absent',
      false, false, NULL, NULL,
      NULL, NULL, 0,
      NULL, NULL, 0,
      NULL, NULL, NULL, NULL,
      0, 0, 0,
      0, 0, 0,
      v_day_type, v_now, v_now
    )
    ON CONFLICT (emp_id, attendance_date) DO UPDATE SET
      office_id = EXCLUDED.office_id,
      attendance_stauts = 'absent',
      check_in = false,
      check_out = false,
      check_in_at = NULL,
      check_out_at = NULL,
      break_start_at = NULL,
      break_end_at = NULL,
      break_duration = 0,
      office_visit_start_at = NULL,
      office_visit_end_at = NULL,
      office_visit_duration = 0,
      office_visit_review_status = NULL,
      office_visit_reviewed_by = NULL,
      office_visit_reviewed_at = NULL,
      office_visit_rejection_reason = NULL,
      regular_work_duration = 0,
      total_work_duration = 0,
      total_overtime_duration = 0,
      working_hours = 0,
      late_duration = 0,
      early_exit_duration = 0,
      day_type = EXCLUDED.day_type,
      finalized_at = v_now,
      updated_at = v_now
    RETURNING * INTO v_att;

    RETURN jsonb_build_object(
      'success', true,
      'attendance', to_jsonb(v_att) || jsonb_build_object(
        'id', v_att.attendance_id,
        'employee_id', v_emp_id,
        'status', 'absent',
        'active_status', 'absent',
        'attendance_status', 'absent',
        'check_in_time', NULL,
        'check_out_time', NULL,
        'office_working_minutes', 0,
        'approved_official_work_minutes', 0,
        'actual_break_minutes', 0,
        'confirmed_working_minutes', 0,
        'admin_remarks', v_remarks
      )
    );
  END IF;

  -- 6. Handle Working / On Break / On Official Work / Checked Out overrides
  v_office_mins := greatest(0, coalesce(round((p_override->>'office_working_minutes')::numeric)::integer, 0));
  v_visit_mins := greatest(0, coalesce(round((p_override->>'approved_official_work_minutes')::numeric)::integer, 0));
  v_break_mins := greatest(0, coalesce(round((p_override->>'actual_break_minutes')::numeric)::integer, 0));
  IF p_override ? 'confirmed_working_minutes' AND p_override->'confirmed_working_minutes' IS NOT NULL THEN
    v_confirmed_mins := greatest(0, round((p_override->>'confirmed_working_minutes')::numeric)::integer);
  ELSE
    v_confirmed_mins := v_office_mins + v_visit_mins;
  END IF;

  v_check_in_at := coalesce(
    nullif(btrim(coalesce(p_override->>'check_in_time', '')), '')::timestamptz,
    v_existing.check_in_at,
    (v_date::text || ' 10:00:00+05:30')::timestamptz
  );

  IF v_status = 'checked_out' THEN
    v_check_out_at := coalesce(
      nullif(btrim(coalesce(p_override->>'check_out_time', '')), '')::timestamptz,
      CASE
        WHEN v_existing.check_out_at IS NOT NULL AND v_existing.check_out_at > v_check_in_at
        THEN v_existing.check_out_at
        ELSE v_check_in_at + make_interval(mins => greatest(1, v_confirmed_mins + v_break_mins))
      END
    );
    IF v_check_out_at <= v_check_in_at THEN
      RAISE EXCEPTION 'check_out_time must be strictly after check_in_time' USING ERRCODE = '22023';
    END IF;
    v_db_status := CASE v_day_type
      WHEN 'weekly_off' THEN 'weekly_off_worked'
      WHEN 'official_holiday' THEN 'holiday_worked'
      ELSE 'present'
    END;
  ELSE
    v_check_out_at := NULL;
    v_db_status := 'in_progress';
  END IF;

  IF v_status = 'on_break' THEN
    v_break_start_at := coalesce(v_existing.break_start_at, v_check_in_at);
    v_break_end_at := NULL;
  ELSIF v_break_mins > 0 THEN
    v_break_start_at := coalesce(v_existing.break_start_at, v_check_in_at);
    v_break_end_at := coalesce(v_existing.break_end_at, v_check_out_at, v_now);
  ELSE
    v_break_start_at := NULL;
    v_break_end_at := NULL;
  END IF;

  IF v_status = 'on_official_work' THEN
    v_visit_start_at := coalesce(v_existing.office_visit_start_at, v_check_in_at);
    v_visit_end_at := NULL;
  ELSIF v_visit_mins > 0 THEN
    v_visit_start_at := coalesce(v_existing.office_visit_start_at, v_check_in_at);
    v_visit_end_at := coalesce(v_existing.office_visit_end_at, v_check_out_at, v_now);
  ELSE
    v_visit_start_at := NULL;
    v_visit_end_at := NULL;
  END IF;

  v_has_approved_visit := v_visit_mins > 0;

  INSERT INTO public."Attendance" (
    emp_id, office_id, attendance_date, attendance_stauts,
    check_in, check_out, check_in_at, check_out_at,
    break_start_at, break_end_at, break_duration,
    office_visit_start_at, office_visit_end_at, office_visit_duration,
    office_visit_review_status, office_visit_reviewed_by, office_visit_reviewed_at, office_visit_rejection_reason,
    regular_work_duration, total_work_duration, total_overtime_duration,
    working_hours, late_duration, early_exit_duration,
    day_type, finalized_at, updated_at
  ) VALUES (
    v_emp_id, v_office_id, v_date, v_db_status,
    true, (v_status = 'checked_out'), v_check_in_at, v_check_out_at,
    v_break_start_at, v_break_end_at, v_break_mins,
    v_visit_start_at, v_visit_end_at, v_visit_mins,
    CASE WHEN v_has_approved_visit THEN 'approved' ELSE NULL END,
    CASE WHEN v_has_approved_visit THEN a."user_Id" ELSE NULL END,
    CASE WHEN v_has_approved_visit THEN v_now ELSE NULL END,
    NULL,
    v_office_mins, v_confirmed_mins, coalesce(v_existing.total_overtime_duration, 0),
    round((v_confirmed_mins::numeric / 60), 2),
    coalesce(v_existing.late_duration, 0), coalesce(v_existing.early_exit_duration, 0),
    v_day_type, CASE WHEN v_status = 'checked_out' THEN v_now ELSE NULL END, v_now
  )
  ON CONFLICT (emp_id, attendance_date) DO UPDATE SET
    office_id = EXCLUDED.office_id,
    attendance_stauts = EXCLUDED.attendance_stauts,
    check_in = true,
    check_out = EXCLUDED.check_out,
    check_in_at = EXCLUDED.check_in_at,
    check_out_at = EXCLUDED.check_out_at,
    break_start_at = EXCLUDED.break_start_at,
    break_end_at = EXCLUDED.break_end_at,
    break_duration = EXCLUDED.break_duration,
    office_visit_start_at = EXCLUDED.office_visit_start_at,
    office_visit_end_at = EXCLUDED.office_visit_end_at,
    office_visit_duration = EXCLUDED.office_visit_duration,
    office_visit_review_status = EXCLUDED.office_visit_review_status,
    office_visit_reviewed_by = EXCLUDED.office_visit_reviewed_by,
    office_visit_reviewed_at = EXCLUDED.office_visit_reviewed_at,
    office_visit_rejection_reason = NULL,
    regular_work_duration = EXCLUDED.regular_work_duration,
    total_work_duration = EXCLUDED.total_work_duration,
    working_hours = EXCLUDED.working_hours,
    day_type = EXCLUDED.day_type,
    finalized_at = EXCLUDED.finalized_at,
    updated_at = v_now
  RETURNING * INTO v_att;

  RETURN jsonb_build_object(
    'success', true,
    'attendance', to_jsonb(v_att) || jsonb_build_object(
      'id', v_att.attendance_id,
      'employee_id', v_emp_id,
      'status', v_status,
      'active_status', v_status,
      'attendance_status', v_att.attendance_stauts,
      'check_in_time', v_att.check_in_at,
      'check_out_time', v_att.check_out_at,
      'office_working_minutes', v_office_mins,
      'approved_official_work_minutes', v_visit_mins,
      'actual_break_minutes', v_break_mins,
      'confirmed_working_minutes', v_confirmed_mins,
      'admin_remarks', v_remarks
    )
  );
END;
$$;
