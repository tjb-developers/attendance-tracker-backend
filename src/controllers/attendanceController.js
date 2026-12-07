import { createUserClient } from '../config/supabase.js';
import { parseTimeString } from './officeController.js';
import { nudgeOutboxWorker } from '../jobs/notificationOutboxWorker.js';
import { recordAuditLog } from '../services/auditService.js';

const PG_UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function handleAttendanceRpcError(res, error, action) {
  const msg = error.message || '';
  if (
    msg.includes('Authentication required') ||
    msg.includes('JWT') ||
    msg.includes('JWS') ||
    error.code === '28000' ||
    error.code === 'PGRST301'
  ) {
    return res.status(401).json({ error: 'Authentication required' });
  }
  if (
    error.code === '42501' ||
    msg.includes('Active account required') ||
    msg.includes('Only active workforce') ||
    msg.includes('Employee account required') ||
    msg.includes('Employee office mapping invalid') ||
    msg.includes('Review requires') ||
    msg.includes('Office not assigned') ||
    msg.includes('Employees can access only') ||
    msg.includes('Employee office not assigned') ||
    msg.includes('Self review not allowed') ||
    msg.includes('Attendance office missing') ||
    msg.includes('Only Admin or Super Admin') ||
    msg.includes('Employees can view only') ||
    msg.includes('Admin role required') ||
    msg.includes('Not authorized')
  ) {
    return res.status(403).json({
      error: msg || `Access Denied: Not authorized to ${action}.`
    });
  }
  if (
    error.code === 'P0002' ||
    msg.toLowerCase().includes('not found') ||
    msg.includes('No open attendance') ||
    msg.includes('Office working schedule missing')
  ) {
    return res.status(404).json({ error: msg || 'Attendance resource not found' });
  }
  if (error.code === '23505' || error.code === '23514') {
    return res.status(409).json({ error: msg || `State conflict while attempting to ${action}` });
  }
  return res.status(400).json({ error: msg || `Failed to ${action}` });
}

/**
 * Invokes an attendance/overtime PostgreSQL RPC scoped to caller JWT
 * and responds cleanly or delegates errors to handleAttendanceRpcError.
 */
async function callAttendanceRpc(req, res, next, rpcName, rpcParams, action, successStatus = 200, onSuccess = null) {
  try {
    const callerClient = createUserClient(req.token);
    const { data, error } = rpcParams === undefined
      ? await callerClient.rpc(rpcName)
      : await callerClient.rpc(rpcName, rpcParams);

    if (error) {
      return handleAttendanceRpcError(res, error, action);
    }

    if (typeof onSuccess === 'function') {
      try {
        await onSuccess(data);
      } catch (notifyErr) {
        console.warn(`[Notification Hook] ${rpcName} notify warning:`, notifyErr?.message || notifyErr);
      }
    }

    return res.status(successStatus).json(data ?? { success: true });
  } catch (err) {
    next(err);
  }
}

function executeOfficeVisitReview(req, res, next, p_decision, p_reason, actionLabel) {
  return callAttendanceRpc(
    req,
    res,
    next,
    'attendance_review_office_visit',
    { p_attendance_id: req.params.id, p_decision, p_reason },
    actionLabel,
    200,
    async (data) => {
      nudgeOutboxWorker();
      await recordAuditLog({
        req,
        action: p_decision === 'approved' ? 'FIELD_WORK_APPROVE' : 'FIELD_WORK_REJECT',
        entity: 'office_visit',
        entityId: data?.visit_id ?? req.params.id,
        payload: {
          decision: p_decision,
          reason: p_reason,
          visit_id: data?.visit_id ?? req.params.id,
          attendance_id: data?.attendance_id ?? null
        }
      });
    }
  );
}

