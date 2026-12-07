-- ============================================================================
-- TJB Attendance System - Email OTP Migration (Nodemailer Registration & Reset)
-- Run this script once in the Supabase SQL Editor.
-- ============================================================================

CREATE TABLE IF NOT EXISTS public."EmailOtp" (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text NOT NULL,
  purpose text NOT NULL CHECK (purpose IN ('registration', 'forgot_password')),
  role text,
  user_id uuid,
  otp_hash text NOT NULL,
  reset_token_hash text,
  attempts integer NOT NULL DEFAULT 0,
  max_attempts integer NOT NULL DEFAULT 5,
  expires_at timestamptz NOT NULL,
  verified_at timestamptz,
  consumed_at timestamptz,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_email_otp_lookup
  ON public."EmailOtp" (lower(email), purpose, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_email_otp_expires
  ON public."EmailOtp" (expires_at);

ALTER TABLE public."EmailOtp" ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public."EmailOtp" FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public."EmailOtp" TO service_role;

-- Fast O(1) lookup for auth user + role + confirmation status by email (service_role only)
CREATE OR REPLACE FUNCTION public.find_auth_user_for_otp(p_email text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_email text := lower(btrim(coalesce(p_email, '')));
  v_auth record;
  v_user public."User"%ROWTYPE;
  v_emp public."Employee"%ROWTYPE;
  v_office_id uuid;
  v_office_name text;
BEGIN
  IF v_email = '' THEN
    RETURN NULL;
  END IF;

  SELECT id, email, email_confirmed_at
  INTO v_auth
  FROM auth.users
  WHERE lower(email) = v_email
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT * INTO v_user
  FROM public."User"
  WHERE "user_Id" = v_auth.id
  LIMIT 1;

  SELECT * INTO v_emp
  FROM public."Employee"
  WHERE emp_id = v_auth.id
  LIMIT 1;

  v_office_id := coalesce(v_user.office_id, v_emp.emp_official_id);
  IF v_office_id IS NOT NULL THEN
    SELECT o.office_name INTO v_office_name
    FROM public."Office" o
    WHERE o.office_id = v_office_id
    LIMIT 1;
  END IF;

  RETURN jsonb_build_object(
    'user_id', v_auth.id,
    'email', lower(v_auth.email),
    'email_confirmed', (v_auth.email_confirmed_at IS NOT NULL),
    'user_status', coalesce(v_user.user_status::text, 'active'),
    'user_role', coalesce(v_user.user_role::text, 'employee'),
    'emp_name', v_emp.emp_name,
    'office_id', v_office_id,
    'office_name', v_office_name
  );
END;
$$;

REVOKE ALL ON FUNCTION public.find_auth_user_for_otp(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.find_auth_user_for_otp(text) TO service_role;
