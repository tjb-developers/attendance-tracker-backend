import { createUserClient } from '../config/supabase.js';

const DEFAULT_DAILY_WORKING_MINUTES = 390; // 10:00-17:30 shift minus 60m break

export function getTodayIstDate() {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
}

function addDaysUtc(dateStr, delta) {
  const dt = new Date(`${dateStr}T00:00:00Z`);
  dt.setUTCDate(dt.getUTCDate() + delta);
  return dt.toISOString().slice(0, 10);
}

function getIsoWeekday(dateStr) {
  const day = new Date(`${dateStr}T00:00:00Z`).getUTCDay();
  return day === 0 ? 7 : day; // 1 (Mon) .. 7 (Sun)
}

function enumerateDateRange(fromStr, toStr) {
  const dates = [];
  for (let cur = fromStr; cur <= toStr; cur = addDaysUtc(cur, 1)) {
    dates.push(cur);
  }
  return dates;
}

/**
 * Resolves timeframe ('week' | 'month' | 'year') and optional from/to query dates into concrete YYYY-MM-DD bounds.
 */
export function resolveReportDateRange(query = {}, todayIst = getTodayIstDate()) {
  const timeframe = query.timeframe ? String(query.timeframe).trim().toLowerCase() : 'month';
  const rawFrom = query.from || query.start_date || null;
  const rawTo = query.to || query.end_date || null;

  if (rawFrom && rawTo) {
    return {
      timeframe: query.timeframe ? timeframe : 'custom',
      from: String(rawFrom).trim(),
      to: String(rawTo).trim()
    };
  }

  const endDate = rawTo ? String(rawTo).trim() : todayIst;
  if (rawFrom) {
    return {
      timeframe,
      from: String(rawFrom).trim(),
      to: endDate >= String(rawFrom).trim() ? endDate : String(rawFrom).trim()
    };
  }

  if (timeframe === 'week') {
    const isoDow = getIsoWeekday(endDate);
    return {
      timeframe,
      from: addDaysUtc(endDate, -(isoDow - 1)),
      to: endDate
    };
  }

  if (timeframe === 'year') {
    return {
      timeframe,
      from: `${endDate.slice(0, 4)}-01-01`,
      to: endDate
    };
  }

  return {
    timeframe: 'month',
    from: `${endDate.slice(0, 7)}-01`,
    to: endDate
  };
}

function parseTimeValueToMinutes(val) {
  if (!val) return null;
  const s = String(val).trim();
  if (s.includes('T')) {
    const d = new Date(s);
    if (!Number.isNaN(d.getTime())) {
      const hhmm = d.toLocaleTimeString('en-GB', {
        timeZone: 'Asia/Kolkata',
        hour12: false,
        hour: '2-digit',
        minute: '2-digit'
      });
      const [h, m] = hhmm.split(':').map((n) => parseInt(n, 10));
      if (!Number.isNaN(h) && !Number.isNaN(m)) return h * 60 + m;
    }
  }
  const parts = s.split(':');
  if (parts.length < 2) return null;
  const h = parseInt(parts[0], 10);
  const m = parseInt(parts[1], 10);
  if (Number.isNaN(h) || Number.isNaN(m)) return null;
  return h * 60 + m;
}

/**
 * Computes expected net daily working minutes from OfficeWorkSchedule or Office timestamps (shift minus break).
 */
export function resolveExpectedDailyMinutes(schedule, officeRow = null) {
  const startMins = parseTimeValueToMinutes(schedule?.start_time ?? officeRow?.office_start_time);
  const endMins = parseTimeValueToMinutes(schedule?.end_time ?? officeRow?.office_end_time);
  if (startMins !== null && endMins !== null && endMins > startMins) {
    let breakMins = 0;
    const bStart = parseTimeValueToMinutes(schedule?.break_start_time);
    const bEnd = parseTimeValueToMinutes(schedule?.break_end_time);
    if (bStart !== null && bEnd !== null && bEnd > bStart) {
      breakMins = bEnd - bStart;
    } else if (officeRow?.break_allowence !== undefined && officeRow?.break_allowence !== null) {
      breakMins = Number(officeRow.break_allowence) || 0;
    }
    return Math.max(0, endMins - startMins - breakMins);
  }
  return DEFAULT_DAILY_WORKING_MINUTES;
}

