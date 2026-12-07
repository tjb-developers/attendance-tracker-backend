import { supabaseAdmin, createUserClient } from '../config/supabase.js';

const SENSITIVE_KEYS = new Set([
  'password',
  'initial_password',
  'new_password',
  'token',
  'access_token',
  'refresh_token',
  'otp',
  'reset_token',
  'verification_token',
  'otp_token'
]);

// Short-lived cache (userId -> { user_name, user_email, cachedAt }) to avoid extra RPC lookups
const actorCache = new Map();
const ACTOR_CACHE_TTL_MS = 5 * 60 * 1000;

export function extractClientIp(req) {
  if (!req) return null;
  const xff = req.headers?.['x-forwarded-for'];
  let rawIp = null;
  if (typeof xff === 'string' && xff.trim() !== '') {
    rawIp = xff.split(',')[0].trim();
  } else if (req.headers?.['x-real-ip']) {
    rawIp = String(req.headers['x-real-ip']).trim();
  } else {
    rawIp = req.ip || req.socket?.remoteAddress || null;
  }

  if (!rawIp) return null;
  if (rawIp === '::1') return '127.0.0.1';
  if (rawIp.startsWith('::ffff:')) return rawIp.slice(7);
  return rawIp;
}

export function sanitizeAuditPayload(value, depth = 0) {
  if (value === undefined || value === null) return value;
  if (depth > 4) return '[truncated]';

  if (typeof value === 'string') {
    if (value.startsWith('data:') && value.length > 256) {
      return '[base64_data_omitted]';
    }
    return value.length > 2000 ? `${value.slice(0, 2000)}...` : value;
  }

  if (Array.isArray(value)) {
    return value.slice(0, 50).map((item) => sanitizeAuditPayload(item, depth + 1));
  }

  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (SENSITIVE_KEYS.has(k.toLowerCase())) {
        out[k] = '[redacted]';
      } else if (v !== undefined) {
        out[k] = sanitizeAuditPayload(v, depth + 1);
      }
    }
    return out;
  }

  return value;
}

async function resolveActorDetails(req, explicitActor = null) {
  if (explicitActor) {
    const id = explicitActor.id ?? explicitActor.user_id ?? explicitActor.user_Id ?? explicitActor.emp_id ?? null;
    const name = explicitActor.name ?? explicitActor.full_name ?? explicitActor.emp_name ?? null;
    const email = explicitActor.email ?? explicitActor.emp_email ?? null;
    if (id && (name || email)) {
      actorCache.set(id, { user_name: name, user_email: email, cachedAt: Date.now() });
    }
    return { user_id: id, user_name: name, user_email: email };
  }

  const jwtUser = req?.user || null;
  const userId = jwtUser?.sub || jwtUser?.user_id || jwtUser?.id || null;
  let userName =
    jwtUser?.user_metadata?.full_name ||
    jwtUser?.user_metadata?.emp_name ||
    jwtUser?.user_metadata?.name ||
    null;
  let userEmail = jwtUser?.email || jwtUser?.user_metadata?.email || null;

  if (userId && (!userName || !userEmail)) {
    const cached = actorCache.get(userId);
    if (cached && Date.now() - cached.cachedAt < ACTOR_CACHE_TTL_MS) {
      userName = userName || cached.user_name;
      userEmail = userEmail || cached.user_email;
    } else if (req?.token) {
      try {
        const callerClient = createUserClient(req.token);
        const { data: profile } = await callerClient.rpc('get_login_profile');
        if (profile) {
          userName = userName || profile.full_name || profile.emp_name || profile.name || null;
          userEmail = userEmail || profile.email || profile.emp_email || null;
          actorCache.set(userId, { user_name: userName, user_email: userEmail, cachedAt: Date.now() });
        }
      } catch {
        // Fallback to JWT claims cleanly
      }
    }
  }

  return {
    user_id: userId,
    user_name: userName,
    user_email: userEmail
  };
}

/**
 * Formats an audit log entry before persisting into public.audit_logs.
 */
export function buildAuditLogRow({
  userId = null,
  userName = null,
  userEmail = null,
  action,
  entity,
  entityId = null,
  payload = {},
  ipAddress = null
}) {
  return {
    user_id: userId || null,
    user_name: userName || null,
    user_email: userEmail || null,
    action: String(action || 'UNKNOWN_ACTION').trim().toUpperCase(),
    entity: String(entity || 'system').trim().toLowerCase(),
    entity_id: entityId !== undefined && entityId !== null ? String(entityId) : null,
    payload: payload && typeof payload === 'object' ? sanitizeAuditPayload(payload) : {},
    ip_address: ipAddress || null
  };
}

/**
 * Persists an immutable audit trail entry into public.audit_logs.
 * Best-effort: never throws so business mutations always succeed cleanly.
 */
export async function recordAuditLog({
  req = null,
  actor = null,
  action,
  entity,
  entityId = null,
  payload = {},
  ipAddress = undefined
}) {
  try {
    if (process.env.NODE_ENV === 'test') {
      return { recorded: false, skipped: 'test_env' };
    }

    const resolvedActor = await resolveActorDetails(req, actor);
    const ip = ipAddress !== undefined ? ipAddress : extractClientIp(req);

    const row = buildAuditLogRow({
      userId: resolvedActor.user_id,
      userName: resolvedActor.user_name,
      userEmail: resolvedActor.user_email,
      action,
      entity,
      entityId,
      payload,
      ipAddress: ip
    });

    const { data, error } = await supabaseAdmin
      .from('audit_logs')
      .insert(row)
      .select('id, created_at')
      .maybeSingle();

    if (error) {
      if (error.code !== '42P01' && error.code !== 'PGRST205') {
        console.warn(`[AuditLog] Insert warning (${row.action}/${row.entity}): ${error.message}`);
      }
      return { recorded: false, error: error.message };
    }

    return { recorded: true, id: data?.id || null };
  } catch (err) {
    console.warn('[AuditLog] Unexpected error:', err?.message || err);
    return { recorded: false, error: err?.message || 'Unexpected audit error' };
  }
}

/**
 * Fetches immutable audit logs ordered newest-first, with optional action, entity & limit filters.
 */
export async function listAuditLogs({ action = null, entity = null, limit = 200 } = {}) {
  const safeLimit = Math.min(Math.max(parseInt(limit, 10) || 200, 1), 1000);

  let query = supabaseAdmin
    .from('audit_logs')
    .select('id, user_id, user_name, user_email, action, entity, entity_id, payload, ip_address, created_at')
    .neq('action', 'ATTENDANCE_OVERRIDE')
    .order('created_at', { ascending: false })
    .limit(safeLimit);

  if (action && String(action).trim().toLowerCase() !== 'all') {
    query = query.eq('action', String(action).trim().toUpperCase());
  }
  if (entity && String(entity).trim().toLowerCase() !== 'all') {
    query = query.eq('entity', String(entity).trim().toLowerCase());
  }

  const { data, error } = await query;
  if (error) {
    return { logs: null, error };
  }

  return {
    logs: Array.isArray(data) ? data : [],
    error: null
  };
}
