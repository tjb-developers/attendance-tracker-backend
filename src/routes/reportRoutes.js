import { Router } from 'express';
import { reportController } from '../controllers/reportController.js';
import { validate, attendanceReportQuerySchema } from '../middleware/validate.js';

const router = Router();

// GET /api/v1/reports/attendance - Aggregated per-employee attendance report (Admin / Super Admin)
router.get('/attendance', validate(attendanceReportQuerySchema, 'query'), reportController.getAttendanceReport);

export default router;
