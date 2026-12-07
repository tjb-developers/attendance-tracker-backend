-- ============================================================================
-- TRIPURA JAL BOARD ATTENDANCE SYSTEM - SUPABASE DATABASE SCHEMA & RPC FUNCTIONS
-- ============================================================================
-- This script:
-- 1. Enables required extensions (uuid-ossp, pgcrypto)
-- 2. Creates the supporting tables (offices, office_admin_assignments, etc.)
-- 3. Safely ensures all required columns exist on the teammate's tables
--    (User, Employee, Holiday, Attendance, Leave) using ALTER TABLE ... ADD COLUMN IF NOT EXISTS
-- 4. Installs all 29 PostgreSQL RPC Stored Procedures containing all business logic
-- 5. Seeds the initial Super Admin and Headquarters Office
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- ----------------------------------------------------------------------------
-- 1. OFFICES / BRANCHES TABLE (Tenant boundary & geofence calibration)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.offices (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    office_name TEXT NOT NULL,
    address TEXT NOT NULL,
    latitude NUMERIC(10, 6) NOT NULL DEFAULT 23.8315,
    longitude NUMERIC(10, 6) NOT NULL DEFAULT 91.2868,
    radius_meters NUMERIC(10, 2) NOT NULL DEFAULT 100.0,
    shift_start_time TEXT NOT NULL DEFAULT '10:00 AM',
    shift_end_time TEXT NOT NULL DEFAULT '05:30 PM',
    standard_break_allowance_minutes INTEGER NOT NULL DEFAULT 60,
    break_grace_period_minutes INTEGER NOT NULL DEFAULT 15,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive', 'suspended')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ----------------------------------------------------------------------------
-- 2. EMPLOYEE TABLE (Excel Sheet 2)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public."Employee" (
    emp_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    emp_name TEXT NOT NULL,
    emp_locality TEXT,
    emp_state TEXT DEFAULT 'Tripura',
    emp_pin TEXT,
    emp_phone TEXT,
    emp_email TEXT UNIQUE,
    emp_official TEXT,
    emp_DOB DATE,
    emp_photo_use TEXT,
    emp_DOJ DATE DEFAULT CURRENT_DATE,
    employee_code TEXT UNIQUE,
    office_id UUID REFERENCES public.offices(id) ON DELETE SET NULL,
    residential_address TEXT,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Upgrade existing Employee table if already created by teammate
ALTER TABLE public."Employee" ADD COLUMN IF NOT EXISTS employee_code TEXT UNIQUE;
ALTER TABLE public."Employee" ADD COLUMN IF NOT EXISTS office_id UUID REFERENCES public.offices(id) ON DELETE SET NULL;
ALTER TABLE public."Employee" ADD COLUMN IF NOT EXISTS residential_address TEXT;
ALTER TABLE public."Employee" ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'active';
ALTER TABLE public."Employee" ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT now();
ALTER TABLE public."Employee" ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT now();

-- ----------------------------------------------------------------------------
-- 3. USER TABLE (Excel Sheet 1)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public."User" (
    "user_Id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_status TEXT NOT NULL DEFAULT 'active' CHECK (user_status IN ('active', 'suspended')),
    user_role TEXT NOT NULL DEFAULT 'employee' CHECK (user_role IN ('super_admin', 'admin', 'employee')),
    employee_id UUID REFERENCES public."Employee"(emp_id) ON DELETE SET NULL,
    email TEXT UNIQUE,
    full_name TEXT,
    password_hash TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Upgrade existing User table if already created by teammate
ALTER TABLE public."User" ADD COLUMN IF NOT EXISTS email TEXT UNIQUE;
ALTER TABLE public."User" ADD COLUMN IF NOT EXISTS full_name TEXT;
ALTER TABLE public."User" ADD COLUMN IF NOT EXISTS password_hash TEXT;
ALTER TABLE public."User" ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT now();
ALTER TABLE public."User" ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT now();

-- ----------------------------------------------------------------------------
-- 4. OFFICE ADMIN JURISDICTION ASSIGNMENTS
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.office_admin_assignments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES public."User"("user_Id") ON DELETE CASCADE,
    office_id UUID NOT NULL REFERENCES public.offices(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE(user_id, office_id)
);

-- ----------------------------------------------------------------------------
-- 5. HOLIDAY TABLE (Excel Sheet 3)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public."Holiday" (
    holiday_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    holiday_month TEXT,
    holiday_reason TEXT NOT NULL,
    holiday_day TEXT,
    holiday_year INTEGER NOT NULL,
    "no._of_holiday_current_year" INTEGER,
    office_id UUID REFERENCES public.offices(id) ON DELETE CASCADE,
    holiday_date DATE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE public."Holiday" ADD COLUMN IF NOT EXISTS office_id UUID REFERENCES public.offices(id) ON DELETE CASCADE;
ALTER TABLE public."Holiday" ADD COLUMN IF NOT EXISTS holiday_date DATE;
ALTER TABLE public."Holiday" ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT now();

-- ----------------------------------------------------------------------------
-- 6. ATTENDANCE TABLE (Excel Sheet 4)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public."Attendance" (
    attendance_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    emp_id UUID NOT NULL REFERENCES public."Employee"(emp_id) ON DELETE CASCADE,
    attendance_date DATE NOT NULL DEFAULT CURRENT_DATE,
    attendance_stauts TEXT NOT NULL DEFAULT 'working',
    check_in TIME,
    check_out TIME,
    break_start_time TIME,
    break_end_time TIME,
    office_vist_start_time TIME,
    office_vist_end_time TIME,
    working_hours NUMERIC(10, 2) DEFAULT 0,
    break_duration NUMERIC(10, 2) DEFAULT 0,
    office_visit_duration NUMERIC(10, 2) DEFAULT 0,
    check_in_time TIMESTAMPTZ,
    check_out_time TIMESTAMPTZ,
    check_in_distance_meters NUMERIC(10, 2) DEFAULT 0,
    check_in_latitude NUMERIC(10, 6),
    check_in_longitude NUMERIC(10, 6),
    office_working_minutes NUMERIC(10, 2) DEFAULT 0,
    actual_break_minutes NUMERIC(10, 2) DEFAULT 0,
    approved_official_work_minutes NUMERIC(10, 2) DEFAULT 0,
    pending_official_work_minutes NUMERIC(10, 2) DEFAULT 0,
    confirmed_working_minutes NUMERIC(10, 2) DEFAULT 0,
    admin_remarks TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE public."Attendance" ADD COLUMN IF NOT EXISTS check_in_time TIMESTAMPTZ;
ALTER TABLE public."Attendance" ADD COLUMN IF NOT EXISTS check_out_time TIMESTAMPTZ;
ALTER TABLE public."Attendance" ADD COLUMN IF NOT EXISTS check_in_distance_meters NUMERIC(10, 2) DEFAULT 0;
ALTER TABLE public."Attendance" ADD COLUMN IF NOT EXISTS check_in_latitude NUMERIC(10, 6);
ALTER TABLE public."Attendance" ADD COLUMN IF NOT EXISTS check_in_longitude NUMERIC(10, 6);
ALTER TABLE public."Attendance" ADD COLUMN IF NOT EXISTS office_working_minutes NUMERIC(10, 2) DEFAULT 0;
ALTER TABLE public."Attendance" ADD COLUMN IF NOT EXISTS actual_break_minutes NUMERIC(10, 2) DEFAULT 0;
ALTER TABLE public."Attendance" ADD COLUMN IF NOT EXISTS approved_official_work_minutes NUMERIC(10, 2) DEFAULT 0;
ALTER TABLE public."Attendance" ADD COLUMN IF NOT EXISTS pending_official_work_minutes NUMERIC(10, 2) DEFAULT 0;
ALTER TABLE public."Attendance" ADD COLUMN IF NOT EXISTS confirmed_working_minutes NUMERIC(10, 2) DEFAULT 0;
ALTER TABLE public."Attendance" ADD COLUMN IF NOT EXISTS admin_remarks TEXT;
ALTER TABLE public."Attendance" ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT now();
ALTER TABLE public."Attendance" ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT now();

-- ----------------------------------------------------------------------------
-- 7. LEAVE TABLE (Excel Sheet 5)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public."Leave" (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    emp_id UUID NOT NULL REFERENCES public."Employee"(emp_id) ON DELETE CASCADE,
    leave_applied_date DATE NOT NULL DEFAULT CURRENT_DATE,
    leave_reason TEXT NOT NULL,
    leave_status TEXT NOT NULL DEFAULT 'pending' CHECK (leave_status IN ('pending', 'approved', 'rejected')),
    leave_accepted_by_admin_id UUID REFERENCES public."User"("user_Id") ON DELETE SET NULL,
    "no._of_leave" NUMERIC(6, 2) NOT NULL DEFAULT 1,
    leave_start_from DATE NOT NULL,
    leave_end_on DATE NOT NULL,
    admin_id UUID REFERENCES public."User"("user_Id") ON DELETE SET NULL,
    leave_type TEXT NOT NULL DEFAULT 'Casual Leave',
    office_id UUID REFERENCES public.offices(id) ON DELETE CASCADE,
    admin_remarks TEXT,
    rejection_reason TEXT,
    reviewed_by UUID REFERENCES public."User"("user_Id") ON DELETE SET NULL,
    reviewed_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE public."Leave" ADD COLUMN IF NOT EXISTS office_id UUID REFERENCES public.offices(id) ON DELETE CASCADE;
ALTER TABLE public."Leave" ADD COLUMN IF NOT EXISTS admin_remarks TEXT;
ALTER TABLE public."Leave" ADD COLUMN IF NOT EXISTS rejection_reason TEXT;
ALTER TABLE public."Leave" ADD COLUMN IF NOT EXISTS reviewed_by UUID REFERENCES public."User"("user_Id") ON DELETE SET NULL;
ALTER TABLE public."Leave" ADD COLUMN IF NOT EXISTS reviewed_at TIMESTAMPTZ;
ALTER TABLE public."Leave" ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT now();
ALTER TABLE public."Leave" ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT now();

-- ----------------------------------------------------------------------------
-- 8. OFFICIAL DUTY REQUESTS (OUT DUTY VERIFICATION DESK)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.official_duty_requests (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    employee_id UUID NOT NULL REFERENCES public."Employee"(emp_id) ON DELETE CASCADE,
    office_id UUID NOT NULL REFERENCES public.offices(id) ON DELETE CASCADE,
    session_id UUID REFERENCES public."Attendance"(attendance_id) ON DELETE SET NULL,
    attendance_date DATE NOT NULL DEFAULT CURRENT_DATE,
    destination TEXT NOT NULL,
    reason TEXT NOT NULL,
    expected_return_time TEXT,
    start_time TIMESTAMPTZ,
    end_time TIMESTAMPTZ,
    duration_minutes NUMERIC(10, 2) NOT NULL DEFAULT 0,
    evidence_latitude NUMERIC(10, 6),
    evidence_longitude NUMERIC(10, 6),
    approval_status TEXT NOT NULL DEFAULT 'pending' CHECK (approval_status IN ('pending', 'approved', 'rejected')),
    reviewed_by UUID REFERENCES public."User"("user_Id") ON DELETE SET NULL,
    reviewed_at TIMESTAMPTZ,
    admin_remarks TEXT,
    rejection_reason TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ----------------------------------------------------------------------------
-- 9. ATTENDANCE CORRECTIONS DESK
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.attendance_corrections (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    employee_id UUID NOT NULL REFERENCES public."Employee"(emp_id) ON DELETE CASCADE,
    office_id UUID NOT NULL REFERENCES public.offices(id) ON DELETE CASCADE,
    session_id UUID REFERENCES public."Attendance"(attendance_id) ON DELETE CASCADE,
    attendance_date DATE NOT NULL DEFAULT CURRENT_DATE,
    requested_check_in TIMESTAMPTZ,
    requested_check_out TIMESTAMPTZ,
    reason TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
    reviewed_by UUID REFERENCES public."User"("user_Id") ON DELETE SET NULL,
    reviewed_at TIMESTAMPTZ,
    admin_remarks TEXT,
    rejection_reason TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ----------------------------------------------------------------------------
-- 10. SYSTEM AUDIT LOGS
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.audit_logs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID REFERENCES public."User"("user_Id") ON DELETE SET NULL,
    user_name TEXT,
    user_email TEXT,
    action TEXT NOT NULL,
    entity TEXT NOT NULL,
    entity_id TEXT,
    payload JSONB DEFAULT '{}'::jsonb,
    ip_address TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Helpful views for queries
CREATE OR REPLACE VIEW public.employees AS SELECT * FROM public."Employee";
CREATE OR REPLACE VIEW public.users AS SELECT * FROM public."User";
CREATE OR REPLACE VIEW public.holidays AS SELECT * FROM public."Holiday";
CREATE OR REPLACE VIEW public.attendance_sessions AS SELECT * FROM public."Attendance";
CREATE OR REPLACE VIEW public.leave_requests AS SELECT * FROM public."Leave";

-- ============================================================================
-- STORED PROCEDURES / RPC FUNCTIONS (ALL BUSINESS LOGIC LIVES IN POSTGRESQL)
-- ============================================================================

-- ----------------------------------------------------------------------------
-- RPC 1: ADMIN LOGIN
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rpc_admin_login(
    p_email TEXT,
    p_password TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
    v_user RECORD;
    v_office_ids UUID[];
    v_password_valid BOOLEAN := false;
BEGIN
    SELECT u."user_Id" AS id, u.email, u.full_name, u.user_role AS role, 
           u.user_status AS status, u.password_hash
    INTO v_user
    FROM public."User" u
    WHERE LOWER(u.email) = LOWER(TRIM(p_email));

    IF NOT FOUND THEN
        RAISE EXCEPTION 'INVALID_CREDENTIALS';
    END IF;

    IF v_user.role = 'employee' THEN
        RAISE EXCEPTION 'EMPLOYEE_ACCESS_DENIED';
    END IF;

    IF v_user.status <> 'active' THEN
        RAISE EXCEPTION 'ACCOUNT_SUSPENDED';
    END IF;

    IF v_user.password_hash = p_password OR 
       v_user.password_hash = crypt(p_password, v_user.password_hash) THEN
        v_password_valid := true;
    END IF;

    IF NOT v_password_valid THEN
        RAISE EXCEPTION 'INVALID_CREDENTIALS';
    END IF;

    IF v_user.role = 'super_admin' THEN
        v_office_ids := ARRAY[]::UUID[];
    ELSE
        SELECT COALESCE(array_agg(office_id), ARRAY[]::UUID[])
        INTO v_office_ids
        FROM public.office_admin_assignments
        WHERE user_id = v_user.id;
    END IF;

    RETURN jsonb_build_object(
        'id', v_user.id,
        'email', v_user.email,
        'full_name', v_user.full_name,
        'role', v_user.role,
        'status', v_user.status,
        'assigned_office_ids', COALESCE(v_office_ids, ARRAY[]::UUID[])
    );
END;
$$;

-- ----------------------------------------------------------------------------
-- RPC 2: GET AUTHENTICATED PROFILE (AUTH/ME)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rpc_get_me(
    p_user_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
    v_user RECORD;
    v_office_ids UUID[];
BEGIN
    SELECT u."user_Id" AS id, u.email, u.full_name, u.user_role AS role, u.user_status AS status
    INTO v_user
    FROM public."User" u
    WHERE u."user_Id" = p_user_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'USER_NOT_FOUND';
    END IF;

    IF v_user.role = 'super_admin' THEN
        v_office_ids := ARRAY[]::UUID[];
    ELSE
        SELECT COALESCE(array_agg(office_id), ARRAY[]::UUID[])
        INTO v_office_ids
        FROM public.office_admin_assignments
        WHERE user_id = v_user.id;
    END IF;

    RETURN jsonb_build_object(
        'id', v_user.id,
        'email', v_user.email,
        'full_name', v_user.full_name,
        'role', v_user.role,
        'status', v_user.status,
        'assigned_office_ids', COALESCE(v_office_ids, ARRAY[]::UUID[])
    );
END;
$$;

-- ----------------------------------------------------------------------------
-- RPC 3: LIST OFFICES / BRANCHES
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rpc_list_offices(
    p_status TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
    v_result JSONB;
BEGIN
    SELECT COALESCE(jsonb_agg(
        jsonb_build_object(
            'id', o.id,
            'office_name', o.office_name,
            'address', o.address,
            'latitude', o.latitude,
            'longitude', o.longitude,
            'radius_meters', o.radius_meters,
            'shift_start_time', o.shift_start_time,
            'shift_end_time', o.shift_end_time,
            'standard_break_allowance_minutes', o.standard_break_allowance_minutes,
            'break_grace_period_minutes', o.break_grace_period_minutes,
            'status', o.status
        ) ORDER BY o.office_name ASC
    ), '[]'::jsonb)
    INTO v_result
    FROM public.offices o
    WHERE (p_status IS NULL OR p_status = '' OR o.status = p_status);

    RETURN v_result;
END;
$$;

-- ----------------------------------------------------------------------------
-- RPC 4: GET SINGLE OFFICE DETAILS
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rpc_get_office_by_id(
    p_office_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
    v_office RECORD;
BEGIN
    SELECT * INTO v_office FROM public.offices WHERE id = p_office_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'OFFICE_NOT_FOUND';
    END IF;

    RETURN jsonb_build_object(
        'id', v_office.id,
        'office_name', v_office.office_name,
        'address', v_office.address,
        'latitude', v_office.latitude,
        'longitude', v_office.longitude,
        'radius_meters', v_office.radius_meters,
        'shift_start_time', v_office.shift_start_time,
        'shift_end_time', v_office.shift_end_time,
        'standard_break_allowance_minutes', v_office.standard_break_allowance_minutes,
        'break_grace_period_minutes', v_office.break_grace_period_minutes,
        'status', v_office.status
    );
END;
$$;

-- ----------------------------------------------------------------------------
-- RPC 5: CALIBRATE OFFICE GEOFENCE & SHIFT POLICY (SUPER ADMIN ONLY)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rpc_calibrate_office(
    p_user_id UUID,
    p_office_id UUID,
    p_payload JSONB,
    p_ip_address TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
    v_user RECORD;
    v_updated RECORD;
BEGIN
    SELECT * INTO v_user FROM public."User" WHERE "user_Id" = p_user_id;
    IF NOT FOUND OR v_user.user_role <> 'super_admin' THEN
        RAISE EXCEPTION 'FORBIDDEN_SUPER_ADMIN_REQUIRED';
    END IF;

    UPDATE public.offices
    SET office_name = COALESCE(p_payload->>'office_name', office_name),
        address = COALESCE(p_payload->>'address', address),
        latitude = COALESCE((p_payload->>'latitude')::numeric, latitude),
        longitude = COALESCE((p_payload->>'longitude')::numeric, longitude),
        radius_meters = COALESCE((p_payload->>'radius_meters')::numeric, radius_meters),
        shift_start_time = COALESCE(p_payload->>'shift_start_time', shift_start_time),
        shift_end_time = COALESCE(p_payload->>'shift_end_time', shift_end_time),
        standard_break_allowance_minutes = COALESCE((p_payload->>'standard_break_allowance_minutes')::integer, standard_break_allowance_minutes),
        break_grace_period_minutes = COALESCE((p_payload->>'break_grace_period_minutes')::integer, break_grace_period_minutes),
        updated_at = now()
    WHERE id = p_office_id
    RETURNING * INTO v_updated;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'OFFICE_NOT_FOUND';
    END IF;

    INSERT INTO public.audit_logs (user_id, user_name, user_email, action, entity, entity_id, payload, ip_address)
    VALUES (
        v_user."user_Id",
        v_user.full_name || ' (Super Admin)',
        v_user.email,
        'OFFICE_GEOFENCE_CALIBRATED',
        'offices',
        p_office_id::text,
        p_payload,
        p_ip_address
    );

    RETURN jsonb_build_object(
        'success', true,
        'office', jsonb_build_object(
            'id', v_updated.id,
            'office_name', v_updated.office_name,
            'address', v_updated.address,
            'latitude', v_updated.latitude,
            'longitude', v_updated.longitude,
            'radius_meters', v_updated.radius_meters,
            'shift_start_time', v_updated.shift_start_time,
            'shift_end_time', v_updated.shift_end_time,
            'standard_break_allowance_minutes', v_updated.standard_break_allowance_minutes,
            'break_grace_period_minutes', v_updated.break_grace_period_minutes
        )
    );
END;
$$;

-- ----------------------------------------------------------------------------
-- RPC 6: LIST ADMINISTRATORS (SUPER ADMIN ONLY)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rpc_list_admins(
    p_user_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
    v_user RECORD;
    v_result JSONB;
BEGIN
    SELECT * INTO v_user FROM public."User" WHERE "user_Id" = p_user_id;
    IF NOT FOUND OR v_user.user_role <> 'super_admin' THEN
        RAISE EXCEPTION 'FORBIDDEN_SUPER_ADMIN_REQUIRED';
    END IF;

    SELECT COALESCE(jsonb_agg(
        jsonb_build_object(
            'id', u."user_Id",
            'email', u.email,
            'full_name', u.full_name,
            'role', u.user_role,
            'status', u.user_status,
            'assigned_office_ids', COALESCE(
                (SELECT array_agg(a.office_id) FROM public.office_admin_assignments a WHERE a.user_id = u."user_Id"),
                ARRAY[]::UUID[]
            ),
            'created_at', u.created_at
        ) ORDER BY u.created_at DESC
    ), '[]'::jsonb)
    INTO v_result
    FROM public."User" u
    WHERE u.user_role IN ('admin', 'super_admin');

    RETURN v_result;
END;
$$;

-- ----------------------------------------------------------------------------
-- RPC 7: PROVISION NEW ADMINISTRATOR (SUPER ADMIN ONLY)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rpc_provision_admin(
    p_user_id UUID,
    p_full_name TEXT,
    p_email TEXT,
    p_role TEXT,
    p_assigned_office_ids UUID[],
    p_password TEXT DEFAULT 'Admin@123',
    p_ip_address TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
    v_caller RECORD;
    v_new_id UUID;
    v_hash TEXT;
    v_office_id UUID;
    v_created RECORD;
BEGIN
    SELECT * INTO v_caller FROM public."User" WHERE "user_Id" = p_user_id;
    IF NOT FOUND OR v_caller.user_role <> 'super_admin' THEN
        RAISE EXCEPTION 'FORBIDDEN_SUPER_ADMIN_REQUIRED';
    END IF;

    IF EXISTS (SELECT 1 FROM public."User" WHERE LOWER(email) = LOWER(TRIM(p_email))) THEN
        RAISE EXCEPTION 'EMAIL_ALREADY_EXISTS';
    END IF;

    v_hash := crypt(p_password, gen_salt('bf'));

    INSERT INTO public."User" (user_status, user_role, email, full_name, password_hash)
    VALUES ('active', COALESCE(p_role, 'admin'), LOWER(TRIM(p_email)), p_full_name, v_hash)
    RETURNING * INTO v_created;

    v_new_id := v_created."user_Id";

    IF p_assigned_office_ids IS NOT NULL THEN
        FOREACH v_office_id IN ARRAY p_assigned_office_ids LOOP
            INSERT INTO public.office_admin_assignments (user_id, office_id)
            VALUES (v_new_id, v_office_id)
            ON CONFLICT DO NOTHING;
        END LOOP;
    END IF;

    INSERT INTO public.audit_logs (user_id, user_name, user_email, action, entity, entity_id, payload, ip_address)
    VALUES (
        v_caller."user_Id",
        v_caller.full_name || ' (Super Admin)',
        v_caller.email,
        'ADMIN_PROVISIONED',
        'users',
        v_new_id::text,
        jsonb_build_object('email', p_email, 'full_name', p_full_name, 'role', p_role, 'assigned_office_ids', p_assigned_office_ids),
        p_ip_address
    );

    RETURN jsonb_build_object(
        'success', true,
        'admin', jsonb_build_object(
            'id', v_created."user_Id",
            'email', v_created.email,
            'full_name', v_created.full_name,
            'role', v_created.user_role,
            'status', v_created.user_status,
            'assigned_office_ids', COALESCE(p_assigned_office_ids, ARRAY[]::UUID[]),
            'created_at', v_created.created_at
        )
    );
END;
$$;

-- ----------------------------------------------------------------------------
-- RPC 8: UPDATE ADMINISTRATOR (SUPER ADMIN ONLY)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rpc_update_admin(
    p_user_id UUID,
    p_target_admin_id UUID,
    p_full_name TEXT,
    p_email TEXT,
    p_role TEXT,
    p_assigned_office_ids UUID[],
    p_ip_address TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
    v_caller RECORD;
    v_updated RECORD;
    v_office_id UUID;
BEGIN
    SELECT * INTO v_caller FROM public."User" WHERE "user_Id" = p_user_id;
    IF NOT FOUND OR v_caller.user_role <> 'super_admin' THEN
        RAISE EXCEPTION 'FORBIDDEN_SUPER_ADMIN_REQUIRED';
    END IF;

    UPDATE public."User"
    SET full_name = COALESCE(p_full_name, full_name),
        email = COALESCE(LOWER(TRIM(p_email)), email),
        user_role = COALESCE(p_role, user_role),
        updated_at = now()
    WHERE "user_Id" = p_target_admin_id
    RETURNING * INTO v_updated;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'ADMIN_NOT_FOUND';
    END IF;

    IF p_assigned_office_ids IS NOT NULL THEN
        DELETE FROM public.office_admin_assignments WHERE user_id = p_target_admin_id;
        FOREACH v_office_id IN ARRAY p_assigned_office_ids LOOP
            INSERT INTO public.office_admin_assignments (user_id, office_id)
            VALUES (p_target_admin_id, v_office_id)
            ON CONFLICT DO NOTHING;
        END LOOP;
    END IF;

    INSERT INTO public.audit_logs (user_id, user_name, user_email, action, entity, entity_id, payload, ip_address)
    VALUES (
        v_caller."user_Id",
        v_caller.full_name || ' (Super Admin)',
        v_caller.email,
        'ADMIN_UPDATED',
        'users',
        p_target_admin_id::text,
        jsonb_build_object('full_name', p_full_name, 'email', p_email, 'role', p_role, 'assigned_office_ids', p_assigned_office_ids),
        p_ip_address
    );

    RETURN jsonb_build_object(
        'success', true,
        'admin', jsonb_build_object(
            'id', v_updated."user_Id",
            'email', v_updated.email,
            'full_name', v_updated.full_name,
            'role', v_updated.user_role,
            'status', v_updated.user_status,
            'assigned_office_ids', COALESCE(p_assigned_office_ids, ARRAY[]::UUID[]),
            'updated_at', v_updated.updated_at
        )
    );
END;
$$;

-- ----------------------------------------------------------------------------
-- RPC 9: ACTIVATE / SUSPEND ADMINISTRATOR ACCOUNT
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rpc_set_admin_status(
    p_user_id UUID,
    p_target_admin_id UUID,
    p_status TEXT,
    p_ip_address TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
    v_caller RECORD;
BEGIN
    SELECT * INTO v_caller FROM public."User" WHERE "user_Id" = p_user_id;
    IF NOT FOUND OR v_caller.user_role <> 'super_admin' THEN
        RAISE EXCEPTION 'FORBIDDEN_SUPER_ADMIN_REQUIRED';
    END IF;

    IF p_status NOT IN ('active', 'suspended') THEN
        RAISE EXCEPTION 'INVALID_STATUS';
    END IF;

    UPDATE public."User"
    SET user_status = p_status, updated_at = now()
    WHERE "user_Id" = p_target_admin_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'ADMIN_NOT_FOUND';
    END IF;

    INSERT INTO public.audit_logs (user_id, user_name, user_email, action, entity, entity_id, payload, ip_address)
    VALUES (
        v_caller."user_Id",
        v_caller.full_name || ' (Super Admin)',
        v_caller.email,
        'ADMIN_STATUS_CHANGED',
        'users',
        p_target_admin_id::text,
        jsonb_build_object('new_status', p_status),
        p_ip_address
    );

    RETURN jsonb_build_object('success', true);
END;
$$;

-- ----------------------------------------------------------------------------
-- RPC 10: LIST EMPLOYEES (ADMIN & SUPER ADMIN)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rpc_list_employees(
    p_user_id UUID,
    p_office_id UUID DEFAULT NULL,
    p_search TEXT DEFAULT NULL,
    p_status TEXT DEFAULT 'active'
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
    v_caller RECORD;
    v_admin_offices UUID[];
    v_result JSONB;
BEGIN
    SELECT * INTO v_caller FROM public."User" WHERE "user_Id" = p_user_id;
    IF NOT FOUND OR v_caller.user_role NOT IN ('super_admin', 'admin') THEN
        RAISE EXCEPTION 'FORBIDDEN_ADMIN_ACCESS_REQUIRED';
    END IF;

    IF v_caller.user_role = 'admin' THEN
        SELECT array_agg(office_id) INTO v_admin_offices
        FROM public.office_admin_assignments
        WHERE user_id = p_user_id;

        IF p_office_id IS NOT NULL AND NOT (p_office_id = ANY(v_admin_offices)) THEN
            RAISE EXCEPTION 'ACCESS_DENIED_TO_OFFICE';
        END IF;
    END IF;

    SELECT COALESCE(jsonb_agg(
        jsonb_build_object(
            'id', e.emp_id,
            'employee_code', COALESCE(e.employee_code, 'EMP-' || SUBSTRING(e.emp_id::text, 1, 6)),
            'full_name', e.emp_name,
            'designation', COALESCE(e.emp_official, 'Officer'),
            'email', e.emp_email,
            'mobile_number', e.emp_phone,
            'office_id', e.office_id,
            'residential_address', COALESCE(e.residential_address, e.emp_locality, 'Tripura'),
            'date_of_birth', e.emp_DOB,
            'status', e.status,
            'created_at', e.created_at
        ) ORDER BY e.created_at DESC
    ), '[]'::jsonb)
    INTO v_result
    FROM public."Employee" e
    WHERE (
        p_office_id IS NULL OR e.office_id = p_office_id
    )
    AND (
        v_caller.user_role = 'super_admin' OR e.office_id = ANY(v_admin_offices)
    )
    AND (
        p_status = 'all' OR e.status = p_status
    )
    AND (
        p_search IS NULL OR p_search = '' OR
        e.emp_name ILIKE '%' || p_search || '%' OR
        e.employee_code ILIKE '%' || p_search || '%' OR
        e.emp_official ILIKE '%' || p_search || '%' OR
        e.emp_email ILIKE '%' || p_search || '%' OR
        e.emp_phone ILIKE '%' || p_search || '%'
    );

    RETURN v_result;
END;
$$;

-- ----------------------------------------------------------------------------
-- RPC 11: ENROLL NEW EMPLOYEE (ADMIN & SUPER ADMIN)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rpc_enroll_employee(
    p_user_id UUID,
    p_employee_code TEXT,
    p_full_name TEXT,
    p_designation TEXT,
    p_email TEXT,
    p_mobile_number TEXT,
    p_office_id UUID,
    p_residential_address TEXT,
    p_date_of_birth DATE,
    p_ip_address TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
    v_caller RECORD;
    v_admin_offices UUID[];
    v_new_emp RECORD;
BEGIN
    SELECT * INTO v_caller FROM public."User" WHERE "user_Id" = p_user_id;
    IF NOT FOUND OR v_caller.user_role NOT IN ('super_admin', 'admin') THEN
        RAISE EXCEPTION 'FORBIDDEN_ADMIN_ACCESS_REQUIRED';
    END IF;

    IF v_caller.user_role = 'admin' THEN
        SELECT array_agg(office_id) INTO v_admin_offices
        FROM public.office_admin_assignments
        WHERE user_id = p_user_id;

        IF NOT (p_office_id = ANY(v_admin_offices)) THEN
            RAISE EXCEPTION 'ACCESS_DENIED_TO_OFFICE';
        END IF;
    END IF;

    IF EXISTS (SELECT 1 FROM public."Employee" WHERE employee_code = p_employee_code) THEN
        RAISE EXCEPTION 'EMPLOYEE_CODE_ALREADY_EXISTS';
    END IF;

    IF p_email IS NOT NULL AND EXISTS (SELECT 1 FROM public."Employee" WHERE LOWER(emp_email) = LOWER(TRIM(p_email))) THEN
        RAISE EXCEPTION 'EMAIL_ALREADY_EXISTS';
    END IF;

    INSERT INTO public."Employee" (
        emp_name, emp_email, emp_phone, emp_official, emp_DOB, employee_code,
        office_id, residential_address, status
    )
    VALUES (
        p_full_name, LOWER(TRIM(p_email)), p_mobile_number, p_designation,
        p_date_of_birth, p_employee_code, p_office_id, p_residential_address, 'active'
    )
    RETURNING * INTO v_new_emp;

    INSERT INTO public.audit_logs (user_id, user_name, user_email, action, entity, entity_id, payload, ip_address)
    VALUES (
        v_caller."user_Id",
        v_caller.full_name,
        v_caller.email,
        'EMPLOYEE_ENROLLED',
        'employees',
        v_new_emp.emp_id::text,
        jsonb_build_object('employee_code', p_employee_code, 'full_name', p_full_name, 'office_id', p_office_id),
        p_ip_address
    );

    RETURN jsonb_build_object(
        'success', true,
        'employee', jsonb_build_object(
            'id', v_new_emp.emp_id,
            'employee_code', v_new_emp.employee_code,
            'full_name', v_new_emp.emp_name,
            'designation', v_new_emp.emp_official,
            'email', v_new_emp.emp_email,
            'mobile_number', v_new_emp.emp_phone,
            'office_id', v_new_emp.office_id,
            'residential_address', v_new_emp.residential_address,
            'date_of_birth', v_new_emp.emp_DOB,
            'status', v_new_emp.status,
            'created_at', v_new_emp.created_at
        )
    );
END;
$$;

-- ----------------------------------------------------------------------------
-- RPC 12: UPDATE EMPLOYEE PROFILE
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rpc_update_employee(
    p_user_id UUID,
    p_employee_id UUID,
    p_full_name TEXT,
    p_designation TEXT,
    p_email TEXT,
    p_mobile_number TEXT,
    p_office_id UUID,
    p_residential_address TEXT,
    p_date_of_birth DATE,
    p_ip_address TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
    v_caller RECORD;
    v_updated RECORD;
BEGIN
    SELECT * INTO v_caller FROM public."User" WHERE "user_Id" = p_user_id;
    IF NOT FOUND OR v_caller.user_role NOT IN ('super_admin', 'admin') THEN
        RAISE EXCEPTION 'FORBIDDEN_ADMIN_ACCESS_REQUIRED';
    END IF;

    UPDATE public."Employee"
    SET emp_name = COALESCE(p_full_name, emp_name),
        emp_official = COALESCE(p_designation, emp_official),
        emp_email = COALESCE(LOWER(TRIM(p_email)), emp_email),
        emp_phone = COALESCE(p_mobile_number, emp_phone),
        office_id = COALESCE(p_office_id, office_id),
        residential_address = COALESCE(p_residential_address, residential_address),
        emp_DOB = COALESCE(p_date_of_birth, emp_DOB),
        updated_at = now()
    WHERE emp_id = p_employee_id
    RETURNING * INTO v_updated;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'EMPLOYEE_NOT_FOUND';
    END IF;

    INSERT INTO public.audit_logs (user_id, user_name, user_email, action, entity, entity_id, payload, ip_address)
    VALUES (
        v_caller."user_Id",
        v_caller.full_name,
        v_caller.email,
        'EMPLOYEE_UPDATED',
        'employees',
        p_employee_id::text,
        jsonb_build_object('full_name', p_full_name, 'designation', p_designation, 'office_id', p_office_id),
        p_ip_address
    );

    RETURN jsonb_build_object(
        'success', true,
        'employee', jsonb_build_object(
            'id', v_updated.emp_id,
            'employee_code', v_updated.employee_code,
            'full_name', v_updated.emp_name,
            'designation', v_updated.emp_official,
            'email', v_updated.emp_email,
            'mobile_number', v_updated.emp_phone,
            'office_id', v_updated.office_id,
            'residential_address', v_updated.residential_address,
            'date_of_birth', v_updated.emp_DOB,
            'status', v_updated.status,
            'updated_at', v_updated.updated_at
        )
    );
END;
$$;

-- ----------------------------------------------------------------------------
-- RPC 13: ACTIVATE / SUSPEND EMPLOYEE ACCOUNT
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rpc_set_employee_status(
    p_user_id UUID,
    p_employee_id UUID,
    p_status TEXT,
    p_ip_address TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
    v_caller RECORD;
BEGIN
    SELECT * INTO v_caller FROM public."User" WHERE "user_Id" = p_user_id;
    IF NOT FOUND OR v_caller.user_role NOT IN ('super_admin', 'admin') THEN
        RAISE EXCEPTION 'FORBIDDEN_ADMIN_ACCESS_REQUIRED';
    END IF;

    IF p_status NOT IN ('active', 'suspended') THEN
        RAISE EXCEPTION 'INVALID_STATUS';
    END IF;

    UPDATE public."Employee"
    SET status = p_status, updated_at = now()
    WHERE emp_id = p_employee_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'EMPLOYEE_NOT_FOUND';
    END IF;

    INSERT INTO public.audit_logs (user_id, user_name, user_email, action, entity, entity_id, payload, ip_address)
    VALUES (
        v_caller."user_Id",
        v_caller.full_name,
        v_caller.email,
        'EMPLOYEE_STATUS_CHANGED',
        'employees',
        p_employee_id::text,
        jsonb_build_object('status', p_status),
        p_ip_address
    );

    RETURN jsonb_build_object('success', true);
END;
$$;

-- ----------------------------------------------------------------------------
-- RPC 14: LIVE DAILY ATTENDANCE DASHBOARD
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rpc_get_live_attendance(
    p_user_id UUID,
    p_office_id TEXT DEFAULT NULL,
    p_date DATE DEFAULT CURRENT_DATE
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
    v_caller RECORD;
    v_admin_offices UUID[];
    v_target_office_id UUID := NULL;
    v_is_all BOOLEAN := false;
    v_total_staff INT := 0;
    v_present_count INT := 0;
    v_on_break_count INT := 0;
    v_on_outduty_count INT := 0;
    v_checked_out_count INT := 0;
    v_absent_count INT := 0;
    v_excess_alerts JSONB := '[]'::jsonb;
    v_roster JSONB := '[]'::jsonb;
BEGIN
    SELECT * INTO v_caller FROM public."User" WHERE "user_Id" = p_user_id;
    IF NOT FOUND OR v_caller.user_role NOT IN ('super_admin', 'admin') THEN
        RAISE EXCEPTION 'FORBIDDEN_ADMIN_ACCESS_REQUIRED';
    END IF;

    IF v_caller.user_role = 'super_admin' THEN
        IF p_office_id IS NULL OR p_office_id = '' OR p_office_id = 'all' THEN
            v_is_all := true;
        ELSE
            v_target_office_id := p_office_id::uuid;
        END IF;
    ELSE
        SELECT array_agg(office_id) INTO v_admin_offices
        FROM public.office_admin_assignments
        WHERE user_id = p_user_id;

        IF p_office_id IS NOT NULL AND p_office_id <> 'all' AND p_office_id <> '' THEN
            v_target_office_id := p_office_id::uuid;
            IF NOT (v_target_office_id = ANY(v_admin_offices)) THEN
                RAISE EXCEPTION 'ACCESS_DENIED_TO_OFFICE';
            END IF;
        ELSE
            v_target_office_id := v_admin_offices[1];
        END IF;
    END IF;

    SELECT COUNT(*) INTO v_total_staff
    FROM public."Employee" e
    WHERE e.status = 'active'
    AND (v_is_all = true OR (v_target_office_id IS NOT NULL AND e.office_id = v_target_office_id) OR (v_target_office_id IS NULL AND e.office_id = ANY(v_admin_offices)));

    SELECT
        COUNT(*) FILTER (WHERE a.attendance_stauts = 'working'),
        COUNT(*) FILTER (WHERE a.attendance_stauts = 'on_break'),
        COUNT(*) FILTER (WHERE a.attendance_stauts = 'on_outduty'),
        COUNT(*) FILTER (WHERE a.attendance_stauts = 'checked_out')
    INTO v_present_count, v_on_break_count, v_on_outduty_count, v_checked_out_count
    FROM public."Attendance" a
    JOIN public."Employee" e ON a.emp_id = e.emp_id
    WHERE a.attendance_date = p_date
    AND (v_is_all = true OR (v_target_office_id IS NOT NULL AND e.office_id = v_target_office_id) OR (v_target_office_id IS NULL AND e.office_id = ANY(v_admin_offices)));

    v_absent_count := GREATEST(0, v_total_staff - (v_present_count + v_on_break_count + v_on_outduty_count + v_checked_out_count));

    SELECT COALESCE(jsonb_agg(
        jsonb_build_object(
            'employee_id', e.emp_id,
            'employee_name', e.emp_name,
            'employee_code', e.employee_code,
            'actual_break_minutes', a.actual_break_minutes,
            'excess_minutes', GREATEST(0, a.actual_break_minutes - (COALESCE(o.standard_break_allowance_minutes, 60) + COALESCE(o.break_grace_period_minutes, 15)))
        )
    ), '[]'::jsonb)
    INTO v_excess_alerts
    FROM public."Attendance" a
    JOIN public."Employee" e ON a.emp_id = e.emp_id
    LEFT JOIN public.offices o ON e.office_id = o.id
    WHERE a.attendance_date = p_date
    AND a.actual_break_minutes > (COALESCE(o.standard_break_allowance_minutes, 60) + COALESCE(o.break_grace_period_minutes, 15))
    AND (v_is_all = true OR (v_target_office_id IS NOT NULL AND e.office_id = v_target_office_id) OR (v_target_office_id IS NULL AND e.office_id = ANY(v_admin_offices)));

    SELECT COALESCE(jsonb_agg(
        jsonb_build_object(
            'employee_id', e.emp_id,
            'employee_code', e.employee_code,
            'full_name', e.emp_name,
            'designation', COALESCE(e.emp_official, 'Staff'),
            'session_id', a.attendance_id,
            'active_status', a.attendance_stauts,
            'check_in_time', a.check_in_time,
            'check_out_time', a.check_out_time,
            'check_in_distance_meters', a.check_in_distance_meters,
            'check_in_latitude', a.check_in_latitude,
            'check_in_longitude', a.check_in_longitude,
            'office_working_minutes', a.office_working_minutes,
            'actual_break_minutes', a.actual_break_minutes,
            'approved_official_work_minutes', a.approved_official_work_minutes,
            'pending_official_work_minutes', a.pending_official_work_minutes,
            'confirmed_working_minutes', a.confirmed_working_minutes
        ) ORDER BY a.check_in_time ASC NULLS LAST
    ), '[]'::jsonb)
    INTO v_roster
    FROM public."Attendance" a
    JOIN public."Employee" e ON a.emp_id = e.emp_id
    WHERE a.attendance_date = p_date
    AND (v_is_all = true OR (v_target_office_id IS NOT NULL AND e.office_id = v_target_office_id) OR (v_target_office_id IS NULL AND e.office_id = ANY(v_admin_offices)));

    RETURN jsonb_build_object(
        'total_staff', v_total_staff,
        'present_count', v_present_count,
        'on_break_count', v_on_break_count,
        'on_outduty_count', v_on_outduty_count,
        'checked_out_count', v_checked_out_count,
        'absent_count', v_absent_count,
        'excess_break_alerts', v_excess_alerts,
        'roster', v_roster
    );
END;
$$;

-- ----------------------------------------------------------------------------
-- RPC 15: LIST ATTENDANCE SESSIONS
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rpc_list_attendance_sessions(
    p_user_id UUID,
    p_office_id TEXT DEFAULT NULL,
    p_date DATE DEFAULT CURRENT_DATE,
    p_search TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
    v_caller RECORD;
    v_admin_offices UUID[];
    v_target_office_id UUID := NULL;
    v_is_all BOOLEAN := false;
    v_result JSONB;
BEGIN
    SELECT * INTO v_caller FROM public."User" WHERE "user_Id" = p_user_id;
    IF NOT FOUND OR v_caller.user_role NOT IN ('super_admin', 'admin') THEN
        RAISE EXCEPTION 'FORBIDDEN_ADMIN_ACCESS_REQUIRED';
    END IF;

    IF v_caller.user_role = 'super_admin' THEN
        IF p_office_id IS NULL OR p_office_id = '' OR p_office_id = 'all' THEN
            v_is_all := true;
        ELSE
            v_target_office_id := p_office_id::uuid;
        END IF;
    ELSE
        SELECT array_agg(office_id) INTO v_admin_offices
        FROM public.office_admin_assignments
        WHERE user_id = p_user_id;

        IF p_office_id IS NOT NULL AND p_office_id <> 'all' AND p_office_id <> '' THEN
            v_target_office_id := p_office_id::uuid;
        ELSE
            v_target_office_id := v_admin_offices[1];
        END IF;
    END IF;

    SELECT COALESCE(jsonb_agg(
        jsonb_build_object(
            'session_id', a.attendance_id,
            'employee_id', e.emp_id,
            'employee_code', e.employee_code,
            'full_name', e.emp_name,
            'designation', e.emp_official,
            'office_id', e.office_id,
            'attendance_date', a.attendance_date,
            'active_status', a.attendance_stauts,
            'check_in_time', a.check_in_time,
            'check_out_time', a.check_out_time,
            'check_in_distance_meters', a.check_in_distance_meters,
            'check_in_latitude', a.check_in_latitude,
            'check_in_longitude', a.check_in_longitude,
            'office_working_minutes', a.office_working_minutes,
            'actual_break_minutes', a.actual_break_minutes,
            'approved_official_work_minutes', a.approved_official_work_minutes,
            'pending_official_work_minutes', a.pending_official_work_minutes,
            'confirmed_working_minutes', a.confirmed_working_minutes,
            'admin_remarks', a.admin_remarks
        ) ORDER BY a.check_in_time DESC NULLS LAST
    ), '[]'::jsonb)
    INTO v_result
    FROM public."Attendance" a
    JOIN public."Employee" e ON a.emp_id = e.emp_id
    WHERE (p_date IS NULL OR a.attendance_date = p_date)
    AND (v_is_all = true OR (v_target_office_id IS NOT NULL AND e.office_id = v_target_office_id) OR (v_target_office_id IS NULL AND e.office_id = ANY(v_admin_offices)))
    AND (
        p_search IS NULL OR p_search = '' OR
        e.emp_name ILIKE '%' || p_search || '%' OR
        e.employee_code ILIKE '%' || p_search || '%'
    );

    RETURN v_result;
END;
$$;

-- ----------------------------------------------------------------------------
-- RPC 16: LIST LEAVES
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rpc_list_leaves(
    p_user_id UUID,
    p_office_id UUID DEFAULT NULL,
    p_status TEXT DEFAULT 'all'
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
    v_caller RECORD;
    v_admin_offices UUID[];
    v_result JSONB;
BEGIN
    SELECT * INTO v_caller FROM public."User" WHERE "user_Id" = p_user_id;
    IF NOT FOUND OR v_caller.user_role NOT IN ('super_admin', 'admin') THEN
        RAISE EXCEPTION 'FORBIDDEN_ADMIN_ACCESS_REQUIRED';
    END IF;

    IF v_caller.user_role = 'admin' THEN
        SELECT array_agg(office_id) INTO v_admin_offices
        FROM public.office_admin_assignments
        WHERE user_id = p_user_id;

        IF p_office_id IS NOT NULL AND NOT (p_office_id = ANY(v_admin_offices)) THEN
            RAISE EXCEPTION 'ACCESS_DENIED_TO_OFFICE';
        END IF;
    END IF;

    SELECT COALESCE(jsonb_agg(
        jsonb_build_object(
            'id', l.id,
            'employee_id', l.emp_id,
            'office_id', COALESCE(l.office_id, e.office_id),
            'leave_type', l.leave_type,
            'start_date', l.leave_start_from,
            'end_date', l.leave_end_on,
            'total_days', l."no._of_leave",
            'reason', l.leave_reason,
            'status', l.leave_status,
            'reviewed_by', l.reviewed_by,
            'reviewed_at', l.reviewed_at,
            'admin_remarks', COALESCE(l.admin_remarks, l.rejection_reason),
            'created_at', l.created_at
        ) ORDER BY l.created_at DESC
    ), '[]'::jsonb)
    INTO v_result
    FROM public."Leave" l
    JOIN public."Employee" e ON l.emp_id = e.emp_id
    WHERE (
        p_office_id IS NULL OR COALESCE(l.office_id, e.office_id) = p_office_id
    )
    AND (
        v_caller.user_role = 'super_admin' OR COALESCE(l.office_id, e.office_id) = ANY(v_admin_offices)
    )
    AND (
        p_status IS NULL OR p_status = 'all' OR l.leave_status = p_status
    );

    RETURN v_result;
END;
$$;

-- ----------------------------------------------------------------------------
-- RPC 17: APPROVE LEAVE REQUEST
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rpc_approve_leave(
    p_user_id UUID,
    p_leave_id UUID,
    p_remarks TEXT,
    p_ip_address TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
    v_caller RECORD;
BEGIN
    SELECT * INTO v_caller FROM public."User" WHERE "user_Id" = p_user_id;
    IF NOT FOUND OR v_caller.user_role NOT IN ('super_admin', 'admin') THEN
        RAISE EXCEPTION 'FORBIDDEN_ADMIN_ACCESS_REQUIRED';
    END IF;

    UPDATE public."Leave"
    SET leave_status = 'approved',
        admin_remarks = p_remarks,
        leave_accepted_by_admin_id = p_user_id,
        reviewed_by = p_user_id,
        reviewed_at = now(),
        updated_at = now()
    WHERE id = p_leave_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'LEAVE_REQUEST_NOT_FOUND';
    END IF;

    INSERT INTO public.audit_logs (user_id, user_name, user_email, action, entity, entity_id, payload, ip_address)
    VALUES (
        v_caller."user_Id",
        v_caller.full_name,
        v_caller.email,
        'LEAVE_APPROVED',
        'leave_requests',
        p_leave_id::text,
        jsonb_build_object('remarks', p_remarks),
        p_ip_address
    );

    RETURN jsonb_build_object('success', true, 'status', 'approved');
END;
$$;

-- ----------------------------------------------------------------------------
-- RPC 18: REJECT LEAVE REQUEST (MANDATORY REASON)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rpc_reject_leave(
    p_user_id UUID,
    p_leave_id UUID,
    p_rejection_reason TEXT,
    p_ip_address TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
    v_caller RECORD;
BEGIN
    SELECT * INTO v_caller FROM public."User" WHERE "user_Id" = p_user_id;
    IF NOT FOUND OR v_caller.user_role NOT IN ('super_admin', 'admin') THEN
        RAISE EXCEPTION 'FORBIDDEN_ADMIN_ACCESS_REQUIRED';
    END IF;

    IF p_rejection_reason IS NULL OR TRIM(p_rejection_reason) = '' THEN
        RAISE EXCEPTION 'REJECTION_REASON_MANDATORY';
    END IF;

    UPDATE public."Leave"
    SET leave_status = 'rejected',
        rejection_reason = p_rejection_reason,
        admin_remarks = p_rejection_reason,
        reviewed_by = p_user_id,
        reviewed_at = now(),
        updated_at = now()
    WHERE id = p_leave_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'LEAVE_REQUEST_NOT_FOUND';
    END IF;

    INSERT INTO public.audit_logs (user_id, user_name, user_email, action, entity, entity_id, payload, ip_address)
    VALUES (
        v_caller."user_Id",
        v_caller.full_name,
        v_caller.email,
        'LEAVE_REJECTED',
        'leave_requests',
        p_leave_id::text,
        jsonb_build_object('rejection_reason', p_rejection_reason),
        p_ip_address
    );

    RETURN jsonb_build_object('success', true, 'status', 'rejected');
END;
$$;

-- ----------------------------------------------------------------------------
-- RPC 19: LIST OFFICIAL OUT DUTY SESSIONS
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rpc_list_official_duties(
    p_user_id UUID,
    p_office_id UUID DEFAULT NULL,
    p_status TEXT DEFAULT 'all'
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
    v_caller RECORD;
    v_admin_offices UUID[];
    v_result JSONB;
BEGIN
    SELECT * INTO v_caller FROM public."User" WHERE "user_Id" = p_user_id;
    IF NOT FOUND OR v_caller.user_role NOT IN ('super_admin', 'admin') THEN
        RAISE EXCEPTION 'FORBIDDEN_ADMIN_ACCESS_REQUIRED';
    END IF;

    IF v_caller.user_role = 'admin' THEN
        SELECT array_agg(office_id) INTO v_admin_offices
        FROM public.office_admin_assignments
        WHERE user_id = p_user_id;

        IF p_office_id IS NOT NULL AND NOT (p_office_id = ANY(v_admin_offices)) THEN
            RAISE EXCEPTION 'ACCESS_DENIED_TO_OFFICE';
        END IF;
    END IF;

    SELECT COALESCE(jsonb_agg(
        jsonb_build_object(
            'id', d.id,
            'employee_id', d.employee_id,
            'office_id', d.office_id,
            'session_id', d.session_id,
            'attendance_date', d.attendance_date,
            'destination', d.destination,
            'reason', d.reason,
            'expected_return_time', d.expected_return_time,
            'start_time', d.start_time,
            'end_time', d.end_time,
            'duration_minutes', d.duration_minutes,
            'evidence_latitude', d.evidence_latitude,
            'evidence_longitude', d.evidence_longitude,
            'approval_status', d.approval_status,
            'reviewed_by', d.reviewed_by,
            'reviewed_at', d.reviewed_at,
            'admin_remarks', COALESCE(d.admin_remarks, d.rejection_reason),
            'created_at', d.created_at
        ) ORDER BY d.created_at DESC
    ), '[]'::jsonb)
    INTO v_result
    FROM public.official_duty_requests d
    WHERE (
        p_office_id IS NULL OR d.office_id = p_office_id
    )
    AND (
        v_caller.user_role = 'super_admin' OR d.office_id = ANY(v_admin_offices)
    )
    AND (
        p_status IS NULL OR p_status = 'all' OR d.approval_status = p_status
    );

    RETURN v_result;
END;
$$;

-- ----------------------------------------------------------------------------
-- RPC 20: APPROVE OFFICIAL DUTY
-- Business Rule: Verified duration added to confirmed_working_minutes
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rpc_approve_official_duty(
    p_user_id UUID,
    p_duty_id UUID,
    p_remarks TEXT,
    p_ip_address TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
    v_caller RECORD;
    v_duty RECORD;
    v_hours NUMERIC(6, 1);
BEGIN
    SELECT * INTO v_caller FROM public."User" WHERE "user_Id" = p_user_id;
    IF NOT FOUND OR v_caller.user_role NOT IN ('super_admin', 'admin') THEN
        RAISE EXCEPTION 'FORBIDDEN_ADMIN_ACCESS_REQUIRED';
    END IF;

    SELECT * INTO v_duty FROM public.official_duty_requests WHERE id = p_duty_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'OFFICIAL_DUTY_NOT_FOUND';
    END IF;

    UPDATE public.official_duty_requests
    SET approval_status = 'approved',
        admin_remarks = p_remarks,
        reviewed_by = p_user_id,
        reviewed_at = now()
    WHERE id = p_duty_id;

    v_hours := ROUND((v_duty.duration_minutes / 60.0)::numeric, 1);

    IF v_duty.session_id IS NOT NULL THEN
        UPDATE public."Attendance"
        SET confirmed_working_minutes = confirmed_working_minutes + v_duty.duration_minutes,
            approved_official_work_minutes = approved_official_work_minutes + v_duty.duration_minutes,
            pending_official_work_minutes = GREATEST(0, pending_official_work_minutes - v_duty.duration_minutes),
            working_hours = ROUND(((confirmed_working_minutes + v_duty.duration_minutes) / 60.0)::numeric, 2),
            updated_at = now()
        WHERE attendance_id = v_duty.session_id;
    ELSE
        UPDATE public."Attendance"
        SET confirmed_working_minutes = confirmed_working_minutes + v_duty.duration_minutes,
            approved_official_work_minutes = approved_official_work_minutes + v_duty.duration_minutes,
            pending_official_work_minutes = GREATEST(0, pending_official_work_minutes - v_duty.duration_minutes),
            working_hours = ROUND(((confirmed_working_minutes + v_duty.duration_minutes) / 60.0)::numeric, 2),
            updated_at = now()
        WHERE emp_id = v_duty.employee_id AND attendance_date = v_duty.attendance_date;
    END IF;

    INSERT INTO public.audit_logs (user_id, user_name, user_email, action, entity, entity_id, payload, ip_address)
    VALUES (
        v_caller."user_Id",
        v_caller.full_name,
        v_caller.email,
        'OFFICIAL_DUTY_APPROVED',
        'official_duty_requests',
        p_duty_id::text,
        jsonb_build_object('duration_minutes', v_duty.duration_minutes, 'confirmed_hours_added', v_hours, 'remarks', p_remarks),
        p_ip_address
    );

    RETURN jsonb_build_object(
        'success', true,
        'approval_status', 'approved',
        'confirmed_hours_added', v_hours
    );
END;
$$;

-- ----------------------------------------------------------------------------
-- RPC 21: REJECT OFFICIAL DUTY (MANDATORY REASON)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rpc_reject_official_duty(
    p_user_id UUID,
    p_duty_id UUID,
    p_rejection_reason TEXT,
    p_ip_address TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
    v_caller RECORD;
    v_duty RECORD;
BEGIN
    SELECT * INTO v_caller FROM public."User" WHERE "user_Id" = p_user_id;
    IF NOT FOUND OR v_caller.user_role NOT IN ('super_admin', 'admin') THEN
        RAISE EXCEPTION 'FORBIDDEN_ADMIN_ACCESS_REQUIRED';
    END IF;

    IF p_rejection_reason IS NULL OR TRIM(p_rejection_reason) = '' THEN
        RAISE EXCEPTION 'REJECTION_REASON_MANDATORY';
    END IF;

    SELECT * INTO v_duty FROM public.official_duty_requests WHERE id = p_duty_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'OFFICIAL_DUTY_NOT_FOUND';
    END IF;

    UPDATE public.official_duty_requests
    SET approval_status = 'rejected',
        rejection_reason = p_rejection_reason,
        admin_remarks = p_rejection_reason,
        reviewed_by = p_user_id,
        reviewed_at = now()
    WHERE id = p_duty_id;

    IF v_duty.session_id IS NOT NULL THEN
        UPDATE public."Attendance"
        SET pending_official_work_minutes = GREATEST(0, pending_official_work_minutes - v_duty.duration_minutes),
            updated_at = now()
        WHERE attendance_id = v_duty.session_id;
    END IF;

    INSERT INTO public.audit_logs (user_id, user_name, user_email, action, entity, entity_id, payload, ip_address)
    VALUES (
        v_caller."user_Id",
        v_caller.full_name,
        v_caller.email,
        'OFFICIAL_DUTY_REJECTED',
        'official_duty_requests',
        p_duty_id::text,
        jsonb_build_object('rejection_reason', p_rejection_reason),
        p_ip_address
    );

    RETURN jsonb_build_object(
        'success', true,
        'approval_status', 'rejected'
    );
END;
$$;

-- ----------------------------------------------------------------------------
-- RPC 22: LIST ATTENDANCE CORRECTIONS
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rpc_list_corrections(
    p_user_id UUID,
    p_office_id UUID DEFAULT NULL,
    p_status TEXT DEFAULT 'all'
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
    v_caller RECORD;
    v_admin_offices UUID[];
    v_result JSONB;
BEGIN
    SELECT * INTO v_caller FROM public."User" WHERE "user_Id" = p_user_id;
    IF NOT FOUND OR v_caller.user_role NOT IN ('super_admin', 'admin') THEN
        RAISE EXCEPTION 'FORBIDDEN_ADMIN_ACCESS_REQUIRED';
    END IF;

    IF v_caller.user_role = 'admin' THEN
        SELECT array_agg(office_id) INTO v_admin_offices
        FROM public.office_admin_assignments
        WHERE user_id = p_user_id;

        IF p_office_id IS NOT NULL AND NOT (p_office_id = ANY(v_admin_offices)) THEN
            RAISE EXCEPTION 'ACCESS_DENIED_TO_OFFICE';
        END IF;
    END IF;

    SELECT COALESCE(jsonb_agg(
        jsonb_build_object(
            'id', c.id,
            'employee_id', c.employee_id,
            'office_id', c.office_id,
            'session_id', c.session_id,
            'attendance_date', c.attendance_date,
            'requested_check_in', c.requested_check_in,
            'requested_check_out', c.requested_check_out,
            'reason', c.reason,
            'status', c.status,
            'reviewed_by', c.reviewed_by,
            'reviewed_at', c.reviewed_at,
            'admin_remarks', COALESCE(c.admin_remarks, c.rejection_reason),
            'created_at', c.created_at
        ) ORDER BY c.created_at DESC
    ), '[]'::jsonb)
    INTO v_result
    FROM public.attendance_corrections c
    WHERE (
        p_office_id IS NULL OR c.office_id = p_office_id
    )
    AND (
        v_caller.user_role = 'super_admin' OR c.office_id = ANY(v_admin_offices)
    )
    AND (
        p_status IS NULL OR p_status = 'all' OR c.status = p_status
    );

    RETURN v_result;
END;
$$;

-- ----------------------------------------------------------------------------
-- RPC 23: APPROVE ATTENDANCE CORRECTION & ADJUST TIMESTAMPS
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rpc_approve_correction(
    p_user_id UUID,
    p_correction_id UUID,
    p_remarks TEXT,
    p_ip_address TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
    v_caller RECORD;
    v_correction RECORD;
    v_worked_minutes NUMERIC(10, 2);
BEGIN
    SELECT * INTO v_caller FROM public."User" WHERE "user_Id" = p_user_id;
    IF NOT FOUND OR v_caller.user_role NOT IN ('super_admin', 'admin') THEN
        RAISE EXCEPTION 'FORBIDDEN_ADMIN_ACCESS_REQUIRED';
    END IF;

    SELECT * INTO v_correction FROM public.attendance_corrections WHERE id = p_correction_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'CORRECTION_NOT_FOUND';
    END IF;

    UPDATE public.attendance_corrections
    SET status = 'approved',
        admin_remarks = p_remarks,
        reviewed_by = p_user_id,
        reviewed_at = now()
    WHERE id = p_correction_id;

    IF v_correction.session_id IS NOT NULL THEN
        IF v_correction.requested_check_in IS NOT NULL AND v_correction.requested_check_out IS NOT NULL THEN
            v_worked_minutes := EXTRACT(EPOCH FROM (v_correction.requested_check_out - v_correction.requested_check_in)) / 60.0;
        END IF;

        UPDATE public."Attendance"
        SET check_in_time = COALESCE(v_correction.requested_check_in, check_in_time),
            check_out_time = COALESCE(v_correction.requested_check_out, check_out_time),
            check_in = COALESCE(v_correction.requested_check_in::time, check_in),
            check_out = COALESCE(v_correction.requested_check_out::time, check_out),
            confirmed_working_minutes = COALESCE(v_worked_minutes, confirmed_working_minutes),
            office_working_minutes = COALESCE(v_worked_minutes, office_working_minutes),
            working_hours = ROUND((COALESCE(v_worked_minutes, confirmed_working_minutes) / 60.0)::numeric, 2),
            admin_remarks = p_remarks,
            updated_at = now()
        WHERE attendance_id = v_correction.session_id;
    END IF;

    INSERT INTO public.audit_logs (user_id, user_name, user_email, action, entity, entity_id, payload, ip_address)
    VALUES (
        v_caller."user_Id",
        v_caller.full_name,
        v_caller.email,
        'ATTENDANCE_CORRECTION_APPROVED',
        'attendance_corrections',
        p_correction_id::text,
        jsonb_build_object('remarks', p_remarks),
        p_ip_address
    );

    RETURN jsonb_build_object('success', true, 'status', 'approved');
END;
$$;

-- ----------------------------------------------------------------------------
-- RPC 24: REJECT ATTENDANCE CORRECTION
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rpc_reject_correction(
    p_user_id UUID,
    p_correction_id UUID,
    p_rejection_reason TEXT,
    p_ip_address TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
    v_caller RECORD;
BEGIN
    SELECT * INTO v_caller FROM public."User" WHERE "user_Id" = p_user_id;
    IF NOT FOUND OR v_caller.user_role NOT IN ('super_admin', 'admin') THEN
        RAISE EXCEPTION 'FORBIDDEN_ADMIN_ACCESS_REQUIRED';
    END IF;

    IF p_rejection_reason IS NULL OR TRIM(p_rejection_reason) = '' THEN
        RAISE EXCEPTION 'REJECTION_REASON_MANDATORY';
    END IF;

    UPDATE public.attendance_corrections
    SET status = 'rejected',
        rejection_reason = p_rejection_reason,
        admin_remarks = p_rejection_reason,
        reviewed_by = p_user_id,
        reviewed_at = now()
    WHERE id = p_correction_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'CORRECTION_NOT_FOUND';
    END IF;

    INSERT INTO public.audit_logs (user_id, user_name, user_email, action, entity, entity_id, payload, ip_address)
    VALUES (
        v_caller."user_Id",
        v_caller.full_name,
        v_caller.email,
        'ATTENDANCE_CORRECTION_REJECTED',
        'attendance_corrections',
        p_correction_id::text,
        jsonb_build_object('rejection_reason', p_rejection_reason),
        p_ip_address
    );

    RETURN jsonb_build_object('success', true, 'status', 'rejected');
END;
$$;

-- ----------------------------------------------------------------------------
-- RPC 25: SUPER ADMIN SESSION OVERRIDE (SUPER ADMIN ONLY)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rpc_override_attendance_session(
    p_user_id UUID,
    p_session_id UUID,
    p_check_in_time TIMESTAMPTZ,
    p_check_out_time TIMESTAMPTZ,
    p_active_status TEXT,
    p_confirmed_working_minutes NUMERIC,
    p_actual_break_minutes NUMERIC,
    p_admin_remarks TEXT,
    p_ip_address TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
    v_caller RECORD;
    v_updated RECORD;
BEGIN
    SELECT * INTO v_caller FROM public."User" WHERE "user_Id" = p_user_id;
    IF NOT FOUND OR v_caller.user_role <> 'super_admin' THEN
        RAISE EXCEPTION 'FORBIDDEN_SUPER_ADMIN_REQUIRED';
    END IF;

    IF p_admin_remarks IS NULL OR TRIM(p_admin_remarks) = '' THEN
        RAISE EXCEPTION 'ADMIN_REMARKS_MANDATORY_FOR_OVERRIDE';
    END IF;

    UPDATE public."Attendance"
    SET check_in_time = COALESCE(p_check_in_time, check_in_time),
        check_out_time = COALESCE(p_check_out_time, check_out_time),
        check_in = COALESCE(p_check_in_time::time, check_in),
        check_out = COALESCE(p_check_out_time::time, check_out),
        attendance_stauts = COALESCE(p_active_status, attendance_stauts),
        confirmed_working_minutes = COALESCE(p_confirmed_working_minutes, confirmed_working_minutes),
        actual_break_minutes = COALESCE(p_actual_break_minutes, actual_break_minutes),
        working_hours = ROUND((COALESCE(p_confirmed_working_minutes, confirmed_working_minutes) / 60.0)::numeric, 2),
        admin_remarks = p_admin_remarks,
        updated_at = now()
    WHERE attendance_id = p_session_id
    RETURNING * INTO v_updated;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'SESSION_NOT_FOUND';
    END IF;

    INSERT INTO public.audit_logs (user_id, user_name, user_email, action, entity, entity_id, payload, ip_address)
    VALUES (
        v_caller."user_Id",
        v_caller.full_name || ' (Super Admin)',
        v_caller.email,
        'ATTENDANCE_OVERRIDDEN',
        'attendance_sessions',
        p_session_id::text,
        jsonb_build_object(
            'check_in_time', p_check_in_time,
            'check_out_time', p_check_out_time,
            'active_status', p_active_status,
            'confirmed_working_minutes', p_confirmed_working_minutes,
            'actual_break_minutes', p_actual_break_minutes,
            'admin_remarks', p_admin_remarks
        ),
        p_ip_address
    );

    RETURN jsonb_build_object(
        'success', true,
        'session', jsonb_build_object(
            'id', v_updated.attendance_id,
            'employee_id', v_updated.emp_id,
            'check_in_time', v_updated.check_in_time,
            'check_out_time', v_updated.check_out_time,
            'active_status', v_updated.attendance_stauts,
            'confirmed_working_minutes', v_updated.confirmed_working_minutes,
            'actual_break_minutes', v_updated.actual_break_minutes,
            'admin_remarks', v_updated.admin_remarks
        )
    );
END;
$$;

-- ----------------------------------------------------------------------------
-- RPC 26: ATTENDANCE ANALYTICS REPORT
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rpc_get_attendance_report(
    p_user_id UUID,
    p_office_id TEXT DEFAULT 'all',
    p_timeframe TEXT DEFAULT 'month',
    p_date DATE DEFAULT CURRENT_DATE,
    p_search TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
    v_caller RECORD;
    v_admin_offices UUID[];
    v_is_all BOOLEAN := false;
    v_target_office_id UUID := NULL;
    v_start_date DATE;
    v_end_date DATE;
    v_result JSONB;
BEGIN
    SELECT * INTO v_caller FROM public."User" WHERE "user_Id" = p_user_id;
    IF NOT FOUND OR v_caller.user_role NOT IN ('super_admin', 'admin') THEN
        RAISE EXCEPTION 'FORBIDDEN_ADMIN_ACCESS_REQUIRED';
    END IF;

    IF p_timeframe = 'date' THEN
        v_start_date := p_date;
        v_end_date := p_date;
    ELSIF p_timeframe = 'week' THEN
        v_start_date := date_trunc('week', p_date::timestamp)::date;
        v_end_date := (v_start_date + interval '6 days')::date;
    ELSIF p_timeframe = 'year' THEN
        v_start_date := date_trunc('year', p_date::timestamp)::date;
        v_end_date := (date_trunc('year', p_date::timestamp) + interval '1 year - 1 day')::date;
    ELSE
        v_start_date := date_trunc('month', p_date::timestamp)::date;
        v_end_date := (date_trunc('month', p_date::timestamp) + interval '1 month - 1 day')::date;
    END IF;

    IF v_caller.user_role = 'super_admin' THEN
        IF p_office_id IS NULL OR p_office_id = '' OR p_office_id = 'all' THEN
            v_is_all := true;
        ELSE
            v_target_office_id := p_office_id::uuid;
        END IF;
    ELSE
        SELECT array_agg(office_id) INTO v_admin_offices
        FROM public.office_admin_assignments
        WHERE user_id = p_user_id;

        IF p_office_id IS NOT NULL AND p_office_id <> 'all' AND p_office_id <> '' THEN
            v_target_office_id := p_office_id::uuid;
        ELSE
            v_target_office_id := v_admin_offices[1];
        END IF;
    END IF;

    SELECT COALESCE(jsonb_agg(
        jsonb_build_object(
            'employee_id', e.emp_id,
            'employee_code', e.employee_code,
            'full_name', e.emp_name,
            'designation', COALESCE(e.emp_official, 'Staff'),
            'total_working_days', 22,
            'days_present', COALESCE(stats.days_present, 0),
            'days_absent', GREATEST(0, 22 - COALESCE(stats.days_present, 0)),
            'total_working_minutes', COALESCE(stats.total_working_minutes, 0),
            'total_break_minutes', COALESCE(stats.total_break_minutes, 0),
            'approved_outduty_minutes', COALESCE(stats.approved_outduty_minutes, 0),
            'overtime_minutes', GREATEST(0, COALESCE(stats.total_working_minutes, 0) - (COALESCE(stats.days_present, 0) * 450)),
            'deficit_minutes', GREATEST(0, (COALESCE(stats.days_present, 0) * 450) - COALESCE(stats.total_working_minutes, 0))
        )
    ), '[]'::jsonb)
    INTO v_result
    FROM public."Employee" e
    LEFT JOIN (
        SELECT
            a.emp_id,
            COUNT(DISTINCT a.attendance_date) AS days_present,
            SUM(COALESCE(a.confirmed_working_minutes, 0)) AS total_working_minutes,
            SUM(COALESCE(a.actual_break_minutes, 0)) AS total_break_minutes,
            SUM(COALESCE(a.approved_official_work_minutes, 0)) AS approved_outduty_minutes
        FROM public."Attendance" a
        WHERE a.attendance_date BETWEEN v_start_date AND v_end_date
        GROUP BY a.emp_id
    ) stats ON e.emp_id = stats.emp_id
    WHERE e.status = 'active'
    AND (v_is_all = true OR (v_target_office_id IS NOT NULL AND e.office_id = v_target_office_id) OR (v_target_office_id IS NULL AND e.office_id = ANY(v_admin_offices)))
    AND (
        p_search IS NULL OR p_search = '' OR
        e.emp_name ILIKE '%' || p_search || '%' OR
        e.employee_code ILIKE '%' || p_search || '%'
    );

    RETURN v_result;
END;
$$;

-- ----------------------------------------------------------------------------
-- RPC 27: GET SYSTEM AUDIT LOGS (SUPER ADMIN ONLY)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rpc_get_audit_logs(
    p_user_id UUID,
    p_action TEXT DEFAULT NULL,
    p_limit INT DEFAULT 100
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
    v_caller RECORD;
    v_result JSONB;
BEGIN
    SELECT * INTO v_caller FROM public."User" WHERE "user_Id" = p_user_id;
    IF NOT FOUND OR v_caller.user_role <> 'super_admin' THEN
        RAISE EXCEPTION 'FORBIDDEN_SUPER_ADMIN_REQUIRED';
    END IF;

    SELECT COALESCE(jsonb_agg(
        jsonb_build_object(
            'id', l.id,
            'user_id', l.user_id,
            'user_name', l.user_name,
            'user_email', l.user_email,
            'action', l.action,
            'entity', l.entity,
            'entity_id', l.entity_id,
            'payload', l.payload,
            'ip_address', l.ip_address,
            'created_at', l.created_at
        ) ORDER BY l.created_at DESC
    ), '[]'::jsonb)
    INTO v_result
    FROM (
        SELECT * FROM public.audit_logs
        WHERE (p_action IS NULL OR p_action = '' OR action = p_action)
        ORDER BY created_at DESC
        LIMIT LEAST(GREATEST(p_limit, 1), 500)
    ) l;

    RETURN v_result;
END;
$$;

-- ----------------------------------------------------------------------------
-- RPC 28: RECORD CLIENT AUDIT EVENT
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rpc_record_audit_log(
    p_user_id UUID,
    p_action TEXT,
    p_entity TEXT,
    p_entity_id TEXT,
    p_payload JSONB DEFAULT '{}'::jsonb,
    p_ip_address TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
    v_caller RECORD;
    v_log_id UUID;
BEGIN
    SELECT * INTO v_caller FROM public."User" WHERE "user_Id" = p_user_id;

    INSERT INTO public.audit_logs (user_id, user_name, user_email, action, entity, entity_id, payload, ip_address)
    VALUES (
        v_caller."user_Id",
        COALESCE(v_caller.full_name, 'Client User'),
        v_caller.email,
        p_action,
        p_entity,
        p_entity_id,
        p_payload,
        p_ip_address
    )
    RETURNING id INTO v_log_id;

    RETURN jsonb_build_object('success', true, 'id', v_log_id);
END;
$$;

-- ----------------------------------------------------------------------------
-- RPC 29: INITIAL SUPER ADMIN & OFFICE SEEDING FUNCTION
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rpc_seed_initial_data(
    p_superadmin_email TEXT DEFAULT 'superadmin@tripurajalboard.gov.in',
    p_superadmin_name TEXT DEFAULT 'Er. Biplab Debbarma',
    p_superadmin_password TEXT DEFAULT 'SuperAdmin@TJB2026'
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
    v_office_id UUID;
    v_user RECORD;
    v_hash TEXT;
BEGIN
    SELECT id INTO v_office_id FROM public.offices WHERE office_name = 'Tripura Jal Board' LIMIT 1;
    IF v_office_id IS NULL THEN
        INSERT INTO public.offices (
            office_name, address, latitude, longitude, radius_meters,
            shift_start_time, shift_end_time, standard_break_allowance_minutes, break_grace_period_minutes, status
        )
        VALUES (
            'Tripura Jal Board',
            'Sakuntala Rd, Sadar, Agartala, Tripura 799001',
            23.831500,
            91.286800,
            100.00,
            '10:00 AM',
            '05:30 PM',
            60,
            15,
            'active'
        )
        RETURNING id INTO v_office_id;
    END IF;

    SELECT * INTO v_user FROM public."User" WHERE LOWER(email) = LOWER(TRIM(p_superadmin_email));
    v_hash := crypt(p_superadmin_password, gen_salt('bf'));

    IF v_user IS NULL THEN
        INSERT INTO public."User" (user_status, user_role, email, full_name, password_hash)
        VALUES (
            'active',
            'super_admin',
            LOWER(TRIM(p_superadmin_email)),
            p_superadmin_name,
            v_hash
        )
        RETURNING * INTO v_user;
    ELSE
        UPDATE public."User"
        SET user_role = 'super_admin',
            user_status = 'active',
            password_hash = v_hash,
            full_name = p_superadmin_name
        WHERE "user_Id" = v_user."user_Id"
        RETURNING * INTO v_user;
    END IF;

    RETURN jsonb_build_object(
        'success', true,
        'message', 'Initial Super Admin and Office seeded successfully',
        'office', jsonb_build_object('id', v_office_id, 'name', 'Tripura Jal Board'),
        'super_admin', jsonb_build_object(
            'id', v_user."user_Id",
            'email', v_user.email,
            'full_name', v_user.full_name,
            'role', v_user.user_role,
            'status', v_user.user_status
        )
    );
END;
$$;
