import { Router } from 'express';
import { adminController } from '../controllers/adminController.js';
import { uploadEmployeePhoto } from '../middleware/upload.js';
import {
  validate,
  uuidParamSchema,
  updateAdminSchema,
  updateAdminStatusSchema
} from '../middleware/validate.js';

const router = Router();

// GET /api/v1/admins - List all Office Admins (Super Admin only)
router.get('/', adminController.list);

// PUT /api/v1/admins/:id - Update Admin details, optional photo & multi-office assignments (Super Admin only)
router.put(
  '/:id',
  uploadEmployeePhoto,
  validate(uuidParamSchema, 'params'),
  validate(updateAdminSchema, 'body', { allowEmptyWhenFile: true }),
  adminController.update
);

// PATCH /api/v1/admins/:id/status - Activate / Suspend Admin account (Super Admin only)
router.patch('/:id/status', validate(uuidParamSchema, 'params'), validate(updateAdminStatusSchema), adminController.updateStatus);

export default router;
