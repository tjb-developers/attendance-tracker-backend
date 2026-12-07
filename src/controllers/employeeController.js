import { supabaseAdmin, createUserClient } from '../config/supabase.js';
import { config } from '../config/env.js';
import { otpService, consumeOtpRecord } from '../services/otpService.js';
import { recordAuditLog } from '../services/auditService.js';

const EMPLOYEE_PHOTOS_BUCKET = 'Employee Photos';

const MIME_TO_EXT = {
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp'
};

export const cleanString = (val) => {
  if (val === undefined || val === null) return null;
  const s = String(val).trim();
  return s === '' ? null : s;
};

const firstNonEmpty = (...vals) => {
  for (const v of vals) {
    const cleaned = cleanString(v);
    if (cleaned !== null) return cleaned;
  }
  return null;
};

/**
 * Normalizes a phone string and enforces 10-digit (or +country + 10-digit) format.
 * Returns { phone, error }.
 */
export function normalizePhone(rawPhone) {
  const cleaned = cleanString(rawPhone);
  if (!cleaned) return { phone: null, error: null };
  const compact = cleaned.replace(/[\s\-]/g, '');
  if (!/^(?:\+[0-9]{1,3})?[0-9]{10}$/.test(compact)) {
    return {
      phone: null,
      error: 'Phone must be a valid 10-digit number'
    };
  }
  return { phone: compact, error: null };
}

/**
 * Uploads an image buffer to Supabase Storage bucket "Employee Photos" using supabaseAdmin (service_role).
 */
export async function uploadPhotoToStorage(file, userId, { cacheBust = false } = {}) {
  const ext = MIME_TO_EXT[file.mimetype] || 'jpg';
  const storagePath = `${userId}.${ext}`;

  const { error: uploadError } = await supabaseAdmin.storage
    .from(EMPLOYEE_PHOTOS_BUCKET)
    .upload(storagePath, file.buffer, {
      contentType: file.mimetype,
      upsert: true
    });

  if (uploadError) {
    return { storagePath: null, publicUrl: null, error: uploadError.message };
  }

  const { data: publicUrlData } = supabaseAdmin.storage
    .from(EMPLOYEE_PHOTOS_BUCKET)
    .getPublicUrl(storagePath);

  const baseUrl = publicUrlData?.publicUrl || null;
  const publicUrl = baseUrl && cacheBust ? `${baseUrl}?v=${Date.now()}` : baseUrl;

  return { storagePath, publicUrl, error: null };
}

/**
 * Shared profile update builder for PUT /employees/:id and PUT /admins/:id.
 */
export function buildProfileUpdatePayload(body) {
  const payload = {};

  if (body.emp_name !== undefined || body.full_name !== undefined) {
    const name = firstNonEmpty(body.emp_name, body.full_name);
    if (name !== null) payload.emp_name = name;
  }

  if (body.emp_email !== undefined || body.email !== undefined) {
    const email = firstNonEmpty(body.emp_email, body.email);
    if (email !== null) payload.emp_email = email.toLowerCase();
  }

  if (body.employee_code !== undefined && cleanString(body.employee_code) !== null) {
    payload.employee_code = cleanString(body.employee_code).toUpperCase();
  }

  if (body.emp_phone !== undefined || body.mobile_number !== undefined) {
    const rawPhone = firstNonEmpty(body.emp_phone, body.mobile_number);
    const { phone, error } = normalizePhone(rawPhone);
    if (error) return { payload: null, error };
    payload.emp_phone = phone;
  }

  if (body.emp_locality !== undefined || body.residential_address !== undefined) {
    payload.emp_locality = firstNonEmpty(body.emp_locality, body.residential_address);
    const singleAddressUpdate =
      body.residential_address !== undefined &&
      body.emp_locality === undefined &&
      body.emp_city === undefined &&
      body.emp_state === undefined &&
      body.emp_pin === undefined;
    if (singleAddressUpdate) {
      payload.emp_city = null;
      payload.emp_state = null;
      payload.emp_pin = null;
    }
  }

  if (body.emp_city !== undefined) {
    payload.emp_city = cleanString(body.emp_city);
  }

  if (body.emp_state !== undefined) {
    payload.emp_state = cleanString(body.emp_state);
  }

  if (body.emp_pin !== undefined) {
    const pinStr = cleanString(body.emp_pin);
    payload.emp_pin = pinStr ? parseInt(pinStr, 10) : null;
  }

  if (body.emp_DOB !== undefined || body.date_of_birth !== undefined) {
    payload.emp_DOB = firstNonEmpty(body.emp_DOB, body.date_of_birth);
  }

  if (body.emp_DOJ !== undefined) {
    payload.emp_DOJ = cleanString(body.emp_DOJ);
  }

  if (body.emp_photo_url !== undefined) {
    payload.emp_photo_url = cleanString(body.emp_photo_url);
  }

  if (
    body.emp_desig !== undefined ||
    body.designation !== undefined ||
    body.emp_designation !== undefined
  ) {
    payload.emp_desig = firstNonEmpty(body.emp_desig, body.designation, body.emp_designation);
  }

  if (body.user_status !== undefined || body.status !== undefined) {
    const rawStatus = firstNonEmpty(body.user_status, body.status);
    if (rawStatus !== null) {
      payload.user_status = rawStatus.toLowerCase();
    }
  }

  const assignedOffices = Array.isArray(body.assigned_office_ids) ? body.assigned_office_ids : undefined;
  const primaryOffice = firstNonEmpty(body.emp_official_id, body.office_id);

  if (assignedOffices !== undefined) {
    const finalPrimary = primaryOffice || assignedOffices[0] || null;
    if (finalPrimary) {
      payload.office_id = finalPrimary;
      payload.assigned_office_ids = [finalPrimary, ...assignedOffices.filter(id => id !== finalPrimary)];
    } else {
      payload.assigned_office_ids = [];
    }
  } else if (primaryOffice) {
    payload.office_id = primaryOffice;
  }

  return { payload, error: null };
}

