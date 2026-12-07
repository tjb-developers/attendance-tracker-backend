-- ============================================================================
-- Employee Self-Profile Edit Authorization Fix
-- Allows active Employees to update their OWN personal profile fields via
-- public.update_employee_profile(p_emp_id, p_profile), while blocking them from
-- editing other users' profiles or changing admin-managed fields (role, office,
-- employee_code, designation, DOJ, email, account status).
-- ============================================================================

CREATE OR REPLACE FUNCTION public.update_employee_profile(p_emp_id uuid, p_profile jsonb) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $_$
DECLARE
  a public."User"%ROWTYPE;
  v_target_user public."User"%ROWTYPE;
  v_emp public."Employee"%ROWTYPE;

  v_name text;
  v_email text;
  v_emp_code text;
  v_office_id uuid;

  v_can_edit boolean := false;

  -- Employee designation
  v_emp_desig text;

  -- Employee status
  v_status text;
  v_status_changed boolean := false;
  v_can_update_status boolean := false;

BEGIN

  -- 1. Authentication check
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Authentication required'
      USING ERRCODE = '28000';
  END IF;

  IF p_profile IS NULL
     OR jsonb_typeof(p_profile) <> 'object' THEN
    RAISE EXCEPTION 'Invalid profile payload'
      USING ERRCODE = '22023';
  END IF;

  -- 2. Verify actor
  SELECT *
  INTO a
  FROM public."User"
  WHERE "user_Id" = auth.uid()
  FOR SHARE;

  IF NOT FOUND
     OR a.user_status <> 'active'
     OR a.user_role NOT IN ('employee', 'admin', 'super_admin') THEN
    RAISE EXCEPTION 'Not authorized'
      USING ERRCODE = '42501';
  END IF;

  -- 3. Verify target user
  SELECT *
  INTO v_target_user
  FROM public."User"
  WHERE "user_Id" = p_emp_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Employee not found'
      USING ERRCODE = 'P0002';
  END IF;

  -- Super Admin profile cannot be edited
  IF v_target_user.user_role = 'super_admin' THEN
    RAISE EXCEPTION 'Super Admin profile is read-only'
      USING ERRCODE = '42501';
  END IF;

  -- 4. Get employee
  SELECT *
  INTO v_emp
  FROM public."Employee"
  WHERE emp_id = p_emp_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Employee not found'
      USING ERRCODE = 'P0002';
  END IF;

  -- 5. Role-based profile edit permission
  IF a.user_role = 'super_admin' THEN

    v_can_edit := true;

  ELSIF a.user_role = 'admin' THEN

    IF p_emp_id = auth.uid() THEN

      v_can_edit := true;

    ELSIF v_target_user.user_role = 'employee'
      AND (
        v_emp.emp_official_id = a.office_id
        OR EXISTS (
          SELECT 1
          FROM public."AdminOffice" ao
          WHERE ao.admin_id = auth.uid()
            AND ao.office_id = v_emp.emp_official_id
        )
      ) THEN

      v_can_edit := true;

    END IF;

  ELSIF a.user_role = 'employee' THEN

    IF p_emp_id = auth.uid() THEN
      v_can_edit := true;
    END IF;

  END IF;

  IF NOT v_can_edit THEN
    RAISE EXCEPTION 'Not authorized to edit this profile'
      USING ERRCODE = '42501';
  END IF;

  -- 6. Employee name validation
  IF p_profile ? 'emp_name' THEN

    v_name := nullif(
      btrim(p_profile->>'emp_name'), ''
    );

    IF v_name IS NULL
       OR char_length(v_name) < 2
       OR char_length(v_name) > 150 THEN

      RAISE EXCEPTION
        'Employee name must be 2-150 characters'
        USING ERRCODE = '22023';

    END IF;

  ELSE
    v_name := v_emp.emp_name;
  END IF;

  -- 7. Employee email validation (Admin / Super Admin only)
  IF p_profile ? 'emp_email'
     AND a.user_role IN ('admin', 'super_admin') THEN

    v_email := lower(
      nullif(btrim(p_profile->>'emp_email'), '')
    );

    IF v_email IS NULL
       OR v_email !~*
       '^[A-Z0-9._%+\-]+@[A-Z0-9.\-]+\.[A-Z]{2,}$'
    THEN

      RAISE EXCEPTION 'Invalid email address'
        USING ERRCODE = '22023';

    END IF;

  ELSE
    v_email := v_emp.emp_email;
  END IF;

  -- 8. Employee code validation (Super Admin only)
  IF p_profile ? 'employee_code'
     AND a.user_role = 'super_admin' THEN

    v_emp_code := nullif(
      upper(btrim(p_profile->>'employee_code')), ''
    );

    IF v_emp_code IS NULL
       OR char_length(v_emp_code) > 100 THEN

      RAISE EXCEPTION
        'Employee code must be 1-100 characters'
        USING ERRCODE = '22023';

    END IF;

  ELSE
    v_emp_code := v_emp.employee_code;
  END IF;

  -- 9. Office update - Super Admin only
  IF a.user_role = 'super_admin'
     AND p_profile ? 'office_id'
     AND nullif(
       p_profile->>'office_id', ''
     ) IS NOT NULL THEN

    v_office_id :=
      (p_profile->>'office_id')::uuid;

    PERFORM 1
    FROM public."Office"
    WHERE office_id = v_office_id
    FOR SHARE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Office does not exist'
        USING ERRCODE = '22023';
    END IF;

  ELSE
    v_office_id := v_emp.emp_official_id;
  END IF;

  -- 10. Employee designation update (Admin / Super Admin only)
  IF p_profile ? 'emp_desig'
     AND a.user_role IN ('admin', 'super_admin') THEN

    v_emp_desig := nullif(
      btrim(p_profile->>'emp_desig'), ''
    );

    IF v_emp_desig IS NOT NULL
       AND char_length(v_emp_desig) > 150 THEN

      RAISE EXCEPTION
        'Employee designation must not exceed 150 characters'
        USING ERRCODE = '22023';

    END IF;

  ELSE

    v_emp_desig := v_emp.emp_desig;

  END IF;

  -- 11. Employee status update validation (Admin / Super Admin only)
  IF p_profile ? 'user_status' THEN

    v_status := lower(
      btrim(coalesce(p_profile->>'user_status', ''))
    );

    IF v_status NOT IN ('active', 'inactive') THEN
      RAISE EXCEPTION
        'Status must be active or inactive'
        USING ERRCODE = '22023';
    END IF;

    -- Only Employee accounts can have status changed through this RPC
    IF v_target_user.user_role <> 'employee' THEN
      RAISE EXCEPTION
        'Only Employee account status can be updated'
        USING ERRCODE = '42501';
    END IF;

    -- Super Admin can update any employee status
    IF a.user_role = 'super_admin' THEN

      v_can_update_status := true;

    -- Admin can update employees within assigned offices only
    ELSIF a.user_role = 'admin' THEN

      IF (
        v_emp.emp_official_id = a.office_id
        OR EXISTS (
          SELECT 1
          FROM public."AdminOffice" ao
          WHERE ao.admin_id = auth.uid()
            AND ao.office_id = v_emp.emp_official_id
        )
      ) THEN

        v_can_update_status := true;

      END IF;

    END IF;

    IF NOT v_can_update_status THEN
      RAISE EXCEPTION
        'Not authorized to change employee status'
        USING ERRCODE = '42501';
    END IF;

    v_status_changed := true;

  ELSE

    v_status := v_target_user.user_status::text;

  END IF;

  -- 12. UPDATE EMPLOYEE TABLE
  UPDATE public."Employee"
  SET

    emp_name = v_name,

    emp_email = v_email,

    employee_code = v_emp_code,

    emp_official_id = v_office_id,

    emp_desig = v_emp_desig,

    emp_phone = CASE
      WHEN p_profile ? 'emp_phone'
      THEN nullif(
        btrim(p_profile->>'emp_phone'), ''
      )
      ELSE emp_phone
    END,

    emp_locality = CASE
      WHEN p_profile ? 'emp_locality'
      THEN p_profile->>'emp_locality'
      ELSE emp_locality
    END,

    emp_city = CASE
      WHEN p_profile ? 'emp_city'
      THEN p_profile->>'emp_city'
      ELSE emp_city
    END,

    emp_state = CASE
      WHEN p_profile ? 'emp_state'
      THEN p_profile->>'emp_state'
      ELSE emp_state
    END,

    emp_pin = CASE
      WHEN p_profile ? 'emp_pin'
      THEN nullif(
        p_profile->>'emp_pin', ''
      )::integer
      ELSE emp_pin
    END,

    "emp_DOB" = CASE
      WHEN p_profile ? 'emp_DOB'
      THEN nullif(
        p_profile->>'emp_DOB', ''
      )::date
      ELSE "emp_DOB"
    END,

    "emp_DOJ" = CASE
      WHEN p_profile ? 'emp_DOJ'
           AND a.user_role IN ('admin', 'super_admin')
      THEN nullif(
        p_profile->>'emp_DOJ', ''
      )::date
      ELSE "emp_DOJ"
    END,

    emp_photo_url = CASE
      WHEN p_profile ? 'emp_photo_url'
      THEN p_profile->>'emp_photo_url'
      ELSE emp_photo_url
    END

  WHERE emp_id = p_emp_id

  RETURNING * INTO v_emp;

  -- 13. UPDATE USER TABLE (Office + Status in same transaction)
  IF v_office_id IS DISTINCT FROM v_target_user.office_id
     OR v_status_changed THEN

    UPDATE public."User"
    SET

      office_id = v_office_id,

      user_status =
        v_status::public.attendance_user_status,

      updated_at = now()

    WHERE "user_Id" = p_emp_id

    RETURNING * INTO v_target_user;

  END IF;

  -- 14. RETURN UPDATED PROFILE
  RETURN jsonb_build_object(
    'success', true,
    'employee',
      to_jsonb(v_emp) ||
      jsonb_build_object(
        'role', v_target_user.user_role::text,
        'status', v_target_user.user_status::text,
        'user_status', v_target_user.user_status::text,
        'office_id', v_emp.emp_official_id,
        'created_at', v_target_user.created_at
      )
  );

END;
$_$;
