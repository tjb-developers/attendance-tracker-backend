import { createUserClient } from '../config/supabase.js';
import { recordAuditLog } from '../services/auditService.js';

export function parseTimeString(timeStr) {
  if (!timeStr) return null;
  const s = String(timeStr).trim();
  if (!s) return null;

  const match = s.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?$/i);
  if (!match) return null;

  let hours = parseInt(match[1], 10);
  const minutes = parseInt(match[2], 10);
  const seconds = match[3] ? parseInt(match[3], 10) : 0;
  const modifier = match[4] ? match[4].toUpperCase() : null;

  if (modifier === 'PM' && hours < 12) hours += 12;
  if (modifier === 'AM' && hours === 12) hours = 0;

  const pad = n => String(n).padStart(2, '0');
  return `${pad(hours)}:${pad(minutes)}:${pad(seconds)}`;
}

/**
 * Normalizes 12h/24h time strings ("09:30 AM", "17:30") into "HH:MM:SS" local time
 * for PostgreSQL _attendance_office_time() (interpreted in Asia/Kolkata),
 * while preserving explicit-offset ISO timestamps (Z or +/-HH:MM).
 */
export function formatToOfficeTime(timeStr) {
  if (!timeStr) return null;
  const s = String(timeStr).trim();
  if (!s) return null;

  if (s.includes('T') || /^\d{4}-\d{2}-\d{2}/.test(s)) {
    if (!/(Z|[+-]\d{2}:\d{2})$/i.test(s)) return s;
    const d = new Date(s);
    return isNaN(d.getTime()) ? null : d.toISOString();
  }

  return parseTimeString(s);
}

/**
 * Normalizes 12h or 24h break time strings into "HH:MM:SS" for PostgreSQL `::time`.
 */
function normalizeBreakTime(timeStr) {
  return parseTimeString(timeStr);
}

/**
 * Formats a timestamptz string or Date into Asia/Kolkata "09:30 AM" display format.
 */
export function formatTimestamptzTo12h(ts) {
  if (!ts) return null;
  const s = String(ts).trim();
  if (/^\d{1,2}:\d{2}(:\d{2})?$/.test(s)) {
    const [hRaw, mRaw] = s.split(':');
    let hours = parseInt(hRaw, 10);
    const minutes = parseInt(mRaw, 10);
    const ampm = hours >= 12 ? 'PM' : 'AM';
    hours = hours % 12 || 12;
    const pad = n => String(n).padStart(2, '0');
    return `${pad(hours)}:${pad(minutes)} ${ampm}`;
  }
  const d = new Date(s);
  if (isNaN(d.getTime())) return ts;
  // Convert instant to Asia/Kolkata (+05:30 = +330 minutes) consistently across host timezones
  const ist = new Date(d.getTime() + 330 * 60000);
  let hours = ist.getUTCHours();
  const minutes = ist.getUTCMinutes();
  const ampm = hours >= 12 ? 'PM' : 'AM';
  hours = hours % 12;
  hours = hours ? hours : 12;
  const pad = n => String(n).padStart(2, '0');
  return `${pad(hours)}:${pad(minutes)} ${ampm}`;
}

/**
 * Formats an office record into both the exact public."Office" table schema fields
 * and the Frontend REST API specification aliases (API 4.1 / 4.2 / 4.3).
 */
function formatOfficeResponse(o) {
  if (!o) return null;
  const officeId = o.office_id ?? o.id ?? null;
  const start12h = formatTimestamptzTo12h(o.office_start_time);
  const end12h = formatTimestamptzTo12h(o.office_end_time);

  return {
    // Exact public."Office" table schema columns
    office_id: officeId,
    office_code: o.office_code ?? null,
    office_name: o.office_name ?? null,
    office_locality: o.office_locality ?? null,
    office_city: o.office_city ?? null,
    office_state: o.office_state ?? null,
    office_pin: o.office_pin ?? null,
    office_long: o.office_long ?? null,
    office_lat: o.office_lat ?? null,
    office_start_time: o.office_start_time ?? null,
    office_end_time: o.office_end_time ?? null,
    break_start_time: o.break_start_time ?? null,
    break_end_time: o.break_end_time ?? null,
    office_grace_period: o.office_grace_period ?? null,
    break_allowence: o.break_allowence ?? null,
    geofence_radius: o.geofence_radius ?? null,
    created_at: o.created_at ?? null,
    updated_at: o.updated_at ?? null,

    // Frontend REST API specification aliases
    id: officeId,
    address: [o.office_locality, o.office_city, o.office_state, o.office_pin].filter(Boolean).join(', ') || o.office_locality || null,
    latitude: o.office_lat ?? null,
    longitude: o.office_long ?? null,
    radius_meters: o.geofence_radius ?? null,
    shift_start_time: start12h || o.office_start_time || null,
    shift_end_time: end12h || o.office_end_time || null,
    standard_break_allowance_minutes: o.break_allowence ?? null,
    break_grace_period_minutes: o.office_grace_period ?? null
  };
}

