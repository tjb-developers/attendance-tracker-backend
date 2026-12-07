import { Router } from 'express';
import { announcementController } from '../controllers/announcementController.js';
import { uploadAnnouncementPdf } from '../middleware/upload.js';
import {
  validate,
  uuidParamSchema,
  announcementQuerySchema,
  createAnnouncementSchema,
  updateAnnouncementSchema
} from '../middleware/validate.js';

const router = Router();

// GET /api/v1/announcements - List announcements visible to authenticated caller
router.get('/', validate(announcementQuerySchema, 'query'), announcementController.list);

// GET /api/v1/announcements/:id - Get single visible announcement
router.get('/:id', validate(uuidParamSchema, 'params'), announcementController.getById);

// POST /api/v1/announcements - Create announcement (multipart/form-data with optional PDF or JSON)
router.post('/', uploadAnnouncementPdf, validate(createAnnouncementSchema), announcementController.create);

// PUT / PATCH /api/v1/announcements/:id - Update announcement (multipart/form-data with optional PDF or JSON)
router.put(
  '/:id',
  uploadAnnouncementPdf,
  validate(uuidParamSchema, 'params'),
  validate(updateAnnouncementSchema, 'body', { allowEmptyWhenFile: true }),
  announcementController.update
);
router.patch(
  '/:id',
  uploadAnnouncementPdf,
  validate(uuidParamSchema, 'params'),
  validate(updateAnnouncementSchema, 'body', { allowEmptyWhenFile: true }),
  announcementController.update
);

// DELETE /api/v1/announcements/:id - Delete announcement (Admin / Super Admin)
router.delete('/:id', validate(uuidParamSchema, 'params'), announcementController.remove);

export default router;