/**
 * Formats an Employee/Admin row (from RPC or table select) into both public."Employee" DB columns
 * and Frontend REST API specification aliases.
 */
export function formatEmployeeResponse(e, fallback = {}) {
  const u = Array.isArray(e?.User) ? e.User[0] : e?.User;
  const empId = e?.emp_id ?? e?.id ?? fallback.emp_id ?? null;
  const name = e?.emp_name ?? e?.full_name ?? fallback.emp_name ?? null;
  const email = e?.emp_email ?? e?.email ?? fallback.emp_email ?? null;
  const phone = e?.emp_phone ?? e?.mobile_number ?? fallback.emp_phone ?? null;
  const employeeCode = e?.employee_code ?? fallback.employee_code ?? null;
  const officeId = e?.emp_official_id ?? e?.office_id ?? u?.office_id ?? fallback.emp_official_id ?? null;
  const locality = e?.emp_locality ?? fallback.emp_locality ?? null;
  const city = e?.emp_city ?? fallback.emp_city ?? null;
  const state = e?.emp_state ?? fallback.emp_state ?? null;
  const pin = e?.emp_pin ?? fallback.emp_pin ?? null;
  const dob = e?.emp_DOB ?? e?.date_of_birth ?? fallback.emp_DOB ?? null;
  const doj = e?.emp_DOJ ?? fallback.emp_DOJ ?? null;
  const photoUrl = e?.emp_photo_url ?? e?.photo_url ?? fallback.emp_photo_url ?? null;
  const empDesig = firstNonEmpty(e?.emp_desig, e?.designation, e?.emp_designation, fallback.emp_desig, fallback.designation);
  const role = e?.role ?? u?.user_role ?? fallback.role ?? 'employee';
  const status = e?.user_status ?? e?.status ?? u?.user_status ?? fallback.user_status ?? fallback.status ?? 'active';
  const createdAt = e?.created_at ?? u?.created_at ?? null;

  const rawAssigned = Array.isArray(e?.assigned_office_ids) && e.assigned_office_ids.length > 0
    ? e.assigned_office_ids
    : (Array.isArray(fallback.assigned_office_ids) && fallback.assigned_office_ids.length > 0
      ? fallback.assigned_office_ids
      : (officeId ? [officeId] : []));
  const assignedOfficeIds = officeId && !rawAssigned.includes(officeId)
    ? [officeId, ...rawAssigned]
    : rawAssigned;

  return {
    // Exact public."Employee" table columns
    emp_id: empId,
    emp_name: name,
    emp_email: email,
    emp_phone: phone,
    employee_code: employeeCode,
    emp_official_id: officeId,
    emp_desig: empDesig,
    emp_locality: locality,
    emp_city: city,
    emp_state: state,
    emp_pin: pin,
    emp_DOB: dob,
    emp_DOJ: doj,
    emp_photo_url: photoUrl,

    // Frontend REST API aliases
    id: empId,
    user_id: empId,
    full_name: name,
    email,
    mobile_number: phone,
    office_id: officeId,
    assigned_office_ids: assignedOfficeIds,
    residential_address: [locality, city, state, pin].filter(Boolean).join(', ') || locality || null,
    date_of_birth: dob,
    photo_url: photoUrl,
    designation: empDesig || (role === 'admin' ? 'Office Admin' : 'Staff'),
    role,
    status,
    user_status: status,
    created_at: createdAt,
    ...(Array.isArray(e?.leave_entitlements) || Array.isArray(fallback.leave_entitlements)
      ? { leave_entitlements: e?.leave_entitlements ?? fallback.leave_entitlements }
      : {})
  };
}

