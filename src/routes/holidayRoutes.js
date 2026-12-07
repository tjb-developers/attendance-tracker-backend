import { Router } from 'express';
import { holidayController } from '../controllers/holidayController.js';
import {
  validate,
  createHolidaySchema,
  updateHolidaySchema,
  holidayQuerySchema,
  uuidParamSchema
} from '../middleware/validate.js';

const router = Router();

// GET /api/v1/holidays - List holidays visible to the authenticated user
router.get('/', validate(holidayQuerySchema, 'query'), holidayController.list);

// POST /api/v1/holidays - Declare a holiday for one or more offices (Admin / Super Admin)
router.post('/', validate(createHolidaySchema), holidayController.create);

// PUT / PATCH /api/v1/holidays/:id - Edit an existing holiday & its office assignments (Admin / Super Admin)
router.put('/:id', validate(uuidParamSchema, 'params'), validate(updateHolidaySchema), holidayController.update);
router.patch('/:id', validate(uuidParamSchema, 'params'), validate(updateHolidaySchema), holidayController.update);

// DELETE /api/v1/holidays/:id - Delete an existing holiday & its office mappings (Admin / Super Admin)
router.delete('/:id', validate(uuidParamSchema, 'params'), holidayController.remove);

export default router;
