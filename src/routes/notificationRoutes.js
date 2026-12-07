import { Router } from 'express';
import { notificationController } from '../controllers/notificationController.js';
import {
  validate,
  registerNotificationTokenSchema,
  listNotificationsQuerySchema,
  listOutboxQuerySchema,
  uuidParamSchema
} from '../middleware/validate.js';

const router = Router();

// POST /api/v1/notifications/register-token - Register / update device FCM token
router.post('/register-token', validate(registerNotificationTokenSchema), notificationController.registerToken);

// GET /api/v1/notifications/outbox - Inspect Supabase NotificationOutbox queue (Admin / Super Admin)
router.get('/outbox', validate(listOutboxQuerySchema, 'query'), notificationController.listOutbox);

// POST /api/v1/notifications/outbox/process - Trigger immediate outbox dispatch batch (Admin / Super Admin)
router.post('/outbox/process', notificationController.processOutbox);

// POST /api/v1/notifications/outbox/retry-failed - Requeue failed outbox rows and dispatch (Admin / Super Admin)
router.post('/outbox/retry-failed', notificationController.retryFailedOutbox);

// GET /api/v1/notifications/stream - Real-time SSE notification stream (Bearer Auth, no Firebase)
router.get('/stream', notificationController.stream);

// GET /api/v1/notifications - List notifications (?type=announcement|roster|leave|office_visit|overtime)
router.get('/', validate(listNotificationsQuerySchema, 'query'), notificationController.list);

// PATCH /api/v1/notifications/:id/read - Mark announcement / notification read
router.patch('/:id/read', validate(uuidParamSchema, 'params'), notificationController.markRead);

export default router;