export function deriveFieldWorkFields(row) {
  const attendanceStatus = row.attendance_status ?? row.attendance_stauts ?? row.status ?? null;
  const rawVisits = Array.isArray(row.office_visits) ? row.office_visits : null;

  let visits;
  if (rawVisits && rawVisits.length > 0) {
    visits = rawVisits.map((v) => ({
      visit_id: v.visit_id ?? v.id ?? null,
      id: v.id ?? v.visit_id ?? null,
      start_at: v.start_at ?? v.office_visit_start_at ?? null,
      end_at: v.end_at ?? v.office_visit_end_at ?? null,
      reason: v.reason ?? v.office_visit_reason ?? null,
      duration_minutes: Number(v.duration_minutes ?? v.office_visit_duration ?? 0) || 0,
      review_status: v.review_status ?? v.office_visit_review_status ?? null,
      reviewed_by: v.reviewed_by ?? v.office_visit_reviewed_by ?? null,
      reviewed_at: v.reviewed_at ?? v.office_visit_reviewed_at ?? null,
      rejection_reason: v.rejection_reason ?? v.office_visit_rejection_reason ?? null
    }));
  } else if (row.office_visit_start_at) {
    const legacyId = row.visit_id ?? row.attendance_id ?? row.id ?? null;
    visits = [
      {
        visit_id: legacyId,
        id: legacyId,
        start_at: row.office_visit_start_at,
        end_at: row.office_visit_end_at ?? null,
        reason: row.office_visit_reason ?? null,
        duration_minutes: Number(row.office_visit_duration ?? 0) || 0,
        review_status: row.office_visit_end_at ? (row.office_visit_review_status ?? 'pending') : null,
        reviewed_by: row.office_visit_reviewed_by ?? null,
        reviewed_at: row.office_visit_reviewed_at ?? null,
        rejection_reason: row.office_visit_rejection_reason ?? null
      }
    ];
  } else {
    visits = [];
  }

  const closedVisits = visits.filter((v) => Boolean(v.end_at));
  const visitMins = closedVisits.length > 0
    ? closedVisits.reduce((acc, v) => acc + v.duration_minutes, 0)
    : (Number(row.office_visit_duration ?? 0) || 0);

  const approvedMins = row.approved_official_work_minutes !== undefined
    ? Number(row.approved_official_work_minutes || 0)
    : (closedVisits.length > 0
        ? closedVisits.filter((v) => v.review_status === 'approved').reduce((acc, v) => acc + v.duration_minutes, 0)
        : (row.office_visit_review_status === 'approved' ? visitMins : 0));

  const pendingMins = row.pending_official_work_minutes !== undefined
    ? Number(row.pending_official_work_minutes || 0)
    : (closedVisits.length > 0
        ? closedVisits.filter((v) => v.review_status === 'pending').reduce((acc, v) => acc + v.duration_minutes, 0)
        : (row.office_visit_review_status === 'pending' ? visitMins : 0));

  const rejectedMins = row.rejected_official_work_minutes !== undefined
    ? Number(row.rejected_official_work_minutes || 0)
    : (closedVisits.length > 0
        ? closedVisits.filter((v) => v.review_status === 'rejected').reduce((acc, v) => acc + v.duration_minutes, 0)
        : (row.office_visit_review_status === 'rejected' ? visitMins : 0));

  return {
    attendance_status: attendanceStatus,
    office_visit_duration: visitMins,
    approved_official_work_minutes: approvedMins,
    pending_official_work_minutes: pendingMins,
    rejected_official_work_minutes: rejectedMins,
    office_visits: visits,
    admin_remarks: row.admin_remarks ?? row.office_visit_rejection_reason ?? null
  };
}

export function formatAttendanceRecord(row) {
  if (!row || typeof row !== 'object') return row;
  const derived = deriveFieldWorkFields(row);
  const empId = row.employee_id ?? row.emp_id ?? null;
  const checkInAt = row.check_in_time ?? row.check_in_at ?? null;
  const checkOutAt = row.check_out_time ?? row.check_out_at ?? null;
  const officeWorkingMins = Number(row.office_working_minutes ?? row.regular_work_duration ?? 0) || 0;
  const actualBreakMins = Number(row.actual_break_minutes ?? row.break_duration ?? 0) || 0;
  const approvedVisitMins = Number(derived.approved_official_work_minutes ?? 0) || 0;
  const confirmedWorkingMins = Number(
    row.confirmed_working_minutes ??
      row.total_work_duration ??
      (officeWorkingMins + approvedVisitMins)
  ) || 0;

  return {
    ...row,
    id: row.id ?? row.attendance_id ?? null,
    employee_id: empId,
    check_in_time: checkInAt,
    check_out_time: checkOutAt,
    office_working_minutes: officeWorkingMins,
    actual_break_minutes: actualBreakMins,
    confirmed_working_minutes: confirmedWorkingMins,
    ...derived
  };
}

export function formatOfficeVisitRecord(row) {
  if (!row || typeof row !== 'object') return row;
  const visitId = row.visit_id ?? row.id ?? row.attendance_id ?? null;
  const attendanceId = row.attendance_id ?? row.session_id ?? visitId;
  return {
    ...row,
    id: visitId,
    visit_id: visitId,
    attendance_id: attendanceId,
    session_id: row.session_id ?? attendanceId,
    employee_id: row.employee_id ?? row.emp_id ?? null,
    reason: row.reason ?? row.office_visit_reason ?? null,
    start_time: row.start_time ?? row.office_visit_start_at ?? null,
    end_time: row.end_time ?? row.office_visit_end_at ?? null,
    duration_minutes: row.duration_minutes ?? row.office_visit_duration ?? null,
    approval_status: row.approval_status ?? row.office_visit_review_status ?? null,
    reviewed_by: row.reviewed_by ?? row.office_visit_reviewed_by ?? null,
    reviewed_at: row.reviewed_at ?? row.office_visit_reviewed_at ?? null,
    admin_remarks: row.admin_remarks ?? row.office_visit_rejection_reason ?? null
  };
}

