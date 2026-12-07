import { Router } from 'express';
import { employeeController } from '../controllers/employeeController.js';
import { uploadEmployeePhoto } from '../middleware/upload.js';
import {
  validate,
  enrollEmployeeSchema,
  updateEmployeeSchema,
  updateStatusSchema,
  uuidParamSchema,
  setLeaveEntitlementsSchema,
  leaveEntitlementQuerySchema,
  employeeLeaveEntitlementParamsSchema
} from '../middleware/validate.js';

const router = Router();

// GET /api/v1/employees - List employees for Admin Portal
router.get('/', employeeController.list);

// POST /api/v1/employees - Enroll new employee or provision office admin
// uploadEmployeePhoto runs first so multipart/form-data fields & file are parsed before Joi validation
router.post('/', uploadEmployeePhoto, validate(enrollEmployeeSchema), employeeController.enroll);

// PUT /api/v1/employees/:id - Update employee or Admin's own profile (multipart/form-data or JSON)
router.put(
  '/:id',
  uploadEmployeePhoto,
  validate(uuidParamSchema, 'params'),
  validate(updateEmployeeSchema, 'body', { allowEmptyWhenFile: true }),
  employeeController.update
);

// PATCH /api/v1/employees/:id - Partial update alias for employee profile
router.patch(
  '/:id',
  uploadEmployeePhoto,
  validate(uuidParamSchema, 'params'),
  validate(updateEmployeeSchema, 'body', { allowEmptyWhenFile: true }),
  employeeController.update
);

// PATCH /api/v1/employees/:id/status - Activate / Suspend employee ('active' | 'inactive')
router.patch(
  '/:id/status',
  validate(uuidParamSchema, 'params'),
  validate(updateStatusSchema),
  employeeController.updateStatus
);

// Employee Leave Entitlements (SOP Section 5.1: CL / PL / EL monthly & annual setup)
router.get(
  '/:id/leave-entitlements',
  validate(uuidParamSchema, 'params'),
  validate(leaveEntitlementQuerySchema, 'query'),
  employeeController.getLeaveEntitlements
);
router.put(
  '/:id/leave-entitlements',
  validate(uuidParamSchema, 'params'),
  validate(setLeaveEntitlementsSchema),
  employeeController.setLeaveEntitlements
);
router.delete(
  '/:id/leave-entitlements/:entitlementId',
  validate(employeeLeaveEntitlementParamsSchema, 'params'),
  employeeController.deleteLeaveEntitlement
);

export default router;
