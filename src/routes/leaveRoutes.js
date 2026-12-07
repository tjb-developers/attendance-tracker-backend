import { Router } from 'express';
import { leaveController } from '../controllers/leaveController.js';
import {
  validate,
  applyLeaveSchema,
  leaveQuerySchema,
  reviewLeaveSchema,
  cancelLeaveSchema,
  uuidParamSchema
} from '../middleware/validate.js';

const router = Router();

// GET /api/v1/leaves - Fetch leave applications (role & office scoped in DB RPC)
router.get('/', validate(leaveQuerySchema, 'query'), leaveController.list);

// POST /api/v1/leaves - Apply for leave (CL / PL / EL)
router.post('/', validate(applyLeaveSchema), leaveController.apply);

// PATCH /api/v1/leaves/:id/review - Approve or reject pending leave request (Admin / Super Admin)
router.patch(
  '/:id/review',
  validate(uuidParamSchema, 'params'),
  validate(reviewLeaveSchema),
  leaveController.review
);

// PATCH /api/v1/leaves/:id/cancel - Cancel pending or upcoming approved leave request
router.patch(
  '/:id/cancel',
  validate(uuidParamSchema, 'params'),
  validate(cancelLeaveSchema),
  leaveController.cancel
);

export default router;
