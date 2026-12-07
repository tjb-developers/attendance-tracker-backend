-- ============================================================================
-- TRIPURA JAL BOARD ATTENDANCE SYSTEM - SAMPLE DATA SEED SCRIPT
-- ============================================================================
-- Seeds:
-- 1. Office: "Tripura Jal Board"
-- 2. Super Admin: "Er. Biplab Debbarma" (superadmin@tripurajalboard.gov.in)
-- 3. Branch Admin: "Smt. Ananya Roy" (admin.agartala@tripurajalboard.gov.in)
-- 4. Employees: Rajesh Debnath (EMP-1001), Pratima Das (EMP-1002), Subir Chakraborty (EMP-1003)
-- 5. Attendance sessions, breaks, leave requests, official duty requests
-- ============================================================================

DO $$
DECLARE
    v_office_id UUID;
    v_superadmin_id UUID;
    v_admin_id UUID;
    v_emp1_id UUID;
    v_emp2_id UUID;
    v_emp3_id UUID;
    v_session1_id UUID;
    v_session2_id UUID;
    v_session3_id UUID;
BEGIN
    -- 1. Office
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

    -- 2. Super Admin: Er. Biplab Debbarma
    SELECT "user_Id" INTO v_superadmin_id FROM public."User" WHERE LOWER(email) = 'superadmin@tripurajalboard.gov.in' LIMIT 1;
    IF v_superadmin_id IS NULL THEN
        INSERT INTO public."User" (user_status, user_role, email, full_name, password_hash)
        VALUES (
            'active',
            'super_admin',
            'superadmin@tripurajalboard.gov.in',
            'Er. Biplab Debbarma',
            crypt('SuperAdmin@TJB2026', gen_salt('bf'))
        )
        RETURNING "user_Id" INTO v_superadmin_id;
    END IF;

    -- 3. Branch Admin: Smt. Ananya Roy
    SELECT "user_Id" INTO v_admin_id FROM public."User" WHERE LOWER(email) = 'admin.agartala@tripurajalboard.gov.in' LIMIT 1;
    IF v_admin_id IS NULL THEN
        INSERT INTO public."User" (user_status, user_role, email, full_name, password_hash)
        VALUES (
            'active',
            'admin',
            'admin.agartala@tripurajalboard.gov.in',
            'Smt. Ananya Roy',
            crypt('Admin@123', gen_salt('bf'))
        )
        RETURNING "user_Id" INTO v_admin_id;

        INSERT INTO public.office_admin_assignments (user_id, office_id)
        VALUES (v_admin_id, v_office_id)
        ON CONFLICT DO NOTHING;
    END IF;

    -- 4. Employees
    -- Employee 1: Rajesh Debnath
    SELECT emp_id INTO v_emp1_id FROM public."Employee" WHERE employee_code = 'EMP-1001' LIMIT 1;
    IF v_emp1_id IS NULL THEN
        INSERT INTO public."Employee" (
            employee_code, emp_name, emp_official, emp_email, emp_phone,
            office_id, residential_address, emp_DOB, status
        )
        VALUES (
            'EMP-1001',
            'Rajesh Debnath',
            'Senior Executive Engineer',
            'rajesh.debnath@tripurajalboard.gov.in',
            '+91 94361 23456',
            v_office_id,
            'Banamalipur, Agartala, West Tripura',
            '1985-04-12',
            'active'
        )
        RETURNING emp_id INTO v_emp1_id;
    END IF;

    -- Employee 2: Pratima Das
    SELECT emp_id INTO v_emp2_id FROM public."Employee" WHERE employee_code = 'EMP-1002' LIMIT 1;
    IF v_emp2_id IS NULL THEN
        INSERT INTO public."Employee" (
            employee_code, emp_name, emp_official, emp_email, emp_phone,
            office_id, residential_address, emp_DOB, status
        )
        VALUES (
            'EMP-1002',
            'Pratima Das',
            'Assistant Engineer',
            'pratima.das@tripurajalboard.gov.in',
            '+91 94361 54321',
            v_office_id,
            'Ramnagar Road No 2, Agartala',
            '1992-08-20',
            'active'
        )
        RETURNING emp_id INTO v_emp2_id;
    END IF;

    -- Employee 3: Subir Chakraborty
    SELECT emp_id INTO v_emp3_id FROM public."Employee" WHERE employee_code = 'EMP-1003' LIMIT 1;
    IF v_emp3_id IS NULL THEN
        INSERT INTO public."Employee" (
            employee_code, emp_name, emp_official, emp_email, emp_phone,
            office_id, residential_address, emp_DOB, status
        )
        VALUES (
            'EMP-1003',
            'Subir Chakraborty',
            'Sub-Divisional Officer',
            'subir.c@tripurajalboard.gov.in',
            '+91 94361 88888',
            v_office_id,
            'Radhanagar, Agartala',
            '1990-05-15',
            'active'
        )
        RETURNING emp_id INTO v_emp3_id;
    END IF;

    -- 5. Attendance Sessions for Today
    -- Session 1: Rajesh Debnath (working)
    SELECT attendance_id INTO v_session1_id FROM public."Attendance" WHERE emp_id = v_emp1_id AND attendance_date = CURRENT_DATE LIMIT 1;
    IF v_session1_id IS NULL THEN
        INSERT INTO public."Attendance" (
            emp_id, attendance_date, attendance_stauts, check_in_time, check_in,
            check_in_distance_meters, check_in_latitude, check_in_longitude,
            office_working_minutes, actual_break_minutes, approved_official_work_minutes,
            pending_official_work_minutes, confirmed_working_minutes, working_hours
        )
        VALUES (
            v_emp1_id,
            CURRENT_DATE,
            'working',
            now() - interval '4 hours 5 minutes',
            (now() - interval '4 hours 5 minutes')::time,
            14.2,
            23.831600,
            91.286900,
            245,
            20,
            0,
            0,
            245,
            4.08
        )
        RETURNING attendance_id INTO v_session1_id;
    END IF;

    -- Session 2: Pratima Das (on_break with excess break)
    SELECT attendance_id INTO v_session2_id FROM public."Attendance" WHERE emp_id = v_emp2_id AND attendance_date = CURRENT_DATE LIMIT 1;
    IF v_session2_id IS NULL THEN
        INSERT INTO public."Attendance" (
            emp_id, attendance_date, attendance_stauts, check_in_time, check_in,
            check_in_distance_meters, check_in_latitude, check_in_longitude,
            office_working_minutes, actual_break_minutes, approved_official_work_minutes,
            pending_official_work_minutes, confirmed_working_minutes, working_hours
        )
        VALUES (
            v_emp2_id,
            CURRENT_DATE,
            'on_break',
            now() - interval '5 hours',
            (now() - interval '5 hours')::time,
            22.5,
            23.831550,
            91.286850,
            218,
            82, -- Excess: 82 > 60 + 15
            0,
            0,
            218,
            3.63
        )
        RETURNING attendance_id INTO v_session2_id;
    END IF;

    -- Session 3: Subir Chakraborty (on_outduty)
    SELECT attendance_id INTO v_session3_id FROM public."Attendance" WHERE emp_id = v_emp3_id AND attendance_date = CURRENT_DATE LIMIT 1;
    IF v_session3_id IS NULL THEN
        INSERT INTO public."Attendance" (
            emp_id, attendance_date, attendance_stauts, check_in_time, check_in,
            check_in_distance_meters, check_in_latitude, check_in_longitude,
            office_working_minutes, actual_break_minutes, approved_official_work_minutes,
            pending_official_work_minutes, confirmed_working_minutes, working_hours
        )
        VALUES (
            v_emp3_id,
            CURRENT_DATE,
            'on_outduty',
            now() - interval '3 hours 30 minutes',
            (now() - interval '3 hours 30 minutes')::time,
            18.0,
            23.831480,
            91.286820,
            90,
            0,
            0,
            120, -- Pending 120 minutes
            90,
            1.50
        )
        RETURNING attendance_id INTO v_session3_id;
    END IF;

    -- 6. Leave Requests
    IF NOT EXISTS (SELECT 1 FROM public."Leave" WHERE emp_id = v_emp1_id AND leave_status = 'pending') THEN
        INSERT INTO public."Leave" (
            emp_id, office_id, leave_type, leave_start_from, leave_end_on,
            "no._of_leave", leave_reason, leave_status
        )
        VALUES (
            v_emp1_id,
            v_office_id,
            'Casual Leave',
            CURRENT_DATE + interval '2 days',
            CURRENT_DATE + interval '3 days',
            2,
            'Family ceremony at ancestral home',
            'pending'
        );
    END IF;

    -- 7. Official Duty Request
    IF NOT EXISTS (SELECT 1 FROM public.official_duty_requests WHERE employee_id = v_emp3_id AND approval_status = 'pending') THEN
        INSERT INTO public.official_duty_requests (
            employee_id, office_id, session_id, attendance_date, destination,
            reason, expected_return_time, start_time, end_time, duration_minutes,
            evidence_latitude, evidence_longitude, approval_status
        )
        VALUES (
            v_emp3_id,
            v_office_id,
            v_session3_id,
            CURRENT_DATE,
            'Indranagar Over-Head Tank Reservoir (OHT-2)',
            'Main valve calibration and pressure leak inspection',
            '02:30 PM',
            now() - interval '2 hours',
            now(),
            120,
            23.841200,
            91.295400,
            'pending'
        );
    END IF;

    -- 8. Attendance Correction Request
    IF NOT EXISTS (SELECT 1 FROM public.attendance_corrections WHERE employee_id = v_emp1_id AND status = 'pending') THEN
        INSERT INTO public.attendance_corrections (
            employee_id, office_id, session_id, attendance_date,
            requested_check_in, requested_check_out, reason, status
        )
        VALUES (
            v_emp1_id,
            v_office_id,
            v_session1_id,
            CURRENT_DATE,
            now() - interval '4 hours 30 minutes',
            now() - interval '30 minutes',
            'Biometric machine latency at pump house gate',
            'pending'
        );
    END IF;

    -- 9. Initial Audit Log
    INSERT INTO public.audit_logs (user_id, user_name, user_email, action, entity, entity_id, payload, ip_address)
    VALUES (
        v_superadmin_id,
        'Er. Biplab Debbarma (Super Admin)',
        'superadmin@tripurajalboard.gov.in',
        'SYSTEM_INITIALIZED',
        'system',
        'bootstrap',
        jsonb_build_object('environment', 'production', 'version', '1.0.0'),
        '103.248.118.42'
    );
END;
$$;
