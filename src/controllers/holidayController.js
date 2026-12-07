import { createUserClient, supabaseAdmin } from '../config/supabase.js';
import { nudgeOutboxWorker } from '../jobs/notificationOutboxWorker.js';
import { recordAuditLog } from '../services/auditService.js';

/**
 * Formats a holiday record returned by create_holiday() or get_holidays()
 * while preserving all original RPC fields and adding standard aliases.
 */
function formatHolidayResponse(h) {
  if (!h || typeof h !== 'object') return h;
  const holidayId = h.holiday_id ?? h.id ?? null;
  const holidayDate = h.holiday_date ?? h.date ?? null;
  const holidayReason = h.holiday_reason ?? h.reason ?? h.title ?? null;
  const officeIds = Array.isArray(h.office_ids)
    ? h.office_ids
    : (h.office_id ? [h.office_id] : []);

  return {
    ...h,
    id: holidayId,
    holiday_id: holidayId,
    holiday_date: holidayDate,
    holiday_reason: holidayReason,
    office_ids: officeIds,
    offices_count: h.offices_count ?? officeIds.length
  };
}

/**
 * Maps frontend/RPC alias inputs into the strict 3-key payload required by
 * PostgreSQL RPC public.create_holiday(p_holiday jsonb):
 *   { holiday_date, holiday_reason, office_ids }
 */
function buildCreateHolidayPayload(body) {
  const holiday_date = String(body.holiday_date ?? body.date ?? '').trim();
  const holiday_reason = String(
    body.holiday_reason ?? body.reason ?? body.title ?? body.name ?? ''
  ).trim();

  let office_ids = Array.isArray(body.office_ids) ? [...body.office_ids] : [];
  if (office_ids.length === 0 && body.office_id) {
    office_ids = [String(body.office_id).trim()];
  }

  return {
    holiday_date,
    holiday_reason,
    office_ids
  };
}

function handleHolidayRpcError(res, error, action) {
  const msg = error.message || '';
  if (msg.includes('Authentication required') || error.code === '28000') {
    return res.status(401).json({ error: 'Authentication required' });
  }
  if (
    msg.includes('Not authorized') ||
    msg.includes('Only an active') ||
    error.code === '42501'
  ) {
    return res.status(403).json({
      error: msg || `Access Denied: Not authorized to ${action}.`
    });
  }
  if (msg.toLowerCase().includes('not found') || error.code === 'P0002') {
    return res.status(404).json({ error: msg || 'Holiday resource not found' });
  }
  if (error.code === '23505' || msg.includes('already exists')) {
    return res.status(409).json({ error: msg || 'Holiday already exists for this date/office' });
  }
  return res.status(400).json({ error: msg || `Failed to ${action}` });
}

function matchesQueryFilters(holiday, query) {
  const { year, month } = query || {};

  if (year !== undefined && year !== '') {
    const yearStr = String(year);
    const matchesYear =
      String(holiday.holiday_year ?? '') === yearStr ||
      String(holiday.holiday_date ?? '').startsWith(`${yearStr}-`);
    if (!matchesYear) return false;
  }

  if (month !== undefined && month !== '') {
    const m = String(month).trim().toLowerCase();
    const dateMonth = String(holiday.holiday_date ?? '').slice(5, 7);
    const holidayMonth = String(holiday.holiday_month ?? '').trim().toLowerCase();
    const matchesMonth =
      holidayMonth === m ||
      holidayMonth.startsWith(m) ||
      dateMonth === m.padStart(2, '0');
    if (!matchesMonth) return false;
  }

  return true;
}

const MONTH_NAME_TO_NUMBER = {
  january: 1,
  february: 2,
  march: 3,
  april: 4,
  may: 5,
  june: 6,
  july: 7,
  august: 8,
  september: 9,
  october: 10,
  november: 11,
  december: 12
};

function getMonthNumber(holiday) {
  if (typeof holiday.holiday_date === 'string' && /^\d{4}-\d{2}-\d{2}/.test(holiday.holiday_date)) {
    const parsed = parseInt(holiday.holiday_date.slice(5, 7), 10);
    if (!Number.isNaN(parsed)) return parsed;
  }
  const rawMonth = String(holiday.holiday_month ?? '').trim().toLowerCase();
  if (/^(0?[1-9]|1[0-2])$/.test(rawMonth)) return parseInt(rawMonth, 10);
  return MONTH_NAME_TO_NUMBER[rawMonth] ?? null;
}