function matchesSessionQuery(row, query) {
  const rawOffice = query.office_id;
  if (rawOffice && String(rawOffice).trim().toLowerCase() !== 'all') {
    const rowOffice = row.office_id ?? row.actual_office_id ?? '';
    if (String(rowOffice).toLowerCase() !== String(rawOffice).trim().toLowerCase()) {
      return false;
    }
  }

  const rawEmp = query.emp_id || query.employee_id;
  if (rawEmp) {
    if (String(row.emp_id || row.employee_id || '').toLowerCase() !== String(rawEmp).trim().toLowerCase()) {
      return false;
    }
  }

  const rowDate = row.attendance_date ? String(row.attendance_date).slice(0, 10) : '';
  if (query.date && rowDate !== String(query.date).trim()) {
    return false;
  }
  const fromDate = query.from || query.start_date;
  const toDate = query.to || query.end_date;
  if (fromDate && (!rowDate || rowDate < String(fromDate).trim())) {
    return false;
  }
  if (toDate && (!rowDate || rowDate > String(toDate).trim())) {
    return false;
  }

  if (query.status && String(query.status).trim().toLowerCase() !== 'all') {
    const targetStatus = String(query.status).trim().toLowerCase();
    const rowStatus = String(row.attendance_status ?? row.attendance_stauts ?? '').trim().toLowerCase();
    if (rowStatus !== targetStatus) {
      return false;
    }
  }

  return true;
}

/**
 * Computes normalized database persistence payload for Super Admin attendance overrides.
 */
export function buildOverridePersistencePlan(input, { actorId, existingAttendance = null, dayType = 'working_day', nowIso = new Date().toISOString() }) {
  const rawStatus = String(input.status ?? input.active_status ?? '').trim().toLowerCase();
  const status = rawStatus === 'present' ? 'checked_out' : rawStatus;
  const empId = String(input.employee_id ?? input.emp_id).trim();
  const officeId = String(input.office_id).trim();
  const attendanceDate = String(input.attendance_date).trim();
  const adminRemarks = String(input.admin_remarks ?? input.remarks ?? input.reason ?? '').trim();

  if (status === 'on_leave') {
    return {
      mode: 'leave',
      status,
      empId,
      officeId,
      attendanceDate,
      adminRemarks,
      leaveType: input.leave_type ? String(input.leave_type).trim() : 'casual',
      leaveReason: String(input.leave_reason ?? '').trim()
    };
  }

  const resolvedDayType = ['working_day', 'official_holiday', 'weekly_off'].includes(existingAttendance?.day_type)
    ? existingAttendance.day_type
    : (['working_day', 'official_holiday', 'weekly_off'].includes(dayType) ? dayType : 'working_day');

  if (status === 'absent') {
    return {
      mode: 'attendance',
      status,
      empId,
      officeId,
      attendanceDate,
      adminRemarks,
      dbPayload: {
        emp_id: empId,
        office_id: officeId,
        attendance_date: attendanceDate,
        attendance_stauts: 'absent',
        check_in: false,
        check_out: false,
        check_in_at: null,
        check_out_at: null,
        break_start_at: null,
        break_end_at: null,
        break_duration: 0,
        office_visit_start_at: null,
        office_visit_end_at: null,
        office_visit_duration: 0,
        office_visit_review_status: null,
        office_visit_reviewed_by: null,
        office_visit_reviewed_at: null,
        office_visit_rejection_reason: null,
        regular_work_duration: 0,
        total_work_duration: 0,
        total_overtime_duration: 0,
        working_hours: 0,
        late_duration: 0,
        early_exit_duration: 0,
        day_type: resolvedDayType,
        finalized_at: nowIso,
        updated_at: nowIso
      },
      metrics: {
        office_working_minutes: 0,
        approved_official_work_minutes: 0,
        actual_break_minutes: 0,
        confirmed_working_minutes: 0
      }
    };
  }

  const officeWorkingMins = Math.max(0, Math.round(Number(input.office_working_minutes ?? 0)));
  const approvedOfficialMins = Math.max(0, Math.round(Number(input.approved_official_work_minutes ?? 0)));
  const actualBreakMins = Math.max(0, Math.round(Number(input.actual_break_minutes ?? 0)));
  const confirmedWorkingMins = input.confirmed_working_minutes !== undefined && input.confirmed_working_minutes !== null
    ? Math.max(0, Math.round(Number(input.confirmed_working_minutes)))
    : (officeWorkingMins + approvedOfficialMins);

  const checkInIso = input.check_in_time
    ? new Date(input.check_in_time).toISOString()
    : (existingAttendance?.check_in_at || `${attendanceDate}T10:00:00+05:30`);

  let checkOutIso = null;
  if (status === 'checked_out') {
    if (input.check_out_time) {
      checkOutIso = new Date(input.check_out_time).toISOString();
    } else if (existingAttendance?.check_out_at && Date.parse(existingAttendance.check_out_at) > Date.parse(checkInIso)) {
      checkOutIso = existingAttendance.check_out_at;
    } else {
      const spanMins = Math.max(1, confirmedWorkingMins + actualBreakMins);
      checkOutIso = new Date(Date.parse(checkInIso) + spanMins * 60000).toISOString();
    }
  }

  const isCheckedOut = status === 'checked_out';
  const dbStatus = isCheckedOut
    ? (resolvedDayType === 'weekly_off'
        ? 'weekly_off_worked'
        : (resolvedDayType === 'official_holiday' ? 'holiday_worked' : 'present'))
    : 'in_progress';

  const breakStartAt = status === 'on_break'
    ? (existingAttendance?.break_start_at || checkInIso)
    : (actualBreakMins > 0 ? (existingAttendance?.break_start_at || checkInIso) : null);
  const breakEndAt = status === 'on_break'
    ? null
    : (actualBreakMins > 0 ? (existingAttendance?.break_end_at || checkOutIso || nowIso) : null);

  const visitStartAt = status === 'on_official_work'
    ? (existingAttendance?.office_visit_start_at || checkInIso)
    : (approvedOfficialMins > 0 ? (existingAttendance?.office_visit_start_at || checkInIso) : null);
  const visitEndAt = status === 'on_official_work'
    ? null
    : (approvedOfficialMins > 0 ? (existingAttendance?.office_visit_end_at || checkOutIso || nowIso) : null);

  const hasApprovedVisit = approvedOfficialMins > 0;

  return {
    mode: 'attendance',
    status,
    empId,
    officeId,
    attendanceDate,
    adminRemarks,
    dbPayload: {
      emp_id: empId,
      office_id: officeId,
      attendance_date: attendanceDate,
      attendance_stauts: dbStatus,
      check_in: true,
      check_out: isCheckedOut,
      check_in_at: checkInIso,
      check_out_at: checkOutIso,
      break_start_at: breakStartAt,
      break_end_at: breakEndAt,
      break_duration: actualBreakMins,
      office_visit_start_at: visitStartAt,
      office_visit_end_at: visitEndAt,
      office_visit_duration: approvedOfficialMins,
      office_visit_review_status: hasApprovedVisit ? 'approved' : null,
      office_visit_reviewed_by: hasApprovedVisit ? actorId : null,
      office_visit_reviewed_at: hasApprovedVisit ? nowIso : null,
      office_visit_rejection_reason: null,
      regular_work_duration: officeWorkingMins,
      total_work_duration: confirmedWorkingMins,
      total_overtime_duration: existingAttendance?.total_overtime_duration ?? 0,
      working_hours: Number((confirmedWorkingMins / 60).toFixed(2)),
      late_duration: existingAttendance?.late_duration ?? 0,
      early_exit_duration: existingAttendance?.early_exit_duration ?? 0,
      day_type: resolvedDayType,
      finalized_at: isCheckedOut ? nowIso : null,
      updated_at: nowIso
    },
    metrics: {
      office_working_minutes: officeWorkingMins,
      approved_official_work_minutes: approvedOfficialMins,
      actual_break_minutes: actualBreakMins,
      confirmed_working_minutes: confirmedWorkingMins
    }
  };
}

