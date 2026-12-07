import { createUserClient } from '../config/supabase.js';
import { listAuditLogs } from '../services/auditService.js';

export const auditLogController = {
  /**
   * GET /api/v1/audit-logs
   * Strictly restricted to active Super Admins.
   */
  async list(req, res, next) {
    try {
      const callerClient = createUserClient(req.token);
      const { data: callerProfile, error: profileErr } = await callerClient.rpc('get_login_profile');

      if (profileErr) {
        const msg = profileErr.message || '';
        if (
          msg.includes('Authentication required') ||
          msg.includes('JWT') ||
          msg.includes('JWS') ||
          profileErr.code === 'PGRST301' ||
          profileErr.code === '28000'
        ) {
          return res.status(401).json({ error: 'Authentication required' });
        }
        return res.status(403).json({ error: msg || 'Not authorized' });
      }

      if (!callerProfile || callerProfile.role !== 'super_admin') {
        return res.status(403).json({
          error: 'Access Denied: Only active Super Admins are authorized to access system audit logs.'
        });
      }

      const { logs, error } = await listAuditLogs({
        action: req.query.action,
        entity: req.query.entity,
        limit: req.query.limit
      });

      if (error) {
        const msg = error.message || '';
        if (error.code === '42P01' || error.code === 'PGRST205' || msg.includes('Could not find the table')) {
          return res.status(503).json({
            error: 'Audit logs table (public.audit_logs) is not installed yet. Run sql/audit_logs.sql in Supabase SQL Editor.'
          });
        }
        return res.status(400).json({ error: msg || 'Failed to fetch system audit logs' });
      }

      return res.status(200).json({
        success: true,
        logs,
        audit_logs: logs,
        count: logs.length
      });
    } catch (err) {
      next(err);
    }
  }
};