/**
 * Aggregates per-employee attendance metrics over [from, to].
 */
export function buildEmployeeAttendanceReport({
  employees,
  attendanceRows,
  overtimeRows = [],
  leaveRows,
  holidaysByOfficeDate,
  weeklyOffsByOffice,
  specialDatesByOffice,
  rostersByEmpDate,
  schedulesByOffice,
  officesById,
  from,
  to,
  todayIst = getTodayIstDate()
}) {
  const allDates = enumerateDateRange(from, to);

  const approvedOtByAttendanceId = new Map();
  for (const ot of overtimeRows || []) {
    if (ot.overtime_status !== 'approved') continue;
    const prev = approvedOtByAttendanceId.get(ot.attendance_id) || 0;
    approvedOtByAttendanceId.set(ot.attendance_id, prev + (Number(ot.overtime_duration) || 0));
  }

  const attendanceByEmp = new Map();
  for (const row of attendanceRows || []) {
    const dateKey = String(row.attendance_date || '').slice(0, 10);
    if (!dateKey || dateKey < from || dateKey > to) continue;
    if (!attendanceByEmp.has(row.emp_id)) {
      attendanceByEmp.set(row.emp_id, new Map());
    }
    attendanceByEmp.get(row.emp_id).set(dateKey, row);
  }

  const leavesByEmp = new Map();
  for (const lv of leaveRows || []) {
    if (lv.leave_status !== 'approved') continue;
    if (!leavesByEmp.has(lv.emp_id)) {
      leavesByEmp.set(lv.emp_id, []);
    }
    leavesByEmp.get(lv.emp_id).push({
      start: String(lv.leave_start_from || '').slice(0, 10),
      end: String(lv.leave_end_on || lv.leave_start_from || '').slice(0, 10)
    });
  }

  function resolveDayType(empId, officeId, dateStr) {
    const roster = rostersByEmpDate.get(`${empId}:${dateStr}`);
    if (roster?.day_type) return roster.day_type;
    if (specialDatesByOffice.get(officeId)?.has(dateStr)) return 'working_day';
    if (holidaysByOfficeDate.get(officeId)?.has(dateStr)) return 'official_holiday';
    const isoDow = getIsoWeekday(dateStr);
    const weeklyRules = weeklyOffsByOffice.get(officeId);
    if (weeklyRules && weeklyRules.length > 0) {
      const isWeeklyOff = weeklyRules.some(
        (r) =>
          r.iso_weekday === isoDow &&
          r.effective_from <= dateStr &&
          (!r.effective_until || r.effective_until >= dateStr)
      );
      if (isWeeklyOff) return 'weekly_off';
    } else if (isoDow === 7) {
      return 'weekly_off';
    }
    return 'working_day';
  }

  const reportRows = (employees || []).map((emp) => {
    const empId = emp.emp_id;
    const officeId = emp.emp_official_id || emp.office_id || null;
    const office = officesById.get(officeId) || null;
    const empScheduleList = schedulesByOffice.get(officeId) || [];
    const effectiveSchedule =
      empScheduleList.find((s) => s.effective_from <= to) || empScheduleList[0] || null;
    const expectedDailyWorkingMins = resolveExpectedDailyMinutes(effectiveSchedule, office);

    const doj = emp.emp_DOJ ? String(emp.emp_DOJ).slice(0, 10) : null;
    const empAttMap = attendanceByEmp.get(empId) || new Map();
    const empLeaves = leavesByEmp.get(empId) || [];

    let scheduledWorkingDays = 0;
    let totalWorkingDays = 0;
    let daysPresent = 0;
    let daysAbsent = 0;
    let daysOnLeave = 0;

    let officeWorkingMinutes = 0;
    let totalWorkingMinutes = 0;
    let totalBreakMinutes = 0;
    let approvedOfficialWorkMinutes = 0;
    let approvedOvertimeMinutes = 0;

    for (const dateStr of allDates) {
      if (doj && dateStr < doj) continue;

      const att = empAttMap.get(dateStr) || null;
      const dayType = att?.day_type || resolveDayType(empId, officeId, dateStr);

      if (dayType === 'working_day') {
        scheduledWorkingDays += 1;
        if (dateStr <= todayIst) {
          totalWorkingDays += 1;
        }
      }

      const hasApprovedLeave = empLeaves.some((l) => dateStr >= l.start && dateStr <= l.end);
      const isMarkedAbsent = att?.attendance_stauts === 'absent';
      const isPresentRow = Boolean(
        att &&
          !isMarkedAbsent &&
          (att.check_in ||
            att.check_in_at ||
            Number(att.total_work_duration || 0) > 0 ||
            Number(att.regular_work_duration || 0) > 0 ||
            ['present', 'in_progress', 'weekly_off_worked', 'holiday_worked'].includes(
              String(att.attendance_stauts || '').toLowerCase()
            ))
      );

      if (isPresentRow) {
        daysPresent += 1;
        const regMins = Number(att.regular_work_duration ?? 0) || 0;
        const totalWork = Number(att.total_work_duration ?? regMins) || 0;
        const breakMins = Number(att.break_duration ?? 0) || 0;
        const visitMins =
          att.approved_official_work_minutes !== undefined
            ? Number(att.approved_official_work_minutes || 0)
            : (Array.isArray(att.office_visits) && att.office_visits.length > 0
                ? att.office_visits
                    .filter((v) => v.end_at && v.review_status === 'approved')
                    .reduce((acc, v) => acc + (Number(v.duration_minutes || 0) || 0), 0)
                : (att.office_visit_review_status === 'approved'
                    ? Number(att.office_visit_duration ?? 0) || 0
                    : 0));
        const otMins =
          att.approved_overtime_minutes !== undefined
            ? Number(att.approved_overtime_minutes || 0)
            : (approvedOtByAttendanceId.get(att.attendance_id) || 0);

        officeWorkingMinutes += regMins;
        totalWorkingMinutes += totalWork > 0 ? totalWork : regMins + visitMins;
        totalBreakMinutes += breakMins;
        approvedOfficialWorkMinutes += visitMins;
        approvedOvertimeMinutes += otMins;
      } else if (isMarkedAbsent) {
        daysAbsent += 1;
      } else if (dateStr <= todayIst && dayType === 'working_day') {
        if (hasApprovedLeave) {
          daysOnLeave += 1;
        } else if (dateStr < todayIst) {
          daysAbsent += 1;
        }
      }
    }

    const expectedWorkingMinutes = daysPresent * expectedDailyWorkingMins;
    const deficitMinutes = Math.max(0, expectedWorkingMinutes - totalWorkingMinutes);
    const u = Array.isArray(emp.User) ? emp.User[0] : emp.User;

    return {
      employee_id: empId,
      emp_id: empId,
      employee_code: emp.employee_code ?? null,
      full_name: emp.emp_name ?? null,
      emp_name: emp.emp_name ?? null,
      designation: emp.emp_desig ?? null,
      emp_desig: emp.emp_desig ?? null,
      office_id: officeId,
      office_name: office?.office_name ?? null,
      office_code: office?.office_code ?? null,
      role: u?.user_role ?? emp.user_role ?? 'employee',
      total_working_days: totalWorkingDays,
      scheduled_working_days: scheduledWorkingDays,
      days_present: daysPresent,
      days_absent: daysAbsent,
      days_on_leave: daysOnLeave,
      office_working_minutes: officeWorkingMinutes,
      total_working_minutes: totalWorkingMinutes,
      total_break_minutes: totalBreakMinutes,
      approved_official_work_minutes: approvedOfficialWorkMinutes,
      approved_overtime_minutes: approvedOvertimeMinutes,
      expected_daily_working_minutes: expectedDailyWorkingMins,
      expected_working_minutes: expectedWorkingMinutes,
      deficit_minutes: deficitMinutes
    };
  });

  const summary = reportRows.reduce(
    (acc, r) => ({
      total_employees: acc.total_employees + 1,
      total_days_present: acc.total_days_present + r.days_present,
      total_days_absent: acc.total_days_absent + r.days_absent,
      total_days_on_leave: acc.total_days_on_leave + r.days_on_leave,
      total_working_minutes: acc.total_working_minutes + r.total_working_minutes,
      total_break_minutes: acc.total_break_minutes + r.total_break_minutes,
      approved_official_work_minutes:
        acc.approved_official_work_minutes + r.approved_official_work_minutes,
      approved_overtime_minutes: acc.approved_overtime_minutes + r.approved_overtime_minutes,
      total_deficit_minutes: acc.total_deficit_minutes + r.deficit_minutes
    }),
    {
      total_employees: 0,
      total_days_present: 0,
      total_days_absent: 0,
      total_days_on_leave: 0,
      total_working_minutes: 0,
      total_break_minutes: 0,
      approved_official_work_minutes: 0,
      approved_overtime_minutes: 0,
      total_deficit_minutes: 0
    }
  );

  return { rows: reportRows, summary };
}