/**
 * Maps frontend and DB office fields into the strict 13-key JSONB payload
 * accepted by register_office(p_office) and update_office(p_office_id, p_office).
 */
function buildOfficePayload(body, { isCreate = false } = {}) {
  const p_office = {};

  const rawName = body.office_name ?? body.name;
  if (rawName !== undefined && rawName !== null) {
    p_office.office_name = String(rawName).trim();
  }

  const rawCode = body.office_code ?? body.code;
  if (rawCode !== undefined && rawCode !== null && String(rawCode).trim() !== '') {
    p_office.office_code = String(rawCode).trim().toUpperCase();
  } else if (isCreate) {
    const nameForPrefix = p_office.office_name || 'HQ';
    const prefix = nameForPrefix.replace(/[^A-Za-z0-9]/g, '').substring(0, 6).toUpperCase() || 'HQ';
    p_office.office_code = `TJB-${prefix}-${Math.floor(1000 + Math.random() * 9000)}`;
  }

  const locality = body.office_locality ?? body.address;
  if (locality !== undefined) {
    p_office.office_locality = locality === null || String(locality).trim() === '' ? null : String(locality).trim();
  }

  if (body.office_city !== undefined) {
    p_office.office_city = body.office_city === null || String(body.office_city).trim() === '' ? null : String(body.office_city).trim();
  }
  if (body.office_state !== undefined) {
    p_office.office_state = body.office_state === null || String(body.office_state).trim() === '' ? null : String(body.office_state).trim();
  }

  if (body.office_pin !== undefined) {
    const pin = body.office_pin;
    p_office.office_pin = (pin === null || String(pin).trim() === '') ? null : parseInt(pin, 10);
  }

  const long = body.office_long ?? body.longitude;
  if (long !== undefined) {
    p_office.office_long = (long === null || String(long).trim() === '') ? null : parseFloat(long);
  }

  const lat = body.office_lat ?? body.latitude;
  if (lat !== undefined) {
    p_office.office_lat = (lat === null || String(lat).trim() === '') ? null : parseFloat(lat);
  }

  const rawStart = body.office_start_time ?? body.shift_start_time;
  if (rawStart !== undefined && rawStart !== null && String(rawStart).trim() !== '') {
    p_office.office_start_time = formatToOfficeTime(rawStart);
  }

  const rawEnd = body.office_end_time ?? body.shift_end_time;
  if (rawEnd !== undefined && rawEnd !== null && String(rawEnd).trim() !== '') {
    p_office.office_end_time = formatToOfficeTime(rawEnd);
  }

  const grace = body.office_grace_period ?? body.break_grace_period_minutes;
  if (grace !== undefined) {
    p_office.office_grace_period = (grace === null || String(grace).trim() === '') ? null : parseInt(grace, 10);
  }

  const breakAllowance = body.break_allowence ?? body.standard_break_allowance_minutes;
  if (breakAllowance !== undefined && breakAllowance !== null && String(breakAllowance).trim() !== '') {
    p_office.break_allowence = parseInt(breakAllowance, 10);
  }

  if (body.break_start_time !== undefined) {
    p_office.break_start_time = normalizeBreakTime(body.break_start_time);
  }

  if (body.break_end_time !== undefined) {
    p_office.break_end_time = normalizeBreakTime(body.break_end_time);
  }

  const radius = body.geofence_radius ?? body.radius_meters;
  if (radius !== undefined) {
    p_office.geofence_radius = (radius === null || String(radius).trim() === '') ? null : Math.round(Number(radius));
  }

  return p_office;
}

/**
 * Office Controller
 * Invokes PostgreSQL RPC functions:
 * 1. register_office(p_office jsonb)
 * 2. update_office(p_office_id uuid, p_office jsonb)
 * 3. get_office_list()
 * 4. get_office_break_schedule(p_office_id uuid, p_on_date date)
 */
