import { notificationService } from '../services/notificationService.js';
import { getFirebaseStatus } from '../config/firebase.js';
import { config } from '../config/env.js';
import { supabaseAdmin } from '../config/supabase.js';
import { notificationBroker } from '../services/notificationBroker.js';
import { runOutboxSweep } from '../jobs/notificationOutboxWorker.js';

function getCallerRole(req) {
  return String(req.user?.user_metadata?.role || req.user?.app_metadata?.role || '').toLowerCase();
}

function getCallerUserId(req) {
  return req.user?.sub ? String(req.user.sub).trim() : null;
}

/**
 * Notification & FCM Push Controller
 * - POST /api/v1/notifications/register-token
 * - GET  /api/v1/notifications (?type=announcement|roster|leave|office_visit|overtime|all)
 * - PATCH /api/v1/notifications/:id/read
 */
export const notificationController = {
  /**
   * POST /api/v1/notifications/register-token
   * Stores/upserts device FCM token per emp_id (and optional office_id).
   */
  async registerToken(req, res, next) {
    try {
      const callerId = getCallerUserId(req);
      const callerRole = getCallerRole(req);
      const requestedEmpId = req.body.emp_id || req.body.employee_id || callerId;

      if (!requestedEmpId) {
        return res.status(400).json({ error: 'emp_id is required' });
      }

      if (callerRole === 'employee' && callerId && requestedEmpId !== callerId) {
        return res.status(403).json({
          error: 'Access Denied: Employees can only register FCM tokens for their own account.'
        });
      }

      const officeId = req.body.office_id && String(req.body.office_id).trim() !== ''
        ? String(req.body.office_id).trim()
        : null;

      const { data, error } = await notificationService.registerDeviceToken({
        fcm_token: req.body.fcm_token || req.body.token,
        platform: req.body.platform || 'android',
        emp_id: requestedEmpId,
        office_id: officeId
      });

      if (error) {
        const msg = error.message || 'Failed to register notification token';
        if (error.code === '23503') {
          return res.status(404).json({ error: 'Referenced employee or office not found' });
        }
        return res.status(400).json({ error: msg });
      }

      return res.status(200).json({
        success: true,
        token: data,
        deliveryMode: config.outbox.deliveryMode,
        firebase: config.outbox.deliveryMode === 'fcm' ? getFirebaseStatus() : { configured: false, mode: 'supabase' }
      });
    } catch (err) {
      next(err);
    }
  },

  /**
   * GET /api/v1/notifications
   * Lists notifications (or enriched announcements when ?type=announcement).
   */
  async list(req, res, next) {
    try {
      const userId = getCallerUserId(req);
      const role = getCallerRole(req) || 'employee';
      const type = req.query.type || null;
      const officeId = req.query.office_id ? String(req.query.office_id).trim() : null;
      const unreadOnly = Boolean(req.query.unread_only);
      const limit = Number(req.query.limit || 50);

      const { data, error } = await notificationService.listNotifications({
        callerToken: req.token,
        userId,
        role,
        type,
        officeId,
        unreadOnly,
        limit
      });

      if (error) {
        const msg = error.message || 'Failed to fetch notifications';
        if (error.code === '28000' || msg.includes('Authentication required')) {
          return res.status(401).json({ error: 'Authentication required' });
        }
        if (error.code === '42501' || msg.includes('denied') || msg.includes('Active')) {
          return res.status(403).json({ error: msg });
        }
        return res.status(400).json({ error: msg });
      }

      const notifications = Array.isArray(data) ? data : [];
      return res.status(200).json({
        success: true,
        notifications,
        data: notifications,
        count: notifications.length
      });
    } catch (err) {
      next(err);
    }
  },

  /**
   * PATCH /api/v1/notifications/:id/read
   * Marks an announcement or notification ID as read for the authenticated caller.
   */
  async markRead(req, res, next) {
    try {
      const userId = getCallerUserId(req);
      if (!userId) {
        return res.status(401).json({ error: 'Authentication required' });
      }

      const { error } = await notificationService.markRead({
        userId,
        notificationIds: [req.params.id]
      });

      if (error) {
        return res.status(400).json({ error: error.message || 'Failed to mark notification as read' });
      }

      return res.status(200).json({
        success: true,
        id: req.params.id,
        is_read: true
      });
    } catch (err) {
      next(err);
    }
  },

  /**
   * GET /api/v1/notifications/outbox
   * Lists NotificationOutbox entries for Admin / Super Admin inspection.
   */
  async listOutbox(req, res, next) {
    try {
      const status = req.query.status || null;
      const type = req.query.type || null;
      const limit = Number(req.query.limit || 50);

      const { data, error } = await notificationService.listOutboxEntries({
        status,
        type,
        limit
      });

      if (error) {
        return res.status(400).json({ error: error.message || 'Failed to fetch outbox entries' });
      }

      return res.status(200).json({
        success: true,
        outbox: data,
        count: data.length,
        deliveryMode: config.outbox.deliveryMode,
        firebase: config.outbox.deliveryMode === 'fcm' ? getFirebaseStatus() : { configured: false, mode: 'supabase' }
      });
    } catch (err) {
      next(err);
    }
  },

  /**
   * POST /api/v1/notifications/outbox/process
   * Triggers an immediate Supabase NotificationOutbox batch dispatch (Admin / Super Admin).
   */
  async processOutbox(req, res, next) {
    try {
      const result = await runOutboxSweep({ source: 'manual-api' });
      return res.status(200).json({
        success: true,
        ...result
      });
    } catch (err) {
      next(err);
    }
  },

  /**
   * GET /api/v1/notifications/stream
   * Real-time Server-Sent Events (SSE) push stream powered by Supabase NotificationOutbox (no Firebase required).
   */
  async stream(req, res) {
    const userId = getCallerUserId(req);
    const role = getCallerRole(req) || 'employee';
    if (!userId) {
      return res.status(401).json({ error: 'Authentication required' });
    }

    let officeId = req.user?.user_metadata?.office_id || null;
    if (!officeId) {
      try {
        const { data: userRow } = await supabaseAdmin
          .from('User')
          .select('office_id')
          .eq('user_Id', userId)
          .maybeSingle();
        officeId = userRow?.office_id || null;
      } catch {
        // Ignore lookup error
      }
    }

    const isServerless = Boolean(process.env.NETLIFY || process.env.AWS_LAMBDA_FUNCTION_NAME);
    if (!isServerless) {
      if (typeof req.socket?.setTimeout === 'function') req.setTimeout(0);
      if (typeof res.socket?.setTimeout === 'function') res.setTimeout(0);
      if (typeof req.socket?.setKeepAlive === 'function') req.socket.setKeepAlive(true, 15000);
      if (typeof res.socket?.setNoDelay === 'function') res.socket.setNoDelay(true);
    }

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    res.write(
      `retry: 5000\nevent: connected\ndata: ${JSON.stringify({
        success: true,
        mode: config.outbox.deliveryMode,
        userId,
        officeId,
        timestamp: new Date().toISOString()
      })}\n\n`
    );

    const rawSince = req.query?.since ? String(req.query.since).trim() : '';
    const sinceMs = rawSince ? Date.parse(rawSince) : NaN;
    if (!Number.isNaN(sinceMs) && !res.writableEnded) {
      try {
        const { data: missed } = await notificationService.listNotifications({
          callerToken: req.token,
          userId,
          role,
          officeId,
          unreadOnly: true,
          limit: 50
        });
        const replay = (Array.isArray(missed) ? missed : [])
          .filter((item) => {
            const ts = Date.parse(item.created_at || '');
            return !Number.isNaN(ts) && ts > sinceMs;
          })
          .sort((a, b) => Date.parse(a.created_at || '') - Date.parse(b.created_at || ''));
        for (const item of replay) {
          if (res.writableEnded) break;
          res.write(`event: notification\ndata: ${JSON.stringify(item)}\n\n`);
        }
      } catch {
        // Ignore replay lookup failure; keep live stream open
      }
    }

    // Classic Netlify Functions buffer responses until res.end(); close cleanly so EventSource auto-reconnects
    if (isServerless) {
      if (!res.writableEnded) {
        res.end();
      }
      return;
    }

    const unsubscribe = notificationBroker.subscribe({
      res,
      userId,
      role,
      officeId
    });

    req.on('close', () => {
      unsubscribe();
      if (!res.writableEnded) {
        res.end();
      }
    });
  },

  /**
   * POST /api/v1/notifications/outbox/retry-failed
   * Resets failed NotificationOutbox entries back to pending and runs an immediate sweep.
   */
  async retryFailedOutbox(req, res, next) {
    try {
      const { resetCount, error } = await notificationService.retryFailedOutbox();
      if (error) {
        return res.status(400).json({ error: error.message || 'Failed to requeue outbox entries' });
      }
      const sweep = await runOutboxSweep({ source: 'retry-failed-api' });
      return res.status(200).json({
        success: true,
        resetCount,
        ...sweep
      });
    } catch (err) {
      next(err);
    }
  }
};