function computeHolidayCounts(holidays) {
  const yearMap = new Map();
  const monthMap = new Map();

  for (const h of holidays) {
    const year = h.holiday_year ?? null;
    yearMap.set(year, (yearMap.get(year) || 0) + 1);

    const month = h.holiday_month ?? null;
    const monthKey = `${year ?? ''}::${month ?? ''}`;
    const existing = monthMap.get(monthKey);
    const monthNumber = getMonthNumber(h);

    if (existing) {
      existing.total_holidays += 1;
      if (monthNumber !== null && (existing.month_number === null || monthNumber < existing.month_number)) {
        existing.month_number = monthNumber;
      }
    } else {
      monthMap.set(monthKey, {
        year,
        month,
        month_number: monthNumber,
        total_holidays: 1
      });
    }
  }

  const year_wise_counts = Array.from(yearMap.entries())
    .sort(([a], [b]) => (a ?? 0) - (b ?? 0))
    .map(([year, total_holidays]) => ({ year, total_holidays }));

  const month_wise_counts = Array.from(monthMap.values()).sort((a, b) => {
    const yearDiff = (a.year ?? 0) - (b.year ?? 0);
    if (yearDiff !== 0) return yearDiff;
    if (a.month_number === null && b.month_number !== null) return 1;
    if (a.month_number !== null && b.month_number === null) return -1;
    if (a.month_number !== b.month_number) return (a.month_number ?? 0) - (b.month_number ?? 0);
    return String(a.month ?? '').localeCompare(String(b.month ?? ''));
  });

  return {
    total_holidays: holidays.length,
    year_wise_counts,
    month_wise_counts
  };
}

export function transformHolidayList(rawList, query) {
  return (Array.isArray(rawList) ? rawList : [])
    .map(formatHolidayResponse)
    .filter(h => matchesQueryFilters(h, query));
}

export function formatHolidaysSummaryResponse(data, query = {}) {
  const rawList = Array.isArray(data)
    ? data
    : (Array.isArray(data?.holidays) ? data.holidays : []);

  const holidays = transformHolidayList(rawList, query);
  const hasJsFilters = Boolean(
    (query.year !== undefined && query.year !== '') ||
    (query.month !== undefined && query.month !== '')
  );

  if (!hasJsFilters && data && !Array.isArray(data) && typeof data === 'object') {
    const fallbackCounts = computeHolidayCounts(holidays);
    return {
      holidays,
      total_holidays: Number.isInteger(data.total_holidays) ? data.total_holidays : fallbackCounts.total_holidays,
      year_wise_counts: Array.isArray(data.year_wise_counts) ? data.year_wise_counts : fallbackCounts.year_wise_counts,
      month_wise_counts: Array.isArray(data.month_wise_counts) ? data.month_wise_counts : fallbackCounts.month_wise_counts
    };
  }

  return {
    holidays,
    ...computeHolidayCounts(holidays)
  };
}

function buildEditHolidayPayload(body) {
  const p_holiday = {};

  const rawDate = body.holiday_date ?? body.date;
  if (rawDate !== undefined) {
    p_holiday.holiday_date = String(rawDate).trim();
  }

  const rawReason = body.holiday_reason ?? body.reason ?? body.title ?? body.name;
  if (rawReason !== undefined) {
    p_holiday.holiday_reason = String(rawReason).trim();
  }

  if (body.holiday_year !== undefined) {
    p_holiday.holiday_year = typeof body.holiday_year === 'number'
      ? body.holiday_year
      : parseInt(String(body.holiday_year).trim(), 10);
  }

  if (body.holiday_month !== undefined) {
    p_holiday.holiday_month = typeof body.holiday_month === 'number'
      ? body.holiday_month
      : String(body.holiday_month).trim();
  }

  if (body.holiday_day !== undefined) {
    p_holiday.holiday_day = String(body.holiday_day).trim();
  }

  if (Array.isArray(body.office_ids)) {
    p_holiday.office_ids = [...body.office_ids];
  } else if (body.office_id) {
    p_holiday.office_ids = [String(body.office_id).trim().toLowerCase()];
  }

  return p_holiday;
}

/**
 * Holiday Controller
 * Invokes PostgreSQL RPC functions directly:
 * 1. get_holidays(p_office_id uuid)
 * 2. create_holiday(p_holiday jsonb)
 * 3. edit_holiday(p_holiday_id uuid, p_holiday jsonb)
 * 4. delete_holiday(p_holiday_id uuid)
 */
