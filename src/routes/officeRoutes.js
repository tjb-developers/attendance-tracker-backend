import { Router } from 'express';
import { officeController } from '../controllers/officeController.js';
import {
  validate,
  createOfficeSchema,
  updateOfficeSchema,
  breakScheduleQuerySchema,
  uuidParamSchema
} from '../middleware/validate.js';

const router = Router();

// GET /api/v1/offices - List offices (all for Super Admin, assigned_office_ids for Office Admin)
router.get('/', officeController.list);

// GET /api/v1/offices/:id - Get single office details (Super Admin / assigned Office Admin)
router.get('/:id', validate(uuidParamSchema, 'params'), officeController.getById);

// GET /api/v1/offices/:id/break-schedule - Read-only office 60-min break schedule (Super Admin / Admin / Employee of office)
router.get(
  '/:id/break-schedule',
  validate(uuidParamSchema, 'params'),
  validate(breakScheduleQuerySchema, 'query'),
  officeController.getBreakSchedule
);

// POST /api/v1/offices - Register new office (Super Admin only)
router.post('/', validate(createOfficeSchema), officeController.create);

// PUT /api/v1/offices/:id - Edit office details (Super Admin only)
router.put('/:id', validate(uuidParamSchema, 'params'), validate(updateOfficeSchema), officeController.update);

// PUT /api/v1/offices/:id/calibration - Calibrate office geofence & shift policy (Super Admin only)
router.put('/:id/calibration', validate(uuidParamSchema, 'params'), validate(updateOfficeSchema), officeController.update);

export default router;