export const officeController = {
  /**
   * POST /api/v1/offices
   * Strictly restricted to active Super Admins.
   */
  async create(req, res, next) {
    try {
      const p_office = buildOfficePayload(req.body, { isCreate: true });

      // Invoke PostgreSQL RPC register_office using caller's Bearer JWT token
      const callerClient = createUserClient(req.token);
      const { data, error } = await callerClient.rpc('register_office', {
        p_office
      });

      if (error) {
        return handleOfficeRpcError(res, error, 'register or configure offices');
      }

      const rawOffice = data?.office || data;
      const breakSchedule = data?.break_schedule || null;
      const formattedOffice = formatOfficeResponse({
        ...rawOffice,
        ...(breakSchedule ? {
          break_start_time: breakSchedule.break_start_time,
          break_end_time: breakSchedule.break_end_time
        } : {})
      });

      await recordAuditLog({
        req,
        action: 'OFFICE_CREATE',
        entity: 'office',
        entityId: data?.office_id || formattedOffice?.office_id,
        payload: {
          office_code: data?.office_code || p_office.office_code,
          office_name: data?.office_name || p_office.office_name,
          geofence_radius: p_office.geofence_radius ?? formattedOffice?.geofence_radius ?? null,
          office_lat: p_office.office_lat ?? formattedOffice?.office_lat ?? null,
          office_long: p_office.office_long ?? formattedOffice?.office_long ?? null
        }
      });

      return res.status(201).json({
        success: true,
        office_id: data?.office_id || null,
        office_code: data?.office_code || p_office.office_code,
        office_name: data?.office_name || p_office.office_name,
        break_schedule: breakSchedule,
        office: formattedOffice
      });
    } catch (err) {
      next(err);
    }
  },

  /**
   * PUT /api/v1/offices/:id
   * PUT /api/v1/offices/:id/calibration
   * Updates an existing office or its geofence/shift/break schedule by office_id (Super Admin only).
   */
  async update(req, res, next) {
    try {
      const p_office = buildOfficePayload(req.body, { isCreate: false });

      if (Object.keys(p_office).length === 0) {
        return res.status(400).json({ error: 'At least one office field must be provided for update' });
      }

      const callerClient = createUserClient(req.token);
      const { data, error } = await callerClient.rpc('update_office', {
        p_office_id: req.params.id,
        p_office
      });

      if (error) {
        return handleOfficeRpcError(res, error, 'update or calibrate offices');
      }

      const updatedOffice = data?.office || data;
      const breakSchedule = data?.break_schedule ?? null;
      const isCalibration =
        req.path?.includes('calibration') ||
        p_office.office_lat !== undefined ||
        p_office.office_long !== undefined ||
        p_office.geofence_radius !== undefined;

      await recordAuditLog({
        req,
        action: isCalibration ? 'OFFICE_CALIBRATE' : 'OFFICE_UPDATE',
        entity: 'office',
        entityId: req.params.id,
        payload: {
          updated_fields: p_office,
          break_schedule: breakSchedule
        }
      });

      return res.status(200).json({
        success: true,
        break_schedule: breakSchedule,
        office: formatOfficeResponse({
          ...updatedOffice,
          ...(breakSchedule ? {
            break_start_time: breakSchedule.break_start_time,
            break_end_time: breakSchedule.break_end_time
          } : {})
        })
      });
    } catch (err) {
      next(err);
    }
  },

  /**
   * GET /api/v1/offices/:id/break-schedule
   * Read-only applicable 60-min break policy for an office (Super Admin / assigned Admin / own Employee).
   */
  async getBreakSchedule(req, res, next) {
    try {
      const rawDate = req.query.on_date ?? req.query.date;
      const p_on_date = rawDate ? String(rawDate).trim() : null;

      const callerClient = createUserClient(req.token);
      const { data, error } = await callerClient.rpc('get_office_break_schedule', {
        p_office_id: req.params.id,
        p_on_date
      });

      if (error) {
        return handleOfficeRpcError(res, error, 'view office break schedule');
      }

      return res.status(200).json(data);
    } catch (err) {
      next(err);
    }
  },

  /**
   * GET /api/v1/offices
   * Returns all offices for Super Admin, or assigned offices for Office Admin.
   */
  async list(req, res, next) {
    try {
      const callerClient = createUserClient(req.token);
      const { data, error } = await callerClient.rpc('get_office_list');

      if (error) {
        return handleOfficeRpcError(res, error, 'list offices');
      }

      const offices = (Array.isArray(data) ? data : []).map(formatOfficeResponse);
      return res.status(200).json(offices);
    } catch (err) {
      next(err);
    }
  },

  /**
   * GET /api/v1/offices/:id
   * Returns full office schema fields for a single office (Admin / Super Admin).
   */
  async getById(req, res, next) {
    try {
      const callerClient = createUserClient(req.token);
      const { data, error } = await callerClient.rpc('get_office_list');

      if (error) {
        return handleOfficeRpcError(res, error, 'view office details');
      }

      const match = (Array.isArray(data) ? data : []).find(
        o => o.office_id === req.params.id || o.id === req.params.id
      );

      if (!match) {
        return res.status(404).json({ error: 'Office not found' });
      }

      return res.status(200).json(formatOfficeResponse(match));
    } catch (err) {
      next(err);
    }
  }
};

function handleOfficeRpcError(res, error, action) {
  const msg = error.message || '';
  if (
    msg.includes('Only an active super admin') ||
    msg.includes('Only an active') ||
    msg.includes('Active account required') ||
    msg.includes('Office access denied') ||
    msg.includes('Not authorized') ||
    error.code === '42501'
  ) {
    return res.status(403).json({
      error: msg || `Access Denied: Not authorized to ${action}.`
    });
  }
  if (msg.includes('Authentication required') || error.code === '28000') {
    return res.status(401).json({ error: 'Authentication required' });
  }
  if (
    msg.includes('Office not found') ||
    msg.includes('Office schedule not found') ||
    msg.includes('Base OfficeWorkSchedule missing') ||
    error.code === 'P0002'
  ) {
    return res.status(404).json({ error: msg || 'Office not found' });
  }
  if (error.code === '23505' || msg.includes('office_code_unique')) {
    return res.status(409).json({ error: 'An office with this office_code already exists' });
  }
  return res.status(400).json({ error: msg });
}
