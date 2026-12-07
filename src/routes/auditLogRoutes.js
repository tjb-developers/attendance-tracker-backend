import { Router } from 'express';
import { auditLogController } from '../controllers/auditLogController.js';
import { validate, auditLogsQuerySchema } from '../middleware/validate.js';

const router = Router();

// GET /api/v1/audit-logs - Immutable system audit logs (Super Admin only)
router.get('/', validate(auditLogsQuerySchema, 'query'), auditLogController.list);

export default router;