/**
 * Cleans up newly created auth user and uploaded photo if the DB RPC fails.
 */
async function rollbackProvisioning(createdAuthUserId, uploadedPhotoPath) {
  if (uploadedPhotoPath) {
    try {
      await supabaseAdmin.storage.from(EMPLOYEE_PHOTOS_BUCKET).remove([uploadedPhotoPath]);
    } catch {
      // Best-effort cleanup
    }
  }
  if (createdAuthUserId) {
    try {
      await supabaseAdmin.auth.admin.deleteUser(createdAuthUserId);
    } catch {
      // Best-effort cleanup
    }
  }
}

/**
 * Employee Controller
 * Implements Frontend REST API Specification:
 * - API 6.1: List Employees (GET /api/v1/employees)
 * - API 6.2: Enroll New Employee / Provision Office Admin (POST /api/v1/employees)
 */
export const employeeController = {
  /**
   * POST /api/v1/employees
   * Supports both multipart/form-data (with optional `photo` file) and application/json.
   * 1. Provisions user in Supabase Auth (auth.users.id becomes emp_id and user_Id)
   * 2. Uploads optional photo to Supabase Storage bucket "Employee Photos"
   * 3. Calls PostgreSQL V2 RPC register_user_profile(...) with p_office_id and p_profile
   */
  async enroll(req, res, next) {
    let createdAuthUserId = null;
    let uploadedPhotoPath = null;

    try {
      const name = cleanString(req.body.emp_name) || cleanString(req.body.full_name);
      const email = (cleanString(req.body.emp_email) || cleanString(req.body.email) || '').toLowerCase();
      const employeeCode = (cleanString(req.body.employee_code) || '').toUpperCase();
      const rawAssignedOffices = Array.isArray(req.body.assigned_office_ids) ? req.body.assigned_office_ids : [];
      const officeId = cleanString(req.body.emp_official_id) || cleanString(req.body.office_id) || rawAssignedOffices[0] || null;
      const assignedOfficeIds = officeId
        ? [officeId, ...rawAssignedOffices.filter(id => id !== officeId)]
        : rawAssignedOffices;
      const role = cleanString(req.body.role) || 'employee';
      const password = cleanString(req.body.password) || cleanString(req.body.initial_password);

      const rawPhone = req.body.emp_phone !== undefined ? req.body.emp_phone : req.body.mobile_number;
      const { phone, error: phoneError } = normalizePhone(rawPhone);
      if (phoneError) {
        return res.status(400).json({ error: phoneError });
      }

      const locality = cleanString(req.body.emp_locality) || cleanString(req.body.residential_address);
      const city = cleanString(req.body.emp_city);
      const state = cleanString(req.body.emp_state);
      const rawPin = cleanString(req.body.emp_pin);
      const pin = rawPin ? parseInt(rawPin, 10) : null;
      const dob = firstNonEmpty(req.body.emp_DOB, req.body.date_of_birth);
      const doj = cleanString(req.body.emp_DOJ);
      const desig = firstNonEmpty(req.body.emp_desig, req.body.designation, req.body.emp_designation);
      const leaveEntitlements = Array.isArray(req.body.leave_entitlements) ? req.body.leave_entitlements : undefined;
      let empPhotoUrl = cleanString(req.body.emp_photo_url);

      let targetAuthUserId = cleanString(req.body.auth_user_id);
      const otp = cleanString(req.body.otp);
      const preToken = cleanString(req.body.verification_token) || cleanString(req.body.otp_token);
      const hasPreVerification = Boolean(otp || preToken);

      let verifiedPreCred = null;
      if (hasPreVerification) {
        verifiedPreCred = await otpService.verifyPreRegistrationCredential({
          email,
          otp,
          verificationToken: preToken
        });
        if (!verifiedPreCred.valid) {
          return res.status(verifiedPreCred.status || 400).json({ error: verifiedPreCred.error });
        }
      }

      const requireOtpPostRegister = config.otp.requireEmailVerificationOnRegister && !hasPreVerification;

      // 1. Provision user in Supabase Auth using dedicated service_role supabaseAdmin client
      if (!targetAuthUserId) {
        const { data: createdUser, error: createError } = await supabaseAdmin.auth.admin.createUser({
          email,
          password,
          email_confirm: !requireOtpPostRegister,
          user_metadata: {
            role,
            full_name: name,
            employee_code: employeeCode,
            office_id: officeId
          }
        });

        if (createError || !createdUser?.user) {
          const msg = createError?.message || 'Failed to create auth user';
          const status = msg.toLowerCase().includes('already') ? 409 : 400;
          return res.status(status).json({ error: msg });
        }

        targetAuthUserId = createdUser.user.id;
        createdAuthUserId = createdUser.user.id;
      }

      // 2. Upload optional photo file to Supabase Storage bucket "Employee Photos" via service_role supabaseAdmin
      if (req.file) {
        const { storagePath, publicUrl, error: uploadError } = await uploadPhotoToStorage(req.file, targetAuthUserId);
        if (uploadError) {
          await rollbackProvisioning(createdAuthUserId, null);
          return res.status(400).json({
            error: `Photo upload failed: ${uploadError}`
          });
        }
        uploadedPhotoPath = storagePath;
        empPhotoUrl = publicUrl || empPhotoUrl;
      }

      // 3. Build p_profile JSONB matching public."Employee" columns
      const p_profile = {
        employee_code: employeeCode
      };
      if (desig !== null) p_profile.emp_desig = desig;
      if (locality !== null) p_profile.emp_locality = locality;
      if (city !== null) p_profile.emp_city = city;
      if (state !== null) p_profile.emp_state = state;
      if (pin !== null) p_profile.emp_pin = pin;
      if (dob !== null) p_profile.emp_DOB = dob;
      if (doj !== null) p_profile.emp_DOJ = doj;
      if (empPhotoUrl !== null) p_profile.emp_photo_url = empPhotoUrl;
      if (leaveEntitlements !== undefined) p_profile.leave_entitlements = leaveEntitlements;

      // 4. Invoke PostgreSQL V2 RPC register_user_profile using the caller's JWT token
      const callerClient = createUserClient(req.token);
      const { data: regResult, error: rpcError } = await callerClient.rpc('register_user_profile', {
        p_auth_user_id: targetAuthUserId,
        p_emp_name: name,
        p_emp_email: email,
        p_role: role,
        p_emp_phone: phone,
        p_office_id: officeId,
        p_profile
      });

      if (rpcError) {
        await rollbackProvisioning(createdAuthUserId, uploadedPhotoPath);
        const msg = rpcError.message || '';
        if (msg.includes('Authentication required') || rpcError.code === '28000') {
          return res.status(401).json({ error: 'Authentication required' });
        }
        if (msg.includes('Not authorized') || msg.includes('Only super_admin') || rpcError.code === '42501') {
          return res.status(403).json({ error: msg });
        }
        if (msg.includes('already exists') || rpcError.code === '23505') {
          return res.status(409).json({ error: msg || 'User or employee code already exists' });
        }
        return res.status(400).json({ error: msg });
      }

      // 5. Persist multi-office delegations for Office Admins if set_admin_offices RPC is available
      if (role === 'admin' && assignedOfficeIds.length > 0) {
        const { error: officeMapError } = await callerClient.rpc('set_admin_offices', {
          p_admin_id: targetAuthUserId,
          p_office_ids: assignedOfficeIds
        });
        if (officeMapError && !officeMapError.message?.includes('Could not find the function')) {
          await rollbackProvisioning(createdAuthUserId, uploadedPhotoPath);
          return res.status(400).json({ error: officeMapError.message });
        }
      }

      // 6. Finalize OTP verification / send registration OTP email via Nodemailer
      if (verifiedPreCred?.otpId) {
        await consumeOtpRecord(verifiedPreCred.otpId);
      }

      let otpPayload = {
        otp_required: false,
        email_verified: true
      };

      if (requireOtpPostRegister) {
        const otpRes = await otpService.issueAndSendOtp({
          email,
          purpose: 'registration',
          role: regResult?.role || role,
          userId: targetAuthUserId,
          officeId,
          recipientName: name,
          metadata: {
            office_id: officeId,
            employee_code: employeeCode
          },
          enforceCooldown: false
        });
        otpPayload = {
          otp_required: true,
          email_verified: false,
          otp_sent: otpRes.sent,
          otp_queued: Boolean(otpRes.queued),
          otp_expires_at: otpRes.expiresAt || null,
          ...(otpRes.error ? { otp_error: otpRes.error } : {})
        };
      }

      // 7. Return HTTP 201 with all saved fields including emp_photo_url, assigned_office_ids & OTP metadata
      const savedEmployee = formatEmployeeResponse(regResult?.employee || regResult, {
        emp_id: regResult?.employee_id || targetAuthUserId,
        emp_name: name,
        emp_email: email,
        emp_phone: phone,
        employee_code: employeeCode,
        emp_official_id: officeId,
        assigned_office_ids: assignedOfficeIds,
        emp_locality: locality,
        emp_city: city,
        emp_state: state,
        emp_pin: pin,
        emp_DOB: dob,
        emp_DOJ: doj,
        emp_photo_url: empPhotoUrl,
        emp_desig: desig,
        role: regResult?.role || role,
        status: regResult?.status || 'active',
        designation: desig,
        ...(leaveEntitlements !== undefined ? { leave_entitlements: leaveEntitlements } : {})
      });

      await recordAuditLog({
        req,
        action: savedEmployee.role === 'admin' ? 'ADMIN_CREATE' : 'EMPLOYEE_CREATE',
        entity: savedEmployee.role === 'admin' ? 'admin' : 'employee',
        entityId: savedEmployee.emp_id,
        payload: {
          role: savedEmployee.role,
          employee_code: savedEmployee.employee_code,
          emp_name: savedEmployee.emp_name,
          emp_email: savedEmployee.emp_email,
          office_id: savedEmployee.emp_official_id,
          assigned_office_ids: savedEmployee.assigned_office_ids
        }
      });

      return res.status(201).json({
        success: true,
        employee: savedEmployee,
        ...otpPayload
      });
    } catch (err) {
      await rollbackProvisioning(createdAuthUserId, uploadedPhotoPath);
      next(err);
    }
  },

  /**
   * PUT /api/v1/employees/:id
   * Updates an employee profile, an Admin's profile, or an Employee's own profile (Super Admin remains read-only).
   * Supports both multipart/form-data (with optional `photo`) and application/json.
   */
  async update(req, res, next) {
    return executeProfileUpdate(req, res, next, req.params.id);
  },

  /**
   * PUT / PATCH /api/v1/auth/profile (and /api/v1/auth/me)
   * Allows any active Employee or Admin to update their own personal profile using their Bearer token.
   */
  async selfUpdate(req, res, next) {
    const callerId = req.user?.sub || req.user?.user_id || req.user?.id;
    if (!callerId) {
      return res.status(401).json({ error: 'Authentication required or session expired' });
    }
    return executeProfileUpdate(req, res, next, callerId, { includeUserAlias: true, selfOnly: true });
  },

  /**
   * PATCH /api/v1/employees/:id/status
   * Activates or suspends an Employee account ('active' | 'inactive') via update_employee_profile RPC.
   * Super Admin: any employee; Office Admin: only employees in their assigned_office_ids.
   */
  async updateStatus(req, res, next) {
    try {
      const status = cleanString(req.body.status || req.body.user_status).toLowerCase();
      const callerClient = createUserClient(req.token);
      const { data, error: rpcError } = await callerClient.rpc('update_employee_profile', {
        p_emp_id: req.params.id,
        p_profile: { user_status: status }
      });

      if (rpcError) {
        return handleEmployeeRpcError(res, rpcError);
      }

      const resolvedStatus = data?.employee?.user_status || data?.employee?.status || status;
      await recordAuditLog({
        req,
        action: resolvedStatus === 'active' ? 'EMPLOYEE_ACTIVATE' : 'EMPLOYEE_DEACTIVATE',
        entity: 'employee',
        entityId: req.params.id,
        payload: { status: resolvedStatus }
      });

      return res.status(200).json({
        success: true,
        status: resolvedStatus
      });
    } catch (err) {
      next(err);
    }
  },

  /**
   * GET /api/v1/employees
   * Returns list of employees for the Admin Portal table
   */
  async list(req, res, next) {
    try {
      const callerClient = createUserClient(req.token);

      // Attempt 1: Call get_all_employees RPC if present
      const { data: rpcData, error: rpcError } = await callerClient.rpc('get_all_employees');

      if (!rpcError && Array.isArray(rpcData)) {
        return res.status(200).json(rpcData.map(e => formatEmployeeResponse(e)));
      }

      // Attempt 2: Query Employee joined with User
      const { data: employees, error: queryError } = await callerClient
        .from('Employee')
        .select(`
          emp_id,
          emp_name,
          emp_desig,
          emp_locality,
          emp_city,
          emp_state,
          emp_pin,
          emp_phone,
          emp_email,
          emp_official_id,
          emp_DOB,
          emp_photo_url,
          emp_DOJ,
          employee_code,
          User (
            user_status,
            user_role,
            office_id,
            created_at
          )
        `);

      if (queryError) {
        return res.status(200).json([]);
      }

      return res.status(200).json((employees || []).map(e => formatEmployeeResponse(e)));
    } catch (err) {
      next(err);
    }
  },

  /**
   * GET /api/v1/employees/:id/leave-entitlements
   * Returns monthly & annual CL/PL/EL entitlements for an employee (SOP Section 5.1).
   */
  async getLeaveEntitlements(req, res, next) {
    try {
      const rawYear = req.query.year ?? req.query.p_year;
      const rawMonth = req.query.month ?? req.query.p_month;
      const callerClient = createUserClient(req.token);

      const { data, error: rpcError } = await callerClient.rpc('get_employee_leave_entitlements', {
        p_emp_id: req.params.id,
        p_year: rawYear !== undefined ? Number(rawYear) : null,
        p_month: rawMonth !== undefined ? Number(rawMonth) : null
      });

      if (rpcError) {
        return handleEmployeeRpcError(res, rpcError);
      }

      return res.status(200).json({
        success: true,
        emp_id: req.params.id,
        leave_entitlements: Array.isArray(data) ? data : []
      });
    } catch (err) {
      next(err);
    }
  },

  /**
   * PUT /api/v1/employees/:id/leave-entitlements
   * Configures or updates monthly/annual CL/PL/EL entitlements for an employee (Admin / Super Admin).
   */
  async setLeaveEntitlements(req, res, next) {
    try {
      const p_entitlements = req.body.leave_entitlements ?? req.body.entitlements;
      const callerClient = createUserClient(req.token);

      const { data, error: rpcError } = await callerClient.rpc('set_employee_leave_entitlements', {
        p_emp_id: req.params.id,
        p_entitlements
      });

      if (rpcError) {
        return handleEmployeeRpcError(res, rpcError);
      }

      await recordAuditLog({
        req,
        action: 'LEAVE_ENTITLEMENT_UPDATE',
        entity: 'employee_leave_entitlement',
        entityId: req.params.id,
        payload: {
          emp_id: req.params.id,
          leave_entitlements: p_entitlements
        }
      });

      return res.status(200).json(data || {
        success: true,
        emp_id: req.params.id,
        leave_entitlements: p_entitlements
      });
    } catch (err) {
      next(err);
    }
  },

  /**
   * DELETE /api/v1/employees/:id/leave-entitlements/:entitlementId
   * Deletes an unused leave entitlement row (Admin / Super Admin).
   */
  async deleteLeaveEntitlement(req, res, next) {
    try {
      const callerClient = createUserClient(req.token);

      const { data, error: rpcError } = await callerClient.rpc('delete_employee_leave_entitlement', {
        p_entitlement_id: req.params.entitlementId
      });

      if (rpcError) {
        return handleEmployeeRpcError(res, rpcError);
      }

      await recordAuditLog({
        req,
        action: 'LEAVE_ENTITLEMENT_DELETE',
        entity: 'employee_leave_entitlement',
        entityId: req.params.entitlementId,
        payload: {
          emp_id: req.params.id,
          entitlement_id: req.params.entitlementId
        }
      });

      return res.status(200).json(data || {
        success: true,
        entitlement_id: req.params.entitlementId,
        deleted: true
      });
    } catch (err) {
      next(err);
    }
  }
};

