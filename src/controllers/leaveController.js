import { createUserClient } from '../config/supabase.js';
import { nudgeOutboxWorker } from '../jobs/notificationOutboxWorker.js';
import { recordAuditLog } from '../services/auditService.js';

const cleanString = (val) => {
  if (val === undefined || val === null) return null;
  const s = String(val).trim();
  return s === '' ? null : s;
};

/**
 * Maps PostgreSQL / Supabase Leave RPC exceptions into HTTP responses.
 */
function handleLeaveRpcError(res, rpcError) {
  const msg = rpcError?.message || 'Leave RPC failed';
  const code = rpcError?.code || '';

  if (code === '28000' || msg.includes('Authentication required')) {
    return res.status(401).json({ error: 'Authentication required' });
  }
  if (
    code === '42501' ||
    msg.includes('Not authorized') ||
    msg.includes('Active account required') ||
    msg.includes('Review requires') ||
    msg.includes('Self review') ||
    msg.includes('Office not assigned') ||
    msg.includes('Only active Employees or Admins')
  ) {
    return res.status(403).json({ error: msg });
  }
  if (code === 'P0002' || msg.toLowerCase().includes('not found')) {
    return res.status(404).json({ error: msg });
  }
  if (code === '23505' || code === '23514') {
    return res.status(409).json({ error: msg });
  }
  return res.status(400).json({ error: msg });
}

/**
 * Leave Controller
 * Integrates with public."Leave" and public."EmployeeLeaveEntitlement" via PostgreSQL RPCs:
 * - GET /api/v1/leaves -> get_leaves(p_office_id, p_emp_id, p_status, p_from, p_to)
 * - POST /api/v1/leaves -> apply_leave(p_leave)
 * - PATCH /api/v1/leaves/:id/review -> review_leave(p_leave_id, p_decision, p_reason)
 * - PATCH /api/v1/leaves/:id/cancel -> cancel_leave(p_leave_id, p_reason)
 */
export const leaveController = {
  /**
   * GET /api/v1/leaves
   */
  async list(req, res, next) {
    try {
      const p_office_id = cleanString(req.query.office_id || req.query.p_office_id);
      const p_emp_id = cleanString(req.query.emp_id || req.query.employee_id || req.query.p_emp_id);
      const p_status = cleanString(req.query.status || req.query.p_status);
      const p_from = cleanString(req.query.from || req.query.p_from);
      const p_to = cleanString(req.query.to || req.query.p_to);

      const callerClient = createUserClient(req.token);
      const { data, error: rpcError } = await callerClient.rpc('get_leaves', {
        p_office_id,
        p_emp_id,
        p_status: p_status ? p_status.toLowerCase() : null,
        p_from,
        p_to
      });

      if (rpcError) {
        return handleLeaveRpcError(res, rpcError);
      }

      const leaves = Array.isArray(data) ? data : [];
      return res.status(200).json({
        success: true,
        leaves,
        count: leaves.length
      });
    } catch (err) {
      next(err);
    }
  },

  /**
   * POST /api/v1/leaves
   */
  async apply(req, res, next) {
    try {
      const callerClient = createUserClient(req.token);
      const { data, error: rpcError } = await callerClient.rpc('apply_leave', {
        p_leave: req.body
      });

      if (rpcError) {
        return handleLeaveRpcError(res, rpcError);
      }

      await recordAuditLog({
        req,
        action: 'LEAVE_APPLY',
        entity: 'leave',
        entityId: data?.leave_id ?? data?.id ?? req.user?.sub ?? null,
        payload: {
          leave_type: req.body?.leave_type ?? null,
          leave_start_from: req.body?.leave_start_from ?? req.body?.start_date ?? null,
          leave_end_on: req.body?.leave_end_on ?? req.body?.end_date ?? null,
          leave_dates: req.body?.leave_dates ?? null,
          leave_reason: req.body?.leave_reason ?? req.body?.reason ?? null
        }
      });

      return res.status(201).json(data || { success: true });
    } catch (err) {
      next(err);
    }
  },

  /**
   * PATCH /api/v1/leaves/:id/review
   */
  async review(req, res, next) {
    try {
      const p_leave_id = req.params.id;
      const p_decision = req.body.decision;
      const p_reason = cleanString(req.body.reason);

      const callerClient = createUserClient(req.token);
      const { data, error: rpcError } = await callerClient.rpc('review_leave', {
        p_leave_id,
        p_decision,
        p_reason
      });

      if (rpcError) {
        return handleLeaveRpcError(res, rpcError);
      }

      // Supabase DB trigger on public."Leave" enqueues the outbox notification transactionally.
      nudgeOutboxWorker();

      const decisionLower = String(p_decision || '').trim().toLowerCase();
      await recordAuditLog({
        req,
        action: decisionLower === 'approved' ? 'LEAVE_APPROVE' : 'LEAVE_REJECT',
        entity: 'leave',
        entityId: p_leave_id,
        payload: {
          decision: decisionLower,
          reason: p_reason
        }
      });

      return res.status(200).json(data || { success: true });
    } catch (err) {
      next(err);
    }
  },

  /**
   * PATCH /api/v1/leaves/:id/cancel
   */
  async cancel(req, res, next) {
    try {
      const p_leave_id = req.params.id;
      const p_reason = cleanString(req.body?.reason ?? req.body?.p_reason);

      const callerClient = createUserClient(req.token);
      const { data, error: rpcError } = await callerClient.rpc('cancel_leave', {
        p_leave_id,
        p_reason
      });

      if (rpcError) {
        return handleLeaveRpcError(res, rpcError);
      }

      await recordAuditLog({
        req,
        action: 'LEAVE_CANCEL',
        entity: 'leave',
        entityId: p_leave_id,
        payload: {
          leave_id: p_leave_id,
          reason: p_reason
        }
      });

      return res.status(200).json(data || {
        success: true,
        id: p_leave_id,
        leave_status: 'cancelled'
      });
    } catch (err) {
      next(err);
    }
  }
};