export const holidayController = {
  /**
   * GET /api/v1/holidays
   * Lists holidays via RPC get_holidays(p_office_id) (pass null for all, or UUID for office filter)
   * with optional year/month query filters.
   */
  async list(req, res, next) {
    try {
      const rawOfficeId = req.query.office_id || req.query.p_office_id;
      const p_office_id = rawOfficeId ? String(rawOfficeId).trim() : null;

      const callerClient = createUserClient(req.token);
      const { data, error } = await callerClient.rpc('get_holidays', {
        p_office_id
      });

      if (error) {
        return handleHolidayRpcError(res, error, 'list holidays');
      }

      return res.status(200).json(formatHolidaysSummaryResponse(data, req.query));
    } catch (err) {
      next(err);
    }
  },

  /**
   * POST /api/v1/holidays
   * Creates a holiday for one or more offices via RPC create_holiday(p_holiday).
   * Accessible to active Admins (their assigned offices) and Super Admins (any office).
   */
  async create(req, res, next) {
    try {
      const p_holiday = buildCreateHolidayPayload(req.body);

      const callerClient = createUserClient(req.token);
      const { data, error } = await callerClient.rpc('create_holiday', {
        p_holiday
      });

      if (error) {
        return handleHolidayRpcError(res, error, 'create holidays');
      }

      const holidayId = data?.holiday_id ?? null;
      const holidayDate = data?.holiday_date ?? p_holiday.holiday_date;
      const holidayReason = data?.holiday_reason ?? p_holiday.holiday_reason;
      const assignedOfficeIds = Array.isArray(data?.office_ids) ? data.office_ids : p_holiday.office_ids;
      const actorId = req.user?.sub || null;

      if (holidayId && Array.isArray(assignedOfficeIds) && assignedOfficeIds.length > 0) {
        for (const offId of assignedOfficeIds) {
          await supabaseAdmin
            .rpc('enqueue_notification_outbox', {
              p_dedup_key: `holiday:${holidayId}:${offId}`,
              p_event_type: 'announcement',
              p_title: `Holiday Declared: ${holidayReason}`,
              p_message: `${holidayDate} has been declared a holiday (${holidayReason}).`,
              p_sender_id: actorId,
              p_sender_name: null,
              p_office_id: offId,
              p_target_scope: 'office',
              p_target_emp_id: null,
              p_target_emp_ids: null,
              p_reference_id: String(holidayId),
              p_attachment: null,
              p_metadata: {
                kind: 'holiday',
                holiday_id: String(holidayId),
                holiday_date: holidayDate
              }
            })
            .catch(() => {});
        }
        nudgeOutboxWorker();
      }

      await recordAuditLog({
        req,
        action: 'HOLIDAY_CREATE',
        entity: 'holiday',
        entityId: holidayId,
        payload: {
          holiday_date: holidayDate,
          holiday_reason: holidayReason,
          office_ids: assignedOfficeIds
        }
      });

      return res.status(201).json({
        success: data?.success ?? true,
        holiday_id: holidayId,
        holiday_date: holidayDate,
        holiday_reason: holidayReason,
        office_ids: assignedOfficeIds,
        offices_count: data?.offices_count ?? (Array.isArray(assignedOfficeIds) ? assignedOfficeIds.length : 0)
      });
    } catch (err) {
      next(err);
    }
  },

  /**
   * PUT / PATCH /api/v1/holidays/:id
   * Edits an existing holiday and/or its office assignments via RPC edit_holiday(p_holiday_id, p_holiday).
   * Accessible to active Admins (when all existing and new offices are in their scope) and Super Admins.
   */
  async update(req, res, next) {
    try {
      const p_holiday = buildEditHolidayPayload(req.body);

      if (Object.keys(p_holiday).length === 0) {
        return res.status(400).json({ error: 'At least one holiday field must be provided for update' });
      }

      const callerClient = createUserClient(req.token);
      const { data, error } = await callerClient.rpc('edit_holiday', {
        p_holiday_id: req.params.id,
        p_holiday
      });

      if (error) {
        return handleHolidayRpcError(res, error, 'edit holidays');
      }

      const formatted = formatHolidayResponse(data || {});
      await recordAuditLog({
        req,
        action: 'HOLIDAY_UPDATE',
        entity: 'holiday',
        entityId: formatted.holiday_id ?? req.params.id,
        payload: p_holiday
      });

      return res.status(200).json({
        ...formatted,
        success: data?.success ?? true,
        holiday_id: formatted.holiday_id ?? req.params.id
      });
    } catch (err) {
      next(err);
    }
  },

  /**
   * DELETE /api/v1/holidays/:id
   * Deletes an existing holiday and its HolidayOffice mappings via RPC delete_holiday(p_holiday_id).
   * Super Admins can delete any holiday; Admins can delete only holidays mapped exclusively to their assigned offices.
   */
  async remove(req, res, next) {
    try {
      const callerClient = createUserClient(req.token);
      const { data, error } = await callerClient.rpc('delete_holiday', {
        p_holiday_id: req.params.id
      });

      if (error) {
        return handleHolidayRpcError(res, error, 'delete holidays');
      }

      await recordAuditLog({
        req,
        action: 'HOLIDAY_DELETE',
        entity: 'holiday',
        entityId: data?.holiday_id ?? req.params.id,
        payload: {
          holiday_date: data?.holiday_date ?? null,
          holiday_reason: data?.holiday_reason ?? null,
          deleted_office_mappings: data?.deleted_office_mappings ?? 0
        }
      });

      return res.status(200).json({
        success: data?.success ?? true,
        message: data?.message ?? 'Holiday deleted successfully',
        holiday_id: data?.holiday_id ?? req.params.id,
        holiday_date: data?.holiday_date ?? null,
        holiday_reason: data?.holiday_reason ?? null,
        deleted_office_mappings: data?.deleted_office_mappings ?? 0
      });
    } catch (err) {
      next(err);
    }
  }
};