const SELF_EDITABLE_PROFILE_FIELDS = new Set([
  'emp_name',
  'emp_phone',
  'emp_locality',
  'emp_city',
  'emp_state',
  'emp_pin',
  'emp_DOB',
  'emp_photo_url'
]);

/**
 * Shared execution helper for PUT/PATCH /employees/:id and self-profile updates (/auth/profile, /auth/me).
 */
async function executeProfileUpdate(req, res, next, targetId, { includeUserAlias = false, selfOnly = false } = {}) {
  try {
    const callerRole = req.user?.user_metadata?.role || req.user?.app_metadata?.role || null;
    const { payload: builtProfile, error: buildError } = buildProfileUpdatePayload(req.body);
    if (buildError) {
      return res.status(400).json({ error: buildError });
    }

    const p_profile = (selfOnly || callerRole === 'employee')
      ? Object.fromEntries(
          Object.entries(builtProfile).filter(([key]) => SELF_EDITABLE_PROFILE_FIELDS.has(key))
        )
      : builtProfile;

    if (req.file) {
      const { publicUrl, error: uploadError } = await uploadPhotoToStorage(
        req.file,
        targetId,
        { cacheBust: true }
      );
      if (uploadError) {
        return res.status(400).json({ error: `Photo upload failed: ${uploadError}` });
      }
      if (publicUrl) {
        p_profile.emp_photo_url = publicUrl;
      }
    }

    if (Object.keys(p_profile).length === 0) {
      return res.status(400).json({ error: 'At least one profile field or photo must be provided for update' });
    }

    const callerClient = createUserClient(req.token);
    const { data, error: rpcError } = await callerClient.rpc('update_employee_profile', {
      p_emp_id: targetId,
      p_profile
    });

    if (rpcError) {
      return handleEmployeeRpcError(res, rpcError);
    }

    if (!selfOnly && callerRole !== 'employee' && p_profile.emp_email && data?.employee?.emp_email === p_profile.emp_email) {
      const { error: authUpdateErr } = await supabaseAdmin.auth.admin.updateUserById(targetId, {
        email: p_profile.emp_email,
        email_confirm: true
      });
      if (authUpdateErr) {
        console.warn(`[Employee Update] Auth email sync warning for ${targetId}:`, authUpdateErr.message);
      }
    }

    const updated = formatEmployeeResponse(data?.employee || data, { emp_id: targetId });
    const isSelfProfileEdit = Boolean(selfOnly || callerRole === 'employee');
    await recordAuditLog({
      req,
      action: isSelfProfileEdit
        ? 'PROFILE_UPDATE'
        : (updated.role === 'admin' ? 'ADMIN_UPDATE' : 'EMPLOYEE_UPDATE'),
      entity: updated.role === 'admin' ? 'admin' : 'employee',
      entityId: targetId,
      payload: {
        ...(isSelfProfileEdit ? { self_update: true } : {}),
        updated_fields: p_profile
      }
    });

    return res.status(200).json({
      success: true,
      employee: updated,
      ...(includeUserAlias ? { user: updated } : {})
    });
  } catch (err) {
    next(err);
  }
}

function handleEmployeeRpcError(res, rpcError) {
  const msg = rpcError.message || '';
  if (msg.includes('Authentication required') || rpcError.code === '28000') {
    return res.status(401).json({ error: 'Authentication required' });
  }
  if (
    msg.includes('Not authorized') ||
    msg.includes('read-only') ||
    msg.includes('Only Employee account status') ||
    msg.includes('Only active Admins or Super Admins') ||
    msg.includes('Active account required') ||
    rpcError.code === '42501'
  ) {
    return res.status(403).json({ error: msg });
  }
  if (msg.toLowerCase().includes('not found') || rpcError.code === 'P0002') {
    return res.status(404).json({ error: msg || 'Employee not found' });
  }
  if (msg.includes('already exists') || rpcError.code === '23505' || rpcError.code === '23514') {
    return res.status(409).json({ error: msg || 'Email or employee code already exists' });
  }
  return res.status(400).json({ error: msg });
}
