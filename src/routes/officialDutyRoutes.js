import { Router } from 'express';
import { attendanceController } from '../controllers/attendanceController.js';
import {
  validate,
  uuidParamSchema,
  officeVisitQueueQuerySchema,
  approveOfficialDutySchema,
  rejectOfficialDutySchema
} from '../middleware/validate.js';

const router = Router();

// GET /api/v1/official-duties - Frontend-compatible alias for get_office_visit_queue
router.get('/', validate(officeVisitQueueQuerySchema, 'query'), attendanceController.getOfficeVisitQueue);

// POST /api/v1/official-duties/:id/approve - Frontend-compatible alias for approving office visit
router.post(
  '/:id/approve',
  validate(uuidParamSchema, 'params'),
  validate(approveOfficialDutySchema),
  attendanceController.approveOfficialDuty
);

// POST /api/v1/official-duties/:id/reject - Frontend-compatible alias for rejecting office visit
router.post(
  '/:id/reject',
  validate(uuidParamSchema, 'params'),
  validate(rejectOfficialDutySchema),
  attendanceController.rejectOfficialDuty
);

export default router;