function extractReason(body) {
  if (!body || typeof body !== 'object') return null;
  const raw = body.reason ?? body.p_reason ?? body.overtime_reason;
  if (raw === undefined || raw === null) return null;
  const trimmed = String(raw).trim();
  return trimmed === '' ? null : trimmed;
}

/**
 * Attendance & Overtime Controller
 * Invokes PostgreSQL RPC functions directly:
 * 1. attendance_check_in(p_reason text)
 * 2. attendance_mark_event(p_event text, p_reason text)
 * 3. attendance_check_out(p_reason text)
 * 4. attendance_review_overtime(p_overtime_id uuid, p_decision text, p_reason text)
 * 5. get_attendance_calendar(p_emp_id uuid, p_from date, p_to date)
 * 6. get_overtime_queue(p_office_id uuid, p_status text)
 * 7. get_attendance_data(p_table text)
 */
export const attendanceController = {
  /**
   * POST /api/v1/attendance/check-in
   * Starts today's attendance session for active Admin or Employee.
   * Accepts optional { reason } (required when early, late, or on holiday/weekly_off).
   */
  checkIn(req, res, next) {
    const p_reason = extractReason(req.body);
    return callAttendanceRpc(
      req,
      res,
      next,
      'attendance_check_in',
      { p_reason },
      'check in',
      201,
      async (data) => {
        await recordAuditLog({
          req,
          action: 'ATTENDANCE_CHECK_IN',
          entity: 'attendance',
          entityId: data?.attendance_id ?? data?.id ?? req.user?.sub ?? null,
          payload: {
            attendance_date: data?.attendance_date ?? null,
            office_id: data?.office_id ?? null,
            day_type: data?.day_type ?? null,
            reason: p_reason
          }
        });
      }
    );
  },

  /**
   * POST /api/v1/attendance/event
   * Marks break_start | break_end | office_visit_start | office_visit_end on the open session.
   * Accepts { event, reason } (reason required for office_visit_start and office_visit_end).
   */
  markEvent(req, res, next) {
    const p_event = String(req.body.event ?? req.body.p_event ?? req.body.event_type ?? '').trim().toLowerCase();
    const p_reason = extractReason(req.body);
    const EVENT_AUDIT_MAP = {
      break_start: { action: 'ATTENDANCE_BREAK_START', entity: 'attendance' },
      break_end: { action: 'ATTENDANCE_BREAK_END', entity: 'attendance' },
      office_visit_start: { action: 'FIELD_WORK_START', entity: 'office_visit' },
      office_visit_end: { action: 'FIELD_WORK_END', entity: 'office_visit' }
    };
    const meta = EVENT_AUDIT_MAP[p_event] || { action: `ATTENDANCE_${p_event.toUpperCase()}`, entity: 'attendance' };

    return callAttendanceRpc(
      req,
      res,
      next,
      'attendance_mark_event',
      { p_event, p_reason },
      'record attendance event',
      200,
      async (data) => {
        await recordAuditLog({
          req,
          action: meta.action,
          entity: meta.entity,
          entityId: data?.visit_id ?? data?.attendance_id ?? data?.id ?? req.user?.sub ?? null,
          payload: {
            event: p_event,
            reason: p_reason ?? data?.reason ?? null,
            visit_id: data?.visit_id ?? null,
            attendance_id: data?.attendance_id ?? null,
            duration_minutes: data?.duration_minutes ?? null,
            attendance_date: data?.attendance_date ?? null
          }
        });
      }
    );
  },

  /**
   * POST /api/v1/attendance/check-out
   * Finalizes today's attendance session, computes durations, and generates Overtime rows if applicable.
   * Accepts optional { reason } (required for late/holiday/weekly-off overtime, or early checkout without check-in reason).
   */
  checkOut(req, res, next) {
    const p_reason = extractReason(req.body);
    return callAttendanceRpc(
      req,
      res,
      next,
      'attendance_check_out',
      { p_reason },
      'check out',
      200,
      async (data) => {
        const attendanceId = data?.attendance_id ?? data?.id ?? req.user?.sub ?? null;
        const overtimeMins = Number(data?.overtime_minutes ?? data?.total_overtime_duration ?? 0) || 0;
        await recordAuditLog({
          req,
          action: 'ATTENDANCE_CHECK_OUT',
          entity: 'attendance',
          entityId: attendanceId,
          payload: {
            attendance_date: data?.attendance_date ?? null,
            regular_minutes: data?.regular_minutes ?? null,
            total_minutes: data?.total_minutes ?? null,
            overtime_minutes: overtimeMins,
            reason: p_reason
          }
        });
        if (overtimeMins > 0) {
          await recordAuditLog({
            req,
            action: 'OVERTIME_REQUEST',
            entity: 'overtime',
            entityId: attendanceId,
            payload: {
              attendance_id: attendanceId,
              attendance_date: data?.attendance_date ?? null,
              overtime_minutes: overtimeMins,
              reason: p_reason
            }
          });
        }
      }
    );
  },

  /**
   * GET /api/v1/attendance/sessions
   * Lists Attendance rows visible to the caller via get_attendance_data('Attendance')
   * with optional office_id, emp_id, date/from/to, and status query filters.
   */
  async listSessions(req, res, next) {
    try {
      const callerClient = createUserClient(req.token);
      const { data, error } = await callerClient.rpc('get_attendance_data', {
        p_table: 'Attendance'
      });

      if (error) {
        return handleAttendanceRpcError(res, error, 'fetch attendance sessions');
      }

      const rawRows = Array.isArray(data) ? data : [];
      const sessions = rawRows
        .map(formatAttendanceRecord)
        .filter(row => matchesSessionQuery(row, req.query));

      return res.status(200).json(sessions);
    } catch (err) {
      next(err);
    }
  },

  /**
   * POST / PUT /api/v1/attendance/override
   * Global Attendance Override (Super Admin only):
   * Invokes SECURITY DEFINER RPC `super_admin_override_attendance(p_override)`.
   */
  async overrideAttendance(req, res, next) {
    try {
      const empId = String(req.body.employee_id ?? req.body.emp_id).trim();
      const rawStatus = String(req.body.status ?? req.body.active_status).trim().toLowerCase();
      const status = rawStatus === 'present' ? 'checked_out' : rawStatus;
      const adminRemarks = String(req.body.admin_remarks ?? req.body.remarks ?? req.body.reason).trim();

      const p_override = {
        employee_id: empId,
        attendance_date: String(req.body.attendance_date).trim(),
        status,
        admin_remarks: adminRemarks
      };

      if (req.body.office_id) {
        p_override.office_id = String(req.body.office_id).trim();
      }
      if (req.body.check_in_time !== undefined) {
        p_override.check_in_time = req.body.check_in_time ? new Date(req.body.check_in_time).toISOString() : null;
      }
      if (req.body.check_out_time !== undefined) {
        p_override.check_out_time = req.body.check_out_time ? new Date(req.body.check_out_time).toISOString() : null;
      }
      if (req.body.office_working_minutes !== undefined) {
        p_override.office_working_minutes = Number(req.body.office_working_minutes || 0);
      }
      if (req.body.approved_official_work_minutes !== undefined) {
        p_override.approved_official_work_minutes = Number(req.body.approved_official_work_minutes || 0);
      }
      if (req.body.actual_break_minutes !== undefined) {
        p_override.actual_break_minutes = Number(req.body.actual_break_minutes || 0);
      }
      if (req.body.confirmed_working_minutes !== undefined) {
        p_override.confirmed_working_minutes = Number(req.body.confirmed_working_minutes || 0);
      }
      if (req.body.leave_type) {
        p_override.leave_type = String(req.body.leave_type).trim();
      }
      if (req.body.leave_reason) {
        p_override.leave_reason = String(req.body.leave_reason).trim();
      }

      const callerClient = createUserClient(req.token);
      const { data, error } = await callerClient.rpc('super_admin_override_attendance', {
        p_override
      });

      if (error) {
        const msg = error.message || '';
        if (error.code === '42883' || msg.includes('Could not find the function')) {
          return res.status(503).json({
            error: 'Global Attendance Override SQL function (super_admin_override_attendance) is not installed yet. Run sql/attendance_override_rpc.sql in Supabase SQL Editor.'
          });
        }
        return handleAttendanceRpcError(res, error, 'override attendance');
      }

      const rawAttendance = data?.attendance || data;
      const formattedAttendance = rawAttendance && typeof rawAttendance === 'object'
        ? {
            ...formatAttendanceRecord(rawAttendance),
            employee_id: rawAttendance.employee_id ?? rawAttendance.emp_id ?? empId,
            status: rawAttendance.status ?? status,
            active_status: rawAttendance.active_status ?? status,
            admin_remarks: rawAttendance.admin_remarks ?? adminRemarks
          }
        : rawAttendance;

      return res.status(200).json({
        success: true,
        attendance: formattedAttendance,
        ...(data?.leave ? { leave: data.leave } : {})
      });
    } catch (err) {
      next(err);
    }
  },

  /**
   * GET /api/v1/attendance/calendar
   * GET /api/v1/attendance/calendar/:id
   * Returns day-by-day attendance calendar and summary counters for max 367 days inclusive.
   */
  async getCalendar(req, res, next) {
    const rawEmpId =
      req.params.id ??
      req.query.emp_id ??
      req.query.employee_id ??
      req.query.p_emp_id ??
      req.user?.sub;

    const p_emp_id = rawEmpId ? String(rawEmpId).trim() : '';
    if (!p_emp_id || !PG_UUID_REGEX.test(p_emp_id)) {
      return res.status(400).json({
        error: 'Validation Error',
        details: 'Valid employee UUID (emp_id) is required'
      });
    }

    const p_from = String(req.query.from ?? req.query.p_from ?? req.query.start_date).trim();
    const p_to = String(req.query.to ?? req.query.p_to ?? req.query.end_date).trim();

    try {
      const callerClient = createUserClient(req.token);
      const { data, error } = await callerClient.rpc('get_attendance_calendar', {
        p_emp_id,
        p_from,
        p_to
      });

      if (error) {
        return handleAttendanceRpcError(res, error, 'fetch attendance calendar');
      }

      if (data && Array.isArray(data.days)) {
        data.days = data.days.map(day => ({
          ...day,
          ...deriveFieldWorkFields(day)
        }));
      }

      return res.status(200).json(data ?? { success: true });
    } catch (err) {
      next(err);
    }
  },

  /**
   * GET /api/v1/attendance/overtime
   * Lists overtime records filtered by optional office_id and status (pending | approved | rejected | all).
   */
  getOvertimeQueue(req, res, next) {
    const rawOfficeId = req.query.office_id ?? req.query.p_office_id;
    const p_office_id = rawOfficeId ? String(rawOfficeId).trim() : null;
    const rawStatus = req.query.status ?? req.query.p_status;
    const p_status = rawStatus ? String(rawStatus).trim().toLowerCase() : 'pending';

    return callAttendanceRpc(
      req,
      res,
      next,
      'get_overtime_queue',
      { p_office_id, p_status },
      'fetch overtime queue'
    );
  },

  /**
   * PATCH / POST /api/v1/attendance/overtime/:id/review
   * Approves or rejects a pending overtime entry (Admin for assigned offices / Super Admin for any).
   */
  reviewOvertime(req, res, next) {
    const p_decision = String(req.body.decision ?? req.body.p_decision ?? req.body.status).trim().toLowerCase();
    const rawReason = req.body.reason ?? req.body.p_reason ?? req.body.rejection_reason;
    const p_reason = rawReason === undefined || rawReason === null || String(rawReason).trim() === ''
      ? null
      : String(rawReason).trim();

    return callAttendanceRpc(
      req,
      res,
      next,
      'attendance_review_overtime',
      {
        p_overtime_id: req.params.id,
        p_decision,
        p_reason
      },
      'review overtime',
      200,
      async () => {
        nudgeOutboxWorker();
        await recordAuditLog({
          req,
          action: p_decision === 'approved' ? 'OVERTIME_APPROVE' : 'OVERTIME_REJECT',
          entity: 'overtime',
          entityId: req.params.id,
          payload: { decision: p_decision, reason: p_reason }
        });
      }
    );
  },

  /**
   * GET /api/v1/attendance/rosters
   * Lists employee roster assignments via get_employee_rosters(p_emp_id, p_office_id, p_from, p_to).
   */
  listRosters(req, res, next) {
    const rawEmpId = req.query.emp_id ?? req.query.employee_id ?? req.query.p_emp_id;
    const rawOfficeId = req.query.office_id ?? req.query.p_office_id;
    const rawFrom = req.query.from ?? req.query.p_from;
    const rawTo = req.query.to ?? req.query.p_to;

    return callAttendanceRpc(
      req,
      res,
      next,
      'get_employee_rosters',
      {
        p_emp_id: rawEmpId ? String(rawEmpId).trim() : null,
        p_office_id: rawOfficeId ? String(rawOfficeId).trim() : null,
        p_from: rawFrom ? String(rawFrom).trim() : null,
        p_to: rawTo ? String(rawTo).trim() : null
      },
      'fetch employee rosters'
    );
  },

  /**
   * POST / PUT /api/v1/attendance/rosters
   * Assigns or updates an employee duty roster via set_employee_roster(p_roster).
   */
  setRoster(req, res, next) {
    const p_roster = {
      emp_id: String(req.body.emp_id ?? req.body.employee_id).trim(),
      duty_date: String(req.body.duty_date ?? req.body.date).trim(),
      start_time: parseTimeString(req.body.start_time),
      end_time: parseTimeString(req.body.end_time)
    };

    if (req.body.office_id) {
      p_roster.office_id = String(req.body.office_id).trim();
    }
    if (req.body.grace_minutes !== undefined && req.body.grace_minutes !== null && String(req.body.grace_minutes) !== '') {
      p_roster.grace_minutes = parseInt(req.body.grace_minutes, 10);
    }
    if (req.body.break_start_time && req.body.break_end_time) {
      p_roster.break_start_time = parseTimeString(req.body.break_start_time);
      p_roster.break_end_time = parseTimeString(req.body.break_end_time);
    }
    if (req.body.day_type) {
      p_roster.day_type = String(req.body.day_type).trim().toLowerCase();
    }
    if (req.body.notes !== undefined) {
      p_roster.notes = req.body.notes === null || String(req.body.notes).trim() === ''
        ? null
        : String(req.body.notes).trim();
    }

    const successStatus = req.method === 'POST' ? 201 : 200;
    return callAttendanceRpc(
      req,
      res,
      next,
      'set_employee_roster',
      { p_roster },
      'assign employee roster',
      successStatus,
      async (data) => {
        nudgeOutboxWorker();
        await recordAuditLog({
          req,
          action: req.method === 'POST' ? 'ROSTER_CREATE' : 'ROSTER_UPDATE',
          entity: 'employee_roster',
          entityId: data?.roster_id ?? data?.id ?? p_roster.emp_id,
          payload: p_roster
        });
      }
    );
  },

  /**
   * DELETE /api/v1/attendance/rosters/:id
   * Deletes an employee roster assignment via delete_employee_roster(p_roster_id).
   */
  deleteRoster(req, res, next) {
    return callAttendanceRpc(
      req,
      res,
      next,
      'delete_employee_roster',
      { p_roster_id: req.params.id },
      'delete employee roster',
      200,
      async () => {
        await recordAuditLog({
          req,
          action: 'ROSTER_DELETE',
          entity: 'employee_roster',
          entityId: req.params.id,
          payload: { roster_id: req.params.id }
        });
      }
    );
  },

  /**
   * GET /api/v1/attendance/special-dates
   * Lists configured programme/function dates via get_special_attendance_dates(p_office_id, p_from, p_to).
   */
  listSpecialDates(req, res, next) {
    const rawOfficeId = req.query.office_id ?? req.query.p_office_id;
    const rawFrom = req.query.from ?? req.query.p_from;
    const rawTo = req.query.to ?? req.query.p_to;

    return callAttendanceRpc(
      req,
      res,
      next,
      'get_special_attendance_dates',
      {
        p_office_id: rawOfficeId ? String(rawOfficeId).trim() : null,
        p_from: rawFrom ? String(rawFrom).trim() : null,
        p_to: rawTo ? String(rawTo).trim() : null
      },
      'fetch special attendance dates'
    );
  },

  /**
   * POST / PUT /api/v1/attendance/special-dates
   * Configures or updates a programme/function date via set_special_attendance_date(p_special).
   */
  setSpecialDate(req, res, next) {
    const p_special = {
      office_id: String(req.body.office_id).trim(),
      event_date: String(req.body.event_date ?? req.body.date).trim(),
      event_name: String(req.body.event_name ?? req.body.name ?? req.body.title).trim(),
      overtime_enabled: req.body.overtime_enabled === true
    };
    if (req.body.notes !== undefined) {
      p_special.notes = req.body.notes === null || String(req.body.notes).trim() === ''
        ? null
        : String(req.body.notes).trim();
    }

    const successStatus = req.method === 'POST' ? 201 : 200;
    return callAttendanceRpc(
      req,
      res,
      next,
      'set_special_attendance_date',
      { p_special },
      'configure special attendance date',
      successStatus,
      async (data) => {
        await recordAuditLog({
          req,
          action: req.method === 'POST' ? 'SPECIAL_DATE_CREATE' : 'SPECIAL_DATE_UPDATE',
          entity: 'special_attendance_date',
          entityId: data?.special_date_id ?? data?.id ?? p_special.office_id,
          payload: p_special
        });
      }
    );
  },

  /**
   * DELETE /api/v1/attendance/special-dates/:id
   * Deletes a configured special attendance date via delete_special_attendance_date(p_special_date_id).
   */
  deleteSpecialDate(req, res, next) {
    return callAttendanceRpc(
      req,
      res,
      next,
      'delete_special_attendance_date',
      { p_special_date_id: req.params.id },
      'delete special attendance date',
      200,
      async () => {
        await recordAuditLog({
          req,
          action: 'SPECIAL_DATE_DELETE',
          entity: 'special_attendance_date',
          entityId: req.params.id,
          payload: { special_date_id: req.params.id }
        });
      }
    );
  },

  /**
   * POST /api/v1/attendance/mark-absent
   * Marks active employees with no attendance and no approved leave as 'absent' via mark_daily_absent_employees.
   */
  markAbsent(req, res, next) {
    const rawDate = req.body?.target_date || req.body?.p_target_date || req.body?.date;
    const rawOffice = req.body?.office_id || req.body?.p_office_id;
    const p_target_date = rawDate && String(rawDate).trim() !== '' ? String(rawDate).trim() : null;
    const p_office_id = rawOffice && String(rawOffice).trim() !== '' ? String(rawOffice).trim() : null;

    return callAttendanceRpc(
      req,
      res,
      next,
      'mark_daily_absent_employees',
      { p_target_date, p_office_id },
      'mark absent employees',
      200,
      async (data) => {
        await recordAuditLog({
          req,
          action: 'ATTENDANCE_MARK_ABSENT_SWEEP',
          entity: 'attendance',
          entityId: p_office_id || data?.target_date || p_target_date,
          payload: {
            target_date: data?.target_date ?? p_target_date,
            office_id: p_office_id,
            marked_absent_count: data?.marked_absent_count ?? 0
          }
        });
      }
    );
  },

  /**
   * GET /api/v1/attendance/office-visits
   * GET /api/v1/official-duties
   * Lists field visit / out-duty records via get_office_visit_queue(p_office_id, p_status).
   */
  async getOfficeVisitQueue(req, res, next) {
    try {
      const rawOfficeId = req.query.office_id ?? req.query.p_office_id;
      const p_office_id = rawOfficeId ? String(rawOfficeId).trim() : null;
      const rawStatus = req.query.status ?? req.query.p_status;
      const p_status = rawStatus ? String(rawStatus).trim().toLowerCase() : 'pending';

      const callerClient = createUserClient(req.token);
      const { data, error } = await callerClient.rpc('get_office_visit_queue', {
        p_office_id,
        p_status
      });

      if (error) {
        return handleAttendanceRpcError(res, error, 'fetch office visit queue');
      }

      const rawItems = Array.isArray(data?.office_visits)
        ? data.office_visits
        : (Array.isArray(data) ? data : []);
      const officeVisits = rawItems.map(formatOfficeVisitRecord);

      return res.status(200).json({
        success: true,
        office_visits: officeVisits,
        data: officeVisits,
        count: data?.count ?? officeVisits.length
      });
    } catch (err) {
      next(err);
    }
  },

  /**
   * PATCH / POST /api/v1/attendance/office-visits/:id/review
   * Approves or rejects a completed office visit via attendance_review_office_visit.
   */
  reviewOfficeVisit(req, res, next) {
    const p_decision = String(req.body.decision ?? req.body.p_decision ?? req.body.status).trim().toLowerCase();
    const rawReason = req.body.reason ?? req.body.p_reason ?? req.body.rejection_reason;
    const p_reason = rawReason === undefined || rawReason === null || String(rawReason).trim() === ''
      ? null
      : String(rawReason).trim();

    return executeOfficeVisitReview(req, res, next, p_decision, p_reason, 'review office visit');
  },

  /**
   * POST /api/v1/official-duties/:id/approve
   * Frontend-compatible alias for approving an office visit (DB forbids reason on approval).
   */
  approveOfficialDuty(req, res, next) {
    return executeOfficeVisitReview(req, res, next, 'approved', null, 'approve office visit');
  },

  /**
   * POST /api/v1/official-duties/:id/reject
   * Frontend-compatible alias for rejecting an office visit with mandatory reason.
   */
  rejectOfficialDuty(req, res, next) {
    const rawReason = req.body?.rejection_reason ?? req.body?.reason ?? req.body?.p_reason;
    const p_reason = rawReason ? String(rawReason).trim() : null;
    return executeOfficeVisitReview(req, res, next, 'rejected', p_reason, 'reject office visit');
  }
};
