-- ============================================================================
-- TJB Attendance System - Pure Supabase Outbox (Notifications + Email OTP Queue)
-- Run once in the Supabase SQL Editor (Zero Firebase required).
-- ============================================================================

-- 1. Grant service_role read access to Announcement & full access to notification/OTP tables
GRANT SELECT ON TABLE public."Announcement" TO service_role;
GRANT ALL ON TABLE public."NotificationOutbox" TO service_role;
GRANT ALL ON TABLE public."Notification" TO service_role;
GRANT ALL ON TABLE public."DeviceNotificationToken" TO service_role;
GRANT ALL ON TABLE public."NotificationRead" TO service_role;
GRANT ALL ON TABLE public."EmailOtp" TO service_role;

-- 2. Allow `email_otp` in NotificationOutbox so failed/delayed OTP emails queue cleanly for retry
ALTER TABLE public."NotificationOutbox"
  DROP CONSTRAINT IF EXISTS "NotificationOutbox_event_type_check";

ALTER TABLE public."NotificationOutbox"
  ADD CONSTRAINT "NotificationOutbox_event_type_check"
  CHECK (event_type = ANY (ARRAY['announcement'::text, 'roster'::text, 'leave'::text, 'office_visit'::text, 'overtime'::text, 'email_otp'::text]));

-- 3. Enable Realtime replication on public."Notification" for Supabase Realtime subscribers
ALTER TABLE public."Notification" REPLICA IDENTITY FULL;
DO $$
BEGIN
  ALTER PUBLICATION supabase_realtime ADD TABLE public."Notification";
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

-- 4. Purge truncated/test device tokens shorter than 30 chars
DELETE FROM public."DeviceNotificationToken"
WHERE char_length(btrim(fcm_token)) < 30;

-- 5. Update complete_notification_outbox:
--    - User notifications (`announcement`, `roster`, `leave`, `office_visit`, `overtime`) always mirror to public."Notification"
--    - Internal `email_otp` jobs NEVER mirror to public."Notification" (kept strictly out of employee notification lists)
CREATE OR REPLACE FUNCTION public.complete_notification_outbox(
  p_outbox_id uuid,
  p_sent boolean,
  p_error text DEFAULT NULL::text,
  p_fcm_response jsonb DEFAULT NULL::jsonb
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_row public."NotificationOutbox"%ROWTYPE;
  v_attempts integer;
  v_next_status text;
  v_retry_at timestamptz;
BEGIN
  SELECT * INTO v_row FROM public."NotificationOutbox" WHERE outbox_id = p_outbox_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Outbox entry not found' USING ERRCODE = 'P0002';
  END IF;

  v_attempts := v_row.attempts + 1;

  IF v_row.event_type <> 'email_otp' AND NOT EXISTS (
    SELECT 1 FROM public."Notification" n
    WHERE n.type = v_row.event_type
      AND (
        (v_row.reference_id IS NOT NULL AND n.reference_id = v_row.reference_id AND coalesce(n.target_emp_id::text, '') = coalesce(v_row.target_emp_id::text, ''))
        OR n.notification_id = v_row.outbox_id
      )
  ) THEN
    INSERT INTO public."Notification" (
      notification_id, type, title, message, sender_id, sender_name,
      office_id, target_scope, target_emp_id, target_emp_ids,
      reference_id, attachment, metadata, created_at
    )
    VALUES (
      v_row.outbox_id, v_row.event_type, v_row.title, coalesce(v_row.message, ''), v_row.sender_id, v_row.sender_name,
      v_row.office_id, v_row.target_scope, v_row.target_emp_id, v_row.target_emp_ids,
      v_row.reference_id, v_row.attachment, v_row.metadata, v_row.created_at
    )
    ON CONFLICT DO NOTHING;
  END IF;

  IF p_sent THEN
    v_next_status := 'sent';
    v_retry_at := v_row.next_retry_at;
  ELSE
    IF v_attempts >= v_row.max_attempts THEN
      v_next_status := 'failed';
      v_retry_at := v_row.next_retry_at;
    ELSE
      v_next_status := 'pending';
      v_retry_at := now() + (power(2, least(v_attempts, 6)) * interval '15 seconds');
    END IF;
  END IF;

  UPDATE public."NotificationOutbox"
  SET status = v_next_status,
      attempts = v_attempts,
      next_retry_at = v_retry_at,
      locked_at = NULL,
      processed_at = CASE WHEN v_next_status IN ('sent', 'failed') THEN now() ELSE NULL END,
      last_error = CASE WHEN p_sent THEN NULL ELSE p_error END,
      fcm_response = coalesce(p_fcm_response, fcm_response),
      updated_at = now()
  WHERE outbox_id = p_outbox_id
  RETURNING * INTO v_row;

  RETURN to_jsonb(v_row);
END;
$$;

-- 6. Requeue all failed outbox rows so the Supabase Outbox worker dispatches them cleanly
UPDATE public."NotificationOutbox"
SET status = 'pending',
    attempts = 0,
    next_retry_at = now(),
    locked_at = NULL,
    processed_at = NULL,
    last_error = NULL,
    updated_at = now()
WHERE status = 'failed';
