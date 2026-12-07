-- ============================================================================
-- Multi-Visit Field Work / Office Visit Support (Existing RPCs Updated In-Place)
-- No new RPC functions or new triggers are created: all logic lives in
-- public."OfficeVisit" + the existing attendance/queue/calendar/outbox functions.
-- ============================================================================

-- 1. Child table storing each individual Field Work / Office Visit interval
CREATE TABLE IF NOT EXISTS public."OfficeVisit" (
  visit_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  attendance_id uuid NOT NULL REFERENCES public."Attendance"(attendance_id) ON DELETE CASCADE,
  emp_id uuid NOT NULL REFERENCES public."Employee"(emp_id),
  office_id uuid NOT NULL REFERENCES public."Office"(office_id),
  attendance_date date NOT NULL,
  start_at timestamp with time zone NOT NULL,
  end_at timestamp with time zone NULL,
  duration_minutes integer NOT NULL DEFAULT 0 CHECK (duration_minutes >= 0),
  reason text NOT NULL,
  review_status text NULL CHECK (review_status IS NULL OR review_status IN ('pending', 'approved', 'rejected')),
  reviewed_by uuid NULL REFERENCES public."User"("user_Id"),
  reviewed_at timestamp with time zone NULL,
  rejection_reason text NULL,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT office_visit_end_after_start CHECK (end_at IS NULL OR end_at >= start_at),
  CONSTRAINT office_visit_child_review_coherence CHECK (
    (review_status IS NULL AND reviewed_by IS NULL AND reviewed_at IS NULL AND rejection_reason IS NULL)
    OR (review_status = 'pending' AND reviewed_by IS NULL AND reviewed_at IS NULL AND rejection_reason IS NULL)
    OR (review_status = 'approved' AND reviewed_by IS NOT NULL AND reviewed_at IS NOT NULL AND rejection_reason IS NULL)
    OR (review_status = 'rejected' AND reviewed_by IS NOT NULL AND reviewed_at IS NOT NULL AND nullif(btrim(rejection_reason), '') IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS idx_office_visit_attendance_start
  ON public."OfficeVisit" USING btree (attendance_id, start_at);

CREATE INDEX IF NOT EXISTS idx_office_visit_queue
  ON public."OfficeVisit" USING btree (office_id, review_status, attendance_date)
  WHERE (end_at IS NOT NULL);

-- Prevent concurrent overlapping visits for the same attendance day
CREATE UNIQUE INDEX IF NOT EXISTS ux_office_visit_one_open_per_attendance
  ON public."OfficeVisit" (attendance_id)
  WHERE (end_at IS NULL);

ALTER TABLE public."OfficeVisit" ENABLE ROW LEVEL SECURITY;

-- 2. Idempotent backfill of existing single-visit rows into public."OfficeVisit"
INSERT INTO public."OfficeVisit" (
  visit_id,
  attendance_id,
  emp_id,
  office_id,
  attendance_date,
  start_at,
  end_at,
  duration_minutes,
  reason,
  review_status,
  reviewed_by,
  reviewed_at,
  rejection_reason,
  created_at,
  updated_at
)
SELECT
  t.attendance_id,
  t.attendance_id,
  t.emp_id,
  t.office_id,
  t.attendance_date,
  t.office_visit_start_at,
  t.office_visit_end_at,
  CASE
    WHEN t.office_visit_end_at IS NOT NULL THEN greatest(0, coalesce(t.office_visit_duration, 0)::integer)
    ELSE 0
  END,
  coalesce(nullif(btrim(coalesce(t.office_visit_reason, '')), ''), 'Field Work / Office Visit'),
  CASE
    WHEN t.office_visit_end_at IS NULL THEN NULL
    ELSE coalesce(t.office_visit_review_status, 'pending')
  END,
  CASE
    WHEN t.office_visit_end_at IS NOT NULL AND t.office_visit_review_status IN ('approved', 'rejected')
    THEN t.office_visit_reviewed_by
    ELSE NULL
  END,
  CASE
    WHEN t.office_visit_end_at IS NOT NULL AND t.office_visit_review_status IN ('approved', 'rejected')
    THEN t.office_visit_reviewed_at
    ELSE NULL
  END,
  CASE
    WHEN t.office_visit_end_at IS NOT NULL AND t.office_visit_review_status = 'rejected'
    THEN t.office_visit_rejection_reason
    ELSE NULL
  END,
  coalesce(t.office_visit_start_at, t.updated_at, now()),
  coalesce(t.updated_at, now())
FROM public."Attendance" t
WHERE t.office_visit_start_at IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM public."OfficeVisit" ov WHERE ov.attendance_id = t.attendance_id
  )
ON CONFLICT (visit_id) DO NOTHING;

-- 3. Update existing attendance_mark_event(p_event, p_reason)
CREATE OR REPLACE FUNCTION public.attendance_mark_event(p_event text, p_reason text DEFAULT NULL::text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
DECLARE
  a public."User"%ROWTYPE;
  v_att public."Attendance"%ROWTYPE;
  v_open_visit public."OfficeVisit"%ROWTYPE;
  v_new_visit public."OfficeVisit"%ROWTYPE;
  v_now timestamptz := clock_timestamp();
  v_minutes integer;
  v_reason text;
  v_has_open_visit boolean := false;
BEGIN
  a := public._attendance_actor();
  IF a.user_role NOT IN ('admin', 'employee') THEN
    RAISE EXCEPTION 'Employee account required' USING ERRCODE = '42501';
  END IF;
  IF p_event IS NULL OR p_event NOT IN ('break_start', 'break_end', 'office_visit_start', 'office_visit_end') THEN
    RAISE EXCEPTION 'Invalid attendance event' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_att FROM public."Attendance"
  WHERE emp_id = a."user_Id" AND check_in = true AND check_out = false AND check_in_at IS NOT NULL
  ORDER BY check_in_at DESC LIMIT 1 FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'No open attendance' USING ERRCODE = 'P0002';
  END IF;
  IF v_now - v_att.check_in_at > interval '24 hours' THEN
    RAISE EXCEPTION 'Open attendance older than 24h; manual resolution required' USING ERRCODE = '22023';
  END IF;

  -- Backfill legacy single visit row if needed before mutating visits
  IF v_att.office_visit_start_at IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public."OfficeVisit" ov WHERE ov.attendance_id = v_att.attendance_id
  ) THEN
    INSERT INTO public."OfficeVisit" (
      visit_id, attendance_id, emp_id, office_id, attendance_date,
      start_at, end_at, duration_minutes, reason, review_status,
      reviewed_by, reviewed_at, rejection_reason, created_at, updated_at
    ) VALUES (
      v_att.attendance_id, v_att.attendance_id, v_att.emp_id, v_att.office_id, v_att.attendance_date,
      v_att.office_visit_start_at, v_att.office_visit_end_at,
      CASE WHEN v_att.office_visit_end_at IS NOT NULL THEN greatest(0, coalesce(v_att.office_visit_duration, 0)::integer) ELSE 0 END,
      coalesce(nullif(btrim(coalesce(v_att.office_visit_reason, '')), ''), 'Field Work / Office Visit'),
      CASE WHEN v_att.office_visit_end_at IS NULL THEN NULL ELSE coalesce(v_att.office_visit_review_status, 'pending') END,
      CASE WHEN v_att.office_visit_end_at IS NOT NULL AND v_att.office_visit_review_status IN ('approved', 'rejected') THEN v_att.office_visit_reviewed_by ELSE NULL END,
      CASE WHEN v_att.office_visit_end_at IS NOT NULL AND v_att.office_visit_review_status IN ('approved', 'rejected') THEN v_att.office_visit_reviewed_at ELSE NULL END,
      CASE WHEN v_att.office_visit_end_at IS NOT NULL AND v_att.office_visit_review_status = 'rejected' THEN v_att.office_visit_rejection_reason ELSE NULL END,
      v_att.office_visit_start_at, coalesce(v_att.updated_at, v_now)
    )
    ON CONFLICT (visit_id) DO NOTHING;
  END IF;

  IF p_event = 'office_visit_start' THEN
    v_reason := public._attendance_reason(p_reason);
  ELSIF nullif(btrim(coalesce(p_reason, '')), '') IS NOT NULL THEN
    RAISE EXCEPTION 'Reason is accepted only when starting an office visit' USING ERRCODE = '22023';
  END IF;

  v_has_open_visit := EXISTS (
    SELECT 1 FROM public."OfficeVisit" ov
    WHERE ov.attendance_id = v_att.attendance_id AND ov.end_at IS NULL
  );

  IF p_event = 'break_start' THEN
    IF v_att.break_start_at IS NOT NULL OR v_has_open_visit THEN
      RAISE EXCEPTION 'Break already recorded or office visit open' USING ERRCODE = '23514';
    END IF;
    UPDATE public."Attendance" SET break_start_at = v_now, updated_at = v_now WHERE attendance_id = v_att.attendance_id;

  ELSIF p_event = 'break_end' THEN
    IF v_att.break_start_at IS NULL OR v_att.break_end_at IS NOT NULL THEN
      RAISE EXCEPTION 'No unclosed break' USING ERRCODE = '23514';
    END IF;
    v_minutes := greatest(0, floor(extract(epoch FROM (v_now - v_att.break_start_at)) / 60)::int);
    UPDATE public."Attendance" SET break_end_at = v_now, break_duration = v_minutes, updated_at = v_now WHERE attendance_id = v_att.attendance_id;

  ELSIF p_event = 'office_visit_start' THEN
    IF v_has_open_visit OR (v_att.break_start_at IS NOT NULL AND v_att.break_end_at IS NULL) THEN
      RAISE EXCEPTION 'An office visit is already active or break is open' USING ERRCODE = '23514';
    END IF;

    INSERT INTO public."OfficeVisit" (
      attendance_id, emp_id, office_id, attendance_date,
      start_at, end_at, duration_minutes, reason, review_status,
      created_at, updated_at
    ) VALUES (
      v_att.attendance_id, v_att.emp_id, v_att.office_id, v_att.attendance_date,
      v_now, NULL, 0, v_reason, NULL,
      v_now, v_now
    )
    RETURNING * INTO v_new_visit;

    UPDATE public."Attendance" t
    SET
      office_visit_start_at = s.open_start,
      office_visit_end_at = NULL,
      office_vist_start_time = (s.open_start AT TIME ZONE 'Asia/Kolkata')::time,
      office_vist_end_time = NULL,
      office_visit_reason = s.open_reason,
      office_visit_duration = s.total_mins,
      office_visit_review_status = CASE
        WHEN s.pending_cnt > 0 THEN 'pending'
        WHEN s.approved_cnt > 0 THEN 'approved'
        WHEN s.rejected_cnt > 0 THEN 'rejected'
        ELSE NULL
      END,
      office_visit_reviewed_by = CASE
        WHEN s.pending_cnt > 0 THEN NULL
        WHEN s.approved_cnt > 0 THEN s.app_rev_by
        WHEN s.rejected_cnt > 0 THEN s.rej_rev_by
        ELSE NULL
      END,
      office_visit_reviewed_at = CASE
        WHEN s.pending_cnt > 0 THEN NULL
        WHEN s.approved_cnt > 0 THEN coalesce(s.app_rev_at, v_now)
        WHEN s.rejected_cnt > 0 THEN coalesce(s.rej_rev_at, v_now)
        ELSE NULL
      END,
      office_visit_rejection_reason = CASE
        WHEN s.pending_cnt > 0 OR s.approved_cnt > 0 THEN NULL
        WHEN s.rejected_cnt > 0 THEN s.rej_reason
        ELSE NULL
      END,
      updated_at = v_now
    FROM (
      SELECT
        (SELECT ov1.start_at FROM public."OfficeVisit" ov1 WHERE ov1.attendance_id = v_att.attendance_id AND ov1.end_at IS NULL ORDER BY ov1.start_at DESC LIMIT 1) AS open_start,
        (SELECT ov1.reason FROM public."OfficeVisit" ov1 WHERE ov1.attendance_id = v_att.attendance_id AND ov1.end_at IS NULL ORDER BY ov1.start_at DESC LIMIT 1) AS open_reason,
        coalesce(sum(duration_minutes) FILTER (WHERE end_at IS NOT NULL), 0)::integer AS total_mins,
        count(*) FILTER (WHERE end_at IS NOT NULL AND review_status = 'pending')::integer AS pending_cnt,
        count(*) FILTER (WHERE end_at IS NOT NULL AND review_status = 'approved')::integer AS approved_cnt,
        count(*) FILTER (WHERE end_at IS NOT NULL AND review_status = 'rejected')::integer AS rejected_cnt,
        (SELECT ov2.reviewed_by FROM public."OfficeVisit" ov2 WHERE ov2.attendance_id = v_att.attendance_id AND ov2.end_at IS NOT NULL AND ov2.review_status = 'approved' ORDER BY ov2.reviewed_at DESC NULLS LAST, ov2.start_at DESC LIMIT 1) AS app_rev_by,
        (SELECT ov2.reviewed_at FROM public."OfficeVisit" ov2 WHERE ov2.attendance_id = v_att.attendance_id AND ov2.end_at IS NOT NULL AND ov2.review_status = 'approved' ORDER BY ov2.reviewed_at DESC NULLS LAST, ov2.start_at DESC LIMIT 1) AS app_rev_at,
        (SELECT ov3.reviewed_by FROM public."OfficeVisit" ov3 WHERE ov3.attendance_id = v_att.attendance_id AND ov3.end_at IS NOT NULL AND ov3.review_status = 'rejected' ORDER BY ov3.reviewed_at DESC NULLS LAST, ov3.start_at DESC LIMIT 1) AS rej_rev_by,
        (SELECT ov3.reviewed_at FROM public."OfficeVisit" ov3 WHERE ov3.attendance_id = v_att.attendance_id AND ov3.end_at IS NOT NULL AND ov3.review_status = 'rejected' ORDER BY ov3.reviewed_at DESC NULLS LAST, ov3.start_at DESC LIMIT 1) AS rej_rev_at,
        (SELECT ov3.rejection_reason FROM public."OfficeVisit" ov3 WHERE ov3.attendance_id = v_att.attendance_id AND ov3.end_at IS NOT NULL AND ov3.review_status = 'rejected' ORDER BY ov3.reviewed_at DESC NULLS LAST, ov3.start_at DESC LIMIT 1) AS rej_reason
      FROM public."OfficeVisit"
      WHERE attendance_id = v_att.attendance_id
    ) s
    WHERE t.attendance_id = v_att.attendance_id;

    RETURN jsonb_build_object(
      'success', true,
      'attendance_id', v_att.attendance_id,
      'visit_id', v_new_visit.visit_id,
      'event', p_event,
      'event_at', v_now,
      'reason', v_reason
    );

  ELSE
    SELECT * INTO v_open_visit
    FROM public."OfficeVisit"
    WHERE attendance_id = v_att.attendance_id AND end_at IS NULL
    ORDER BY start_at DESC
    LIMIT 1
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'No unclosed office visit' USING ERRCODE = '23514';
    END IF;

    v_minutes := greatest(0, floor(extract(epoch FROM (v_now - v_open_visit.start_at)) / 60)::int);

    UPDATE public."OfficeVisit"
    SET
      end_at = v_now,
      duration_minutes = v_minutes,
      review_status = 'pending',
      reviewed_by = NULL,
      reviewed_at = NULL,
      rejection_reason = NULL,
      updated_at = v_now
    WHERE visit_id = v_open_visit.visit_id;

    UPDATE public."Attendance" t
    SET
      office_visit_start_at = s.last_start,
      office_visit_end_at = s.last_end,
      office_vist_start_time = (s.last_start AT TIME ZONE 'Asia/Kolkata')::time,
      office_vist_end_time = (s.last_end AT TIME ZONE 'Asia/Kolkata')::time,
      office_visit_reason = s.last_reason,
      office_visit_duration = s.total_mins,
      office_visit_review_status = 'pending',
      office_visit_reviewed_by = NULL,
      office_visit_reviewed_at = NULL,
      office_visit_rejection_reason = NULL,
      updated_at = v_now
    FROM (
      SELECT
        (SELECT ov1.start_at FROM public."OfficeVisit" ov1 WHERE ov1.attendance_id = v_att.attendance_id AND ov1.end_at IS NOT NULL ORDER BY ov1.start_at DESC LIMIT 1) AS last_start,
        (SELECT ov1.end_at FROM public."OfficeVisit" ov1 WHERE ov1.attendance_id = v_att.attendance_id AND ov1.end_at IS NOT NULL ORDER BY ov1.start_at DESC LIMIT 1) AS last_end,
        (SELECT ov1.reason FROM public."OfficeVisit" ov1 WHERE ov1.attendance_id = v_att.attendance_id AND ov1.end_at IS NOT NULL ORDER BY ov1.start_at DESC LIMIT 1) AS last_reason,
        coalesce(sum(duration_minutes) FILTER (WHERE end_at IS NOT NULL), 0)::integer AS total_mins
      FROM public."OfficeVisit"
      WHERE attendance_id = v_att.attendance_id
    ) s
    WHERE t.attendance_id = v_att.attendance_id;

    RETURN jsonb_build_object(
      'success', true,
      'attendance_id', v_att.attendance_id,
      'visit_id', v_open_visit.visit_id,
      'event', p_event,
      'event_at', v_now,
      'duration_minutes', v_minutes,
      'reason', v_open_visit.reason
    );
  END IF;

  RETURN jsonb_build_object(
    'success', true,
    'attendance_id', v_att.attendance_id,
    'event', p_event,
    'event_at', v_now,
    'reason', v_reason
  );
END;
$$;

-- 4. Update existing attendance_review_office_visit(p_attendance_id, p_decision, p_reason)
CREATE OR REPLACE FUNCTION public.attendance_review_office_visit(p_attendance_id uuid, p_decision text, p_reason text DEFAULT NULL::text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
DECLARE
  a public."User"%ROWTYPE;
  v_visit public."OfficeVisit"%ROWTYPE;
  v_att public."Attendance"%ROWTYPE;
  v_decision text := lower(btrim(coalesce(p_decision, '')));
  v_rejection text;
  v_msg text;
  v_now timestamptz := clock_timestamp();
BEGIN
  a := public._attendance_actor();
  IF a.user_role NOT IN ('admin', 'super_admin') THEN
    RAISE EXCEPTION 'Admin or Super Admin required' USING ERRCODE = '42501';
  END IF;
  IF p_attendance_id IS NULL OR v_decision NOT IN ('approved', 'rejected') THEN
    RAISE EXCEPTION 'Visit or Attendance ID and approved/rejected decision required' USING ERRCODE = '22023';
  END IF;

  IF v_decision = 'rejected' THEN
    v_rejection := public._attendance_reason(p_reason);
  ELSIF nullif(btrim(coalesce(p_reason, '')), '') IS NOT NULL THEN
    RAISE EXCEPTION 'Approval does not accept a reason' USING ERRCODE = '22023';
  END IF;

  -- Try matching by exact visit_id first
  SELECT * INTO v_visit
  FROM public."OfficeVisit"
  WHERE visit_id = p_attendance_id
  FOR UPDATE;

  IF NOT FOUND THEN
    -- Fallback: caller passed attendance_id; ensure legacy single visit is backfilled and pick pending visit
    SELECT * INTO v_att FROM public."Attendance" WHERE attendance_id = p_attendance_id FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Attendance not found' USING ERRCODE = 'P0002';
    END IF;

    IF v_att.office_visit_start_at IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM public."OfficeVisit" ov WHERE ov.attendance_id = v_att.attendance_id
    ) THEN
      INSERT INTO public."OfficeVisit" (
        visit_id, attendance_id, emp_id, office_id, attendance_date,
        start_at, end_at, duration_minutes, reason, review_status,
        reviewed_by, reviewed_at, rejection_reason, created_at, updated_at
      ) VALUES (
        v_att.attendance_id, v_att.attendance_id, v_att.emp_id, v_att.office_id, v_att.attendance_date,
        v_att.office_visit_start_at, v_att.office_visit_end_at,
        CASE WHEN v_att.office_visit_end_at IS NOT NULL THEN greatest(0, coalesce(v_att.office_visit_duration, 0)::integer) ELSE 0 END,
        coalesce(nullif(btrim(coalesce(v_att.office_visit_reason, '')), ''), 'Field Work / Office Visit'),
        CASE WHEN v_att.office_visit_end_at IS NULL THEN NULL ELSE coalesce(v_att.office_visit_review_status, 'pending') END,
        CASE WHEN v_att.office_visit_end_at IS NOT NULL AND v_att.office_visit_review_status IN ('approved', 'rejected') THEN v_att.office_visit_reviewed_by ELSE NULL END,
        CASE WHEN v_att.office_visit_end_at IS NOT NULL AND v_att.office_visit_review_status IN ('approved', 'rejected') THEN v_att.office_visit_reviewed_at ELSE NULL END,
        CASE WHEN v_att.office_visit_end_at IS NOT NULL AND v_att.office_visit_review_status = 'rejected' THEN v_att.office_visit_rejection_reason ELSE NULL END,
        v_att.office_visit_start_at, coalesce(v_att.updated_at, v_now)
      )
      ON CONFLICT (visit_id) DO NOTHING;
    END IF;

    SELECT * INTO v_visit
    FROM public."OfficeVisit"
    WHERE attendance_id = p_attendance_id
    ORDER BY (CASE WHEN review_status = 'pending' THEN 0 ELSE 1 END), start_at ASC
    LIMIT 1
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Office visit must be completed before review' USING ERRCODE = '23514';
    END IF;
  END IF;

  IF v_visit.start_at IS NULL OR v_visit.end_at IS NULL THEN
    RAISE EXCEPTION 'Office visit must be completed before review' USING ERRCODE = '23514';
  END IF;
  IF v_visit.review_status IS DISTINCT FROM 'pending' THEN
    RAISE EXCEPTION 'Office visit is not pending' USING ERRCODE = '23514';
  END IF;
  IF v_visit.emp_id = a."user_Id" THEN
    RAISE EXCEPTION 'Self-review is not allowed' USING ERRCODE = '42501';
  END IF;
  IF a.user_role = 'admin' AND NOT coalesce((
    a.office_id = v_visit.office_id OR EXISTS (
      SELECT 1 FROM public."AdminOffice" ao
      WHERE ao.admin_id = a."user_Id" AND ao.office_id = v_visit.office_id
    )
  ), false) THEN
    RAISE EXCEPTION 'Office is not assigned to reviewer' USING ERRCODE = '42501';
  END IF;

  UPDATE public."OfficeVisit"
  SET
    review_status = v_decision,
    reviewed_by = a."user_Id",
    reviewed_at = v_now,
    rejection_reason = v_rejection,
    updated_at = v_now
  WHERE visit_id = v_visit.visit_id;

  -- Sync parent Attendance review & total fields inline
  UPDATE public."Attendance" t
  SET
    office_visit_duration = s.total_mins,
    office_visit_review_status = CASE
      WHEN s.pending_cnt > 0 THEN 'pending'
      WHEN s.approved_cnt > 0 THEN 'approved'
      WHEN s.rejected_cnt > 0 THEN 'rejected'
      ELSE NULL
    END,
    office_visit_reviewed_by = CASE
      WHEN s.pending_cnt > 0 THEN NULL
      WHEN s.approved_cnt > 0 THEN s.app_rev_by
      WHEN s.rejected_cnt > 0 THEN s.rej_rev_by
      ELSE NULL
    END,
    office_visit_reviewed_at = CASE
      WHEN s.pending_cnt > 0 THEN NULL
      WHEN s.approved_cnt > 0 THEN coalesce(s.app_rev_at, v_now)
      WHEN s.rejected_cnt > 0 THEN coalesce(s.rej_rev_at, v_now)
      ELSE NULL
    END,
    office_visit_rejection_reason = CASE
      WHEN s.pending_cnt > 0 OR s.approved_cnt > 0 THEN NULL
      WHEN s.rejected_cnt > 0 THEN s.rej_reason
      ELSE NULL
    END,
    updated_at = v_now
  FROM (
    SELECT
      coalesce(sum(duration_minutes) FILTER (WHERE end_at IS NOT NULL), 0)::integer AS total_mins,
      count(*) FILTER (WHERE end_at IS NOT NULL AND review_status = 'pending')::integer AS pending_cnt,
      count(*) FILTER (WHERE end_at IS NOT NULL AND review_status = 'approved')::integer AS approved_cnt,
      count(*) FILTER (WHERE end_at IS NOT NULL AND review_status = 'rejected')::integer AS rejected_cnt,
      (SELECT ov2.reviewed_by FROM public."OfficeVisit" ov2 WHERE ov2.attendance_id = v_visit.attendance_id AND ov2.end_at IS NOT NULL AND ov2.review_status = 'approved' ORDER BY ov2.reviewed_at DESC NULLS LAST, ov2.start_at DESC LIMIT 1) AS app_rev_by,
      (SELECT ov2.reviewed_at FROM public."OfficeVisit" ov2 WHERE ov2.attendance_id = v_visit.attendance_id AND ov2.end_at IS NOT NULL AND ov2.review_status = 'approved' ORDER BY ov2.reviewed_at DESC NULLS LAST, ov2.start_at DESC LIMIT 1) AS app_rev_at,
      (SELECT ov3.reviewed_by FROM public."OfficeVisit" ov3 WHERE ov3.attendance_id = v_visit.attendance_id AND ov3.end_at IS NOT NULL AND ov3.review_status = 'rejected' ORDER BY ov3.reviewed_at DESC NULLS LAST, ov3.start_at DESC LIMIT 1) AS rej_rev_by,
      (SELECT ov3.reviewed_at FROM public."OfficeVisit" ov3 WHERE ov3.attendance_id = v_visit.attendance_id AND ov3.end_at IS NOT NULL AND ov3.review_status = 'rejected' ORDER BY ov3.reviewed_at DESC NULLS LAST, ov3.start_at DESC LIMIT 1) AS rej_rev_at,
      (SELECT ov3.rejection_reason FROM public."OfficeVisit" ov3 WHERE ov3.attendance_id = v_visit.attendance_id AND ov3.end_at IS NOT NULL AND ov3.review_status = 'rejected' ORDER BY ov3.reviewed_at DESC NULLS LAST, ov3.start_at DESC LIMIT 1) AS rej_reason
    FROM public."OfficeVisit"
    WHERE attendance_id = v_visit.attendance_id
  ) s
  WHERE t.attendance_id = v_visit.attendance_id;

  -- Enqueue per-visit NotificationOutbox directly (uses existing _outbox_sender_name)
  v_msg := CASE
    WHEN v_decision = 'rejected' AND nullif(btrim(coalesce(v_rejection, '')), '') IS NOT NULL
      THEN format('Your field work / office visit was rejected. Reason: %s', v_rejection)
    ELSE format('Your field work / office visit has been %s.', v_decision)
  END;

  INSERT INTO public."NotificationOutbox" (
    dedup_key, event_type, title, message, sender_id, sender_name,
    office_id, target_scope, target_emp_id, target_emp_ids,
    reference_id, metadata
  )
  VALUES (
    'office_visit_item:' || v_visit.visit_id::text || ':' || v_decision,
    'office_visit',
    CASE WHEN v_decision = 'approved' THEN 'Field Work / Office Visit Approved' ELSE 'Field Work / Office Visit Rejected' END,
    v_msg,
    a."user_Id",
    public._outbox_sender_name(a."user_Id", v_visit.office_id),
    v_visit.office_id,
    'employees',
    v_visit.emp_id,
    ARRAY[v_visit.emp_id],
    v_visit.visit_id::text,
    jsonb_build_object(
      'visit_id', v_visit.visit_id,
      'attendance_id', v_visit.attendance_id,
      'status', v_decision,
      'reason', v_rejection,
      'office_visit_duration', v_visit.duration_minutes,
      'attendance_date', v_visit.attendance_date
    )
  )
  ON CONFLICT (dedup_key) DO NOTHING;

  RETURN jsonb_build_object(
    'success', true,
    'visit_id', v_visit.visit_id,
    'attendance_id', v_visit.attendance_id,
    'status', v_decision,
    'reviewer_id', a."user_Id",
    'rejection_reason', v_rejection
  );
END;
$$;

-- 5. Update existing get_office_visit_queue(p_office_id, p_status)
CREATE OR REPLACE FUNCTION public.get_office_visit_queue(p_office_id uuid DEFAULT NULL::uuid, p_status text DEFAULT 'pending'::text) RETURNS jsonb
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
DECLARE
  a public."User"%ROWTYPE;
  v_status text := lower(btrim(coalesce(p_status, '')));
  v_items jsonb;
BEGIN
  a := public._attendance_actor();
  IF a.user_role NOT IN ('admin', 'super_admin') THEN
    RAISE EXCEPTION 'Admin role required' USING ERRCODE = '42501';
  END IF;
  IF v_status NOT IN ('pending', 'approved', 'rejected', 'all') THEN
    RAISE EXCEPTION 'Invalid status filter' USING ERRCODE = '22023';
  END IF;
  IF a.user_role = 'admin' AND p_office_id IS NOT NULL AND NOT coalesce((
    a.office_id = p_office_id OR EXISTS (
      SELECT 1 FROM public."AdminOffice" ao
      WHERE ao.admin_id = a."user_Id" AND ao.office_id = p_office_id
    )
  ), false) THEN
    RAISE EXCEPTION 'Office not assigned' USING ERRCODE = '42501';
  END IF;

  SELECT coalesce(jsonb_agg(to_jsonb(v) ORDER BY v.attendance_date DESC, v.office_visit_start_at DESC), '[]'::jsonb)
  INTO v_items
  FROM (
    SELECT
      ov.visit_id AS id,
      ov.visit_id,
      ov.attendance_id,
      ov.emp_id,
      ov.office_id,
      ov.attendance_date,
      ov.start_at AS office_visit_start_at,
      ov.end_at AS office_visit_end_at,
      ov.duration_minutes AS office_visit_duration,
      ov.reason AS office_visit_reason,
      ov.review_status AS office_visit_review_status,
      ov.reviewed_by AS office_visit_reviewed_by,
      ov.reviewed_at AS office_visit_reviewed_at,
      ov.rejection_reason AS office_visit_rejection_reason
    FROM public."OfficeVisit" ov
    WHERE ov.end_at IS NOT NULL
      AND (p_office_id IS NULL OR ov.office_id = p_office_id)
      AND (v_status = 'all' OR ov.review_status = v_status)
      AND (
        a.user_role = 'super_admin'
        OR ov.office_id = a.office_id
        OR EXISTS (
          SELECT 1 FROM public."AdminOffice" ao
          WHERE ao.admin_id = a."user_Id" AND ao.office_id = ov.office_id
        )
      )
    UNION ALL
    SELECT
      t.attendance_id AS id,
      t.attendance_id AS visit_id,
      t.attendance_id,
      t.emp_id,
      t.office_id,
      t.attendance_date,
      t.office_visit_start_at,
      t.office_visit_end_at,
      coalesce(t.office_visit_duration, 0)::integer AS office_visit_duration,
      t.office_visit_reason,
      t.office_visit_review_status,
      t.office_visit_reviewed_by,
      t.office_visit_reviewed_at,
      t.office_visit_rejection_reason
    FROM public."Attendance" t
    WHERE t.office_visit_start_at IS NOT NULL
      AND t.office_visit_end_at IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM public."OfficeVisit" ov WHERE ov.attendance_id = t.attendance_id
      )
      AND (p_office_id IS NULL OR t.office_id = p_office_id)
      AND (v_status = 'all' OR t.office_visit_review_status = v_status)
      AND (
        a.user_role = 'super_admin'
        OR t.office_id = a.office_id
        OR EXISTS (
          SELECT 1 FROM public."AdminOffice" ao
          WHERE ao.admin_id = a."user_Id" AND ao.office_id = t.office_id
        )
      )
  ) v;

  RETURN jsonb_build_object(
    'success', true,
    'office_visits', v_items,
    'count', jsonb_array_length(v_items)
  );
END;
$$;

-- 6. Update existing get_attendance_calendar(p_emp_id, p_from, p_to)
CREATE OR REPLACE FUNCTION public.get_attendance_calendar(p_emp_id uuid, p_from date, p_to date) RETURNS jsonb
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
DECLARE
  a public."User"%ROWTYPE;
  v_emp public."Employee"%ROWTYPE;
  v_json jsonb;
  v_summary jsonb;
BEGIN
  a := public._attendance_actor();
  IF p_emp_id IS NULL OR p_from IS NULL OR p_to IS NULL OR p_to < p_from
     OR p_to - p_from > 366 THEN
    RAISE EXCEPTION 'Valid employee and date range (max 367 days inclusive) required'
      USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_emp FROM public."Employee" WHERE emp_id = p_emp_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Employee not found' USING ERRCODE = 'P0002';
  END IF;

  IF a.user_role = 'employee' AND a."user_Id" <> p_emp_id THEN
    RAISE EXCEPTION 'Employees can access only their own attendance' USING ERRCODE = '42501';
  END IF;

  IF a.user_role = 'admin' AND a."user_Id" <> p_emp_id AND NOT coalesce((
    a.office_id = v_emp.emp_official_id OR EXISTS (
      SELECT 1 FROM public."AdminOffice" ao
      WHERE ao.admin_id = a."user_Id" AND ao.office_id = v_emp.emp_official_id
    )
  ), false) THEN
    RAISE EXCEPTION 'Employee office not assigned to Admin' USING ERRCODE = '42501';
  END IF;

  IF a.user_role NOT IN ('super_admin', 'admin', 'employee') THEN
    RAISE EXCEPTION 'Not authorized' USING ERRCODE = '42501';
  END IF;

  WITH days AS (
    SELECT d::date AS day
    FROM generate_series(p_from::timestamp, p_to::timestamp, interval '1 day') d
  ),
  classified AS (
    SELECT
      d.day,
      att.attendance_id,
      att.emp_id,
      att.attendance_date,
      att.attendance_stauts,
      att.attendance_stauts AS attendance_status,
      att.office_id AS actual_office_id,
      att.check_in,
      att.check_out,
      att.check_in_at,
      att.check_out_at,
      att.break_start_at,
      att.break_end_at,
      att.break_duration,
      att.schedule_break_start_at,
      att.schedule_break_end_at,
      att.office_visit_reason,
      att.office_visit_review_status,
      att.office_visit_rejection_reason,
      att.office_visit_start_at,
      att.office_visit_end_at,
      coalesce(ov.total_minutes, att.office_visit_duration, 0) AS office_visit_duration,
      coalesce(
        ov.approved_minutes,
        CASE WHEN att.office_visit_review_status = 'approved' THEN coalesce(att.office_visit_duration, 0) ELSE 0 END,
        0
      )::int AS approved_official_work_minutes,
      coalesce(
        ov.pending_minutes,
        CASE WHEN att.office_visit_review_status = 'pending' THEN coalesce(att.office_visit_duration, 0) ELSE 0 END,
        0
      )::int AS pending_official_work_minutes,
      coalesce(
        ov.rejected_minutes,
        CASE WHEN att.office_visit_review_status = 'rejected' THEN coalesce(att.office_visit_duration, 0) ELSE 0 END,
        0
      )::int AS rejected_official_work_minutes,
      coalesce(
        ov.visits,
        CASE
          WHEN att.office_visit_start_at IS NOT NULL THEN jsonb_build_array(
            jsonb_build_object(
              'visit_id', att.attendance_id,
              'id', att.attendance_id,
              'start_at', att.office_visit_start_at,
              'end_at', att.office_visit_end_at,
              'reason', att.office_visit_reason,
              'duration_minutes', coalesce(att.office_visit_duration, 0),
              'review_status', att.office_visit_review_status,
              'reviewed_by', att.office_visit_reviewed_by,
              'reviewed_at', att.office_visit_reviewed_at,
              'rejection_reason', att.office_visit_rejection_reason
            )
          )
          ELSE '[]'::jsonb
        END
      ) AS office_visits,
      att.office_vist_start_time,
      att.office_vist_end_time,
      att.working_hours,
      att.regular_work_duration,
      att.total_work_duration,
      att.total_overtime_duration,
      att.late_duration,
      att.early_exit_duration,
      att.schedule_start_at,
      att.schedule_end_at,
      att.finalized_at,
      att.updated_at,
      att.day_type AS actual_day_type,
      coalesce(att.office_id, v_emp.emp_official_id) AS office_id,
      CASE
        WHEN att.day_type IS NOT NULL THEN att.day_type
        ELSE public._attendance_day_type(v_emp.emp_official_id, d.day)
      END AS day_type,
      coalesce(ot.pending_minutes, 0) AS pending_overtime_minutes,
      coalesce(ot.approved_minutes, 0) AS approved_overtime_minutes,
      coalesce(ot.rejected_minutes, 0) AS rejected_overtime_minutes,
      CASE WHEN att.check_out THEN coalesce(att.regular_work_duration, 0) + coalesce(ot.approved_minutes, 0) END AS credited_work_minutes,
      CASE WHEN att.check_out AND coalesce(ot.pending_minutes, 0) = 0 THEN true ELSE false END AS overtime_review_complete,
      coalesce(ot.details, '[]'::jsonb) AS overtime_details,
      EXISTS (
        SELECT 1 FROM public."Leave" l
        WHERE l.emp_id = p_emp_id
          AND l.leave_status = 'approved'
          AND d.day BETWEEN l.leave_start_from AND l.leave_end_on
      ) AS has_approved_leave
    FROM days d
    LEFT JOIN public."Attendance" att
      ON att.emp_id = p_emp_id AND att.attendance_date = d.day
    LEFT JOIN LATERAL (
      SELECT
        sum(CASE WHEN overtime_status = 'pending' THEN overtime_duration ELSE 0 END)::int AS pending_minutes,
        sum(CASE WHEN overtime_status = 'approved' THEN overtime_duration ELSE 0 END)::int AS approved_minutes,
        sum(CASE WHEN overtime_status = 'rejected' THEN overtime_duration ELSE 0 END)::int AS rejected_minutes,
        jsonb_agg(
          jsonb_build_object(
            'overtime_id', o.overtime_id,
            'type', o.overtime_type,
            'minutes', o.overtime_duration,
            'status', o.overtime_status,
            'reason', o.overtime_reason,
            'rejection_reason', o.rejection_reason
          )
          ORDER BY o.overtime_start_time
        ) AS details
      FROM public."Overtime" o
      WHERE o.attendance_id = att.attendance_id
    ) ot ON TRUE
    LEFT JOIN LATERAL (
      SELECT
        sum(CASE WHEN v.end_at IS NOT NULL THEN v.duration_minutes ELSE 0 END)::int AS total_minutes,
        sum(CASE WHEN v.end_at IS NOT NULL AND v.review_status = 'approved' THEN v.duration_minutes ELSE 0 END)::int AS approved_minutes,
        sum(CASE WHEN v.end_at IS NOT NULL AND v.review_status = 'pending' THEN v.duration_minutes ELSE 0 END)::int AS pending_minutes,
        sum(CASE WHEN v.end_at IS NOT NULL AND v.review_status = 'rejected' THEN v.duration_minutes ELSE 0 END)::int AS rejected_minutes,
        jsonb_agg(
          jsonb_build_object(
            'visit_id', v.visit_id,
            'id', v.visit_id,
            'start_at', v.start_at,
            'end_at', v.end_at,
            'reason', v.reason,
            'duration_minutes', coalesce(v.duration_minutes, 0),
            'review_status', v.review_status,
            'reviewed_by', v.reviewed_by,
            'reviewed_at', v.reviewed_at,
            'rejection_reason', v.rejection_reason
          )
          ORDER BY v.start_at ASC, v.created_at ASC
        ) AS visits
      FROM public."OfficeVisit" v
      WHERE v.attendance_id = att.attendance_id
    ) ov ON TRUE
  ),
  resolved AS (
    SELECT
      c.*,
      CASE
        WHEN v_emp."emp_DOJ" IS NOT NULL AND c.day < v_emp."emp_DOJ" THEN 'not_joined'
        WHEN c.attendance_stauts = 'absent' THEN 'absent'
        WHEN c.attendance_id IS NOT NULL AND c.day_type = 'weekly_off' THEN 'weekly_off_worked'
        WHEN c.attendance_id IS NOT NULL AND c.day_type = 'official_holiday' THEN 'holiday_worked'
        WHEN c.attendance_id IS NOT NULL AND c.check_out_at IS NULL THEN 'in_progress'
        WHEN c.attendance_id IS NOT NULL THEN 'present'
        WHEN c.day_type = 'official_holiday' THEN 'official_holiday'
        WHEN c.day_type = 'weekly_off' THEN 'weekly_off'
        WHEN c.has_approved_leave THEN 'on_leave'
        WHEN c.day >= (clock_timestamp() AT TIME ZONE 'Asia/Kolkata')::date THEN 'scheduled'
        ELSE 'absent'
      END AS status,
      (c.attendance_id IS NOT NULL) AS persisted_attendance
    FROM classified c
  )
  SELECT
    coalesce(jsonb_agg(to_jsonb(r) ORDER BY r.day), '[]'::jsonb),
    jsonb_build_object(
      'calendar_days', count(*),
      'weekly_off_days', count(*) FILTER (WHERE r.status = 'weekly_off'),
      'weekly_off_worked_days', count(*) FILTER (WHERE r.status = 'weekly_off_worked'),
      'official_holidays', count(*) FILTER (WHERE r.status = 'official_holiday'),
      'holiday_worked_days', count(*) FILTER (WHERE r.status = 'holiday_worked'),
      'present_days', count(*) FILTER (WHERE r.status = 'present'),
      'absent_days', count(*) FILTER (WHERE r.status = 'absent'),
      'leave_days', count(*) FILTER (WHERE r.status = 'on_leave'),
      'total_work_minutes', coalesce(sum(r.total_work_duration), 0),
      'regular_work_minutes', coalesce(sum(r.regular_work_duration), 0),
      'total_break_minutes', coalesce(sum(r.break_duration), 0),
      'total_office_visit_minutes', coalesce(sum(r.office_visit_duration), 0),
      'approved_official_work_minutes', coalesce(sum(r.approved_official_work_minutes), 0),
      'pending_official_work_minutes', coalesce(sum(r.pending_official_work_minutes), 0),
      'rejected_official_work_minutes', coalesce(sum(r.rejected_official_work_minutes), 0),
      'total_late_minutes', coalesce(sum(r.late_duration), 0),
      'total_early_exit_minutes', coalesce(sum(r.early_exit_duration), 0),
      'calculated_overtime_minutes', coalesce(sum(r.total_overtime_duration), 0),
      'pending_overtime_minutes', coalesce(sum(r.pending_overtime_minutes), 0),
      'approved_overtime_minutes', coalesce(sum(r.approved_overtime_minutes), 0),
      'rejected_overtime_minutes', coalesce(sum(r.rejected_overtime_minutes), 0),
      'credited_work_minutes', coalesce(sum(r.credited_work_minutes), 0)
    )
  INTO v_json, v_summary
  FROM resolved r;

  RETURN jsonb_build_object(
    'success', true,
    'employee_id', p_emp_id,
    'from', p_from,
    'to', p_to,
    'days', v_json,
    'summary', v_summary
  );
END;
$$;

-- 7. Update existing get_attendance_data(p_table) to include per-visit totals & office_visits[]
CREATE OR REPLACE FUNCTION public.get_attendance_data(p_table text) RETURNS SETOF jsonb
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
DECLARE
  a public."User"%ROWTYPE;
BEGIN
  IF p_table = 'Holiday' THEN
    RETURN QUERY SELECT to_jsonb(h) FROM public."Holiday" h;
    RETURN;
  END IF;

  SELECT * INTO a FROM public."User" WHERE "user_Id" = auth.uid();
  IF NOT FOUND OR a.user_status <> 'active' THEN
    RAISE EXCEPTION 'Not authorized' USING ERRCODE = '42501';
  END IF;

  CASE p_table
    WHEN 'User' THEN
      RETURN QUERY
      SELECT to_jsonb(u)
      FROM public."User" u
      WHERE a.user_role = 'super_admin'
         OR u."user_Id" = a."user_Id"
         OR (a.user_role = 'admin' AND (
           u.office_id = a.office_id OR EXISTS (
             SELECT 1 FROM public."AdminOffice" ao
             WHERE ao.admin_id = a."user_Id" AND ao.office_id = u.office_id
           )
         ));
    WHEN 'Employee' THEN
      RETURN QUERY
      SELECT to_jsonb(e)
      FROM public."Employee" e
      WHERE a.user_role = 'super_admin'
         OR e.emp_id = a."user_Id"
         OR (a.user_role = 'admin' AND (
           e.emp_official_id = a.office_id OR EXISTS (
             SELECT 1 FROM public."AdminOffice" ao
             WHERE ao.admin_id = a."user_Id" AND ao.office_id = e.emp_official_id
           )
         ));
    WHEN 'Office' THEN
      RETURN QUERY
      SELECT to_jsonb(o)
      FROM public."Office" o
      WHERE a.user_role = 'super_admin'
         OR o.office_id = a.office_id
         OR (a.user_role = 'admin' AND EXISTS (
           SELECT 1 FROM public."AdminOffice" ao
           WHERE ao.admin_id = a."user_Id" AND ao.office_id = o.office_id
         ));
    WHEN 'Attendance' THEN
      RETURN QUERY
      SELECT to_jsonb(t) || jsonb_build_object(
        'approved_overtime_minutes', coalesce(ot.approved_minutes, 0),
        'pending_overtime_minutes', coalesce(ot.pending_minutes, 0),
        'rejected_overtime_minutes', coalesce(ot.rejected_minutes, 0),
        'credited_work_minutes', CASE WHEN t.check_out THEN coalesce(t.regular_work_duration, 0) + coalesce(ot.approved_minutes, 0) END,
        'overtime_review_complete', t.check_out AND coalesce(ot.pending_minutes, 0) = 0,
        'approved_official_work_minutes', coalesce(
          ov.approved_minutes,
          CASE WHEN t.office_visit_review_status = 'approved' THEN coalesce(t.office_visit_duration, 0) ELSE 0 END,
          0
        ),
        'pending_official_work_minutes', coalesce(
          ov.pending_minutes,
          CASE WHEN t.office_visit_review_status = 'pending' THEN coalesce(t.office_visit_duration, 0) ELSE 0 END,
          0
        ),
        'rejected_official_work_minutes', coalesce(
          ov.rejected_minutes,
          CASE WHEN t.office_visit_review_status = 'rejected' THEN coalesce(t.office_visit_duration, 0) ELSE 0 END,
          0
        ),
        'office_visits', coalesce(ov.visits, '[]'::jsonb)
      )
      FROM public."Attendance" t
      LEFT JOIN LATERAL (
        SELECT
          sum(overtime_duration) FILTER (WHERE overtime_status = 'approved') AS approved_minutes,
          sum(overtime_duration) FILTER (WHERE overtime_status = 'pending') AS pending_minutes,
          sum(overtime_duration) FILTER (WHERE overtime_status = 'rejected') AS rejected_minutes
        FROM public."Overtime"
        WHERE attendance_id = t.attendance_id
      ) ot ON true
      LEFT JOIN LATERAL (
        SELECT
          sum(duration_minutes) FILTER (WHERE end_at IS NOT NULL AND review_status = 'approved')::int AS approved_minutes,
          sum(duration_minutes) FILTER (WHERE end_at IS NOT NULL AND review_status = 'pending')::int AS pending_minutes,
          sum(duration_minutes) FILTER (WHERE end_at IS NOT NULL AND review_status = 'rejected')::int AS rejected_minutes,
          jsonb_agg(
            jsonb_build_object(
              'visit_id', v.visit_id,
              'id', v.visit_id,
              'start_at', v.start_at,
              'end_at', v.end_at,
              'reason', v.reason,
              'duration_minutes', coalesce(v.duration_minutes, 0),
              'review_status', v.review_status,
              'reviewed_by', v.reviewed_by,
              'reviewed_at', v.reviewed_at,
              'rejection_reason', v.rejection_reason
            )
            ORDER BY v.start_at ASC, v.created_at ASC
          ) AS visits
        FROM public."OfficeVisit" v
        WHERE v.attendance_id = t.attendance_id
      ) ov ON true
      JOIN public."Employee" e ON e.emp_id = t.emp_id
      WHERE a.user_role = 'super_admin'
         OR t.emp_id = a."user_Id"
         OR (a.user_role = 'admin' AND (
           coalesce(t.office_id, e.emp_official_id) = a.office_id OR EXISTS (
             SELECT 1 FROM public."AdminOffice" ao
             WHERE ao.admin_id = a."user_Id"
               AND ao.office_id = coalesce(t.office_id, e.emp_official_id)
           )
         ))
      ORDER BY t.attendance_date DESC, t.check_in_at DESC NULLS LAST;
    WHEN 'Leave' THEN
      RETURN QUERY
      SELECT to_jsonb(l)
      FROM public."Leave" l
      JOIN public."Employee" e ON e.emp_id = l.emp_id
      WHERE a.user_role = 'super_admin'
         OR l.emp_id = a."user_Id"
         OR (a.user_role = 'admin' AND (
           e.emp_official_id = a.office_id OR EXISTS (
             SELECT 1 FROM public."AdminOffice" ao
             WHERE ao.admin_id = a."user_Id" AND ao.office_id = e.emp_official_id
           )
         ));
    ELSE
      RAISE EXCEPTION 'Unsupported table: %', p_table USING ERRCODE = '22023';
  END CASE;
END;
$$;

-- 8. Update existing _trg_outbox_office_visit_review to skip duplicate outbox inserts when OfficeVisit rows handle notification
CREATE OR REPLACE FUNCTION public._trg_outbox_office_visit_review() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
DECLARE
  v_status text := NEW.office_visit_review_status;
  v_reviewer uuid := coalesce(NEW.office_visit_reviewed_by, auth.uid());
  v_reason text := nullif(btrim(coalesce(NEW.office_visit_rejection_reason, '')), '');
  v_msg text;
BEGIN
  IF EXISTS (SELECT 1 FROM public."OfficeVisit" ov WHERE ov.attendance_id = NEW.attendance_id) THEN
    RETURN NEW;
  END IF;

  v_msg := CASE
    WHEN v_status = 'rejected' AND v_reason IS NOT NULL
      THEN format('Your field work / office visit was rejected. Reason: %s', v_reason)
    ELSE format('Your field work / office visit has been %s.', v_status)
  END;

  INSERT INTO public."NotificationOutbox" (
    dedup_key, event_type, title, message, sender_id, sender_name,
    office_id, target_scope, target_emp_id, target_emp_ids,
    reference_id, metadata
  )
  VALUES (
    'office_visit:' || NEW.attendance_id::text || ':' || v_status,
    'office_visit',
    CASE WHEN v_status = 'approved' THEN 'Field Work / Office Visit Approved' ELSE 'Field Work / Office Visit Rejected' END,
    v_msg,
    v_reviewer,
    public._outbox_sender_name(v_reviewer, NEW.office_id),
    NEW.office_id,
    'employees',
    NEW.emp_id,
    ARRAY[NEW.emp_id],
    NEW.attendance_id::text,
    jsonb_build_object(
      'status', v_status,
      'reason', v_reason,
      'office_visit_duration', NEW.office_visit_duration,
      'attendance_date', NEW.attendance_date
    )
  )
  ON CONFLICT (dedup_key) DO NOTHING;

  RETURN NEW;
END;
$$;