function handleRpcAuthError(res, error, fallbackMsg = 'Failed to load attendance report') {
  const msg = error?.message || '';
  if (
    msg.includes('Authentication required') ||
    msg.includes('JWT') ||
    msg.includes('JWS') ||
    error?.code === 'PGRST301' ||
    error?.code === '28000'
  ) {
    return res.status(401).json({ error: 'Authentication required' });
  }
  if (msg.includes('Not authorized') || msg.includes('inactive') || error?.code === '42501') {
    return res.status(403).json({ error: msg || 'Not authorized' });
  }
  return res.status(400).json({ error: msg || fallbackMsg });
}

export const reportController = {
  /**
   * GET /api/v1/reports/attendance
   * Aggregates per-employee attendance metrics over a date range / timeframe
   * using caller-scoped SECURITY DEFINER PostgreSQL RPCs.
   */
  async getAttendanceReport(req, res, next) {
    try {
      const callerClient = createUserClient(req.token);
      const { data: callerProfile, error: profileErr } = await callerClient.rpc('get_login_profile');

      if (profileErr) {
        return handleRpcAuthError(res, profileErr, 'verify session');
      }

      if (!callerProfile || !['admin', 'super_admin'].includes(callerProfile.role)) {
        return res.status(403).json({
          error: 'Access Denied: Only active Admins and Super Admins can access attendance reports.'
        });
      }

      const rawOfficeFilter = req.query.office_id ? String(req.query.office_id).trim() : null;
      const requestedOfficeId = rawOfficeFilter && rawOfficeFilter.toLowerCase() !== 'all'
        ? rawOfficeFilter
        : null;

      let allowedOfficeIds = null;
      if (callerProfile.role === 'admin') {
        allowedOfficeIds = Array.isArray(callerProfile.assigned_office_ids)
          ? callerProfile.assigned_office_ids
          : (callerProfile.office_id ? [callerProfile.office_id] : []);
        if (requestedOfficeId && !allowedOfficeIds.includes(requestedOfficeId)) {
          return res.status(403).json({ error: 'Access Denied: Office not assigned to Admin.' });
        }
      }

      const todayIst = getTodayIstDate();
      const { timeframe, from, to } = resolveReportDateRange(req.query, todayIst);

      const [
        { data: empData, error: empErr },
        { data: userData, error: userErr },
        { data: officeData, error: officeErr },
        { data: attData, error: attErr },
        { data: leaveData, error: leaveErr },
        { data: rosterData },
        { data: specialData }
      ] = await Promise.all([
        callerClient.rpc('get_attendance_data', { p_table: 'Employee' }),
        callerClient.rpc('get_attendance_data', { p_table: 'User' }),
        callerClient.rpc('get_office_list'),
        callerClient.rpc('get_attendance_data', { p_table: 'Attendance' }),
        callerClient.rpc('get_attendance_data', { p_table: 'Leave' }),
        callerClient.rpc('get_employee_rosters', {
          p_emp_id: null,
          p_office_id: requestedOfficeId,
          p_from: from,
          p_to: to
        }),
        callerClient.rpc('get_special_attendance_dates', {
          p_office_id: requestedOfficeId,
          p_from: from,
          p_to: to
        })
      ]);

      const firstErr = empErr || userErr || officeErr || attErr || leaveErr;
      if (firstErr) {
        return handleRpcAuthError(res, firstErr, 'load attendance report data');
      }

      const offices = Array.isArray(officeData) ? officeData : [];
      const officesById = new Map(offices.map((o) => [o.office_id, o]));
      const targetOfficeIds = requestedOfficeId
        ? [requestedOfficeId]
        : (allowedOfficeIds && allowedOfficeIds.length > 0
            ? allowedOfficeIds
            : offices.map((o) => o.office_id));

      const holidayResponses = await Promise.all(
        targetOfficeIds.map(async (offId) => {
          const { data } = await callerClient.rpc('get_holidays', { p_office_id: offId });
          const list = Array.isArray(data?.holidays) ? data.holidays : (Array.isArray(data) ? data : []);
          return [offId, list];
        })
      );

      const holidaysByOfficeDate = new Map();
      for (const [offId, list] of holidayResponses) {
        const set = new Set();
        for (const h of list) {
          if (h?.holiday_date) set.add(String(h.holiday_date).slice(0, 10));
        }
        holidaysByOfficeDate.set(offId, set);
      }

      const userById = new Map((Array.isArray(userData) ? userData : []).map((u) => [u.user_Id, u]));
      const employees = (Array.isArray(empData) ? empData : [])
        .map((emp) => ({
          ...emp,
          User: userById.get(emp.emp_id) || null
        }))
        .filter((emp) => {
          const u = emp.User;
          if (!u || u.user_status !== 'active' || !['employee', 'admin'].includes(u.user_role)) {
            return false;
          }
          const empOffice = emp.emp_official_id || u.office_id;
          if (requestedOfficeId) return empOffice === requestedOfficeId;
          if (allowedOfficeIds && allowedOfficeIds.length > 0) return allowedOfficeIds.includes(empOffice);
          return true;
        });

      const specialDatesByOffice = new Map();
      const rawSpecial = Array.isArray(specialData?.special_dates)
        ? specialData.special_dates
        : (Array.isArray(specialData) ? specialData : []);
      for (const sd of rawSpecial) {
        const dStr = String(sd?.event_date || '').slice(0, 10);
        if (!sd?.office_id || !dStr) continue;
        if (!specialDatesByOffice.has(sd.office_id)) specialDatesByOffice.set(sd.office_id, new Set());
        specialDatesByOffice.get(sd.office_id).add(dStr);
      }

      const rawRosters = Array.isArray(rosterData?.rosters)
        ? rosterData.rosters
        : (Array.isArray(rosterData) ? rosterData : []);
      const rostersByEmpDate = new Map(
        rawRosters.map((r) => [`${r.emp_id}:${String(r.duty_date).slice(0, 10)}`, r])
      );

      const { rows, summary } = buildEmployeeAttendanceReport({
        employees,
        attendanceRows: Array.isArray(attData) ? attData : [],
        overtimeRows: [],
        leaveRows: Array.isArray(leaveData) ? leaveData : [],
        holidaysByOfficeDate,
        weeklyOffsByOffice: new Map(),
        specialDatesByOffice,
        rostersByEmpDate,
        schedulesByOffice: new Map(),
        officesById,
        from,
        to,
        todayIst
      });

      return res.status(200).json({
        success: true,
        timeframe,
        from,
        to,
        office_id: requestedOfficeId,
        summary,
        employees: rows,
        reports: rows
      });
    } catch (err) {
      next(err);
    }
  }
};
