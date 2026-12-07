import { Router } from 'express';
import { attendanceController } from '../controllers/attendanceController.js';
import {
  validate,
  uuidParamSchema,
  attendanceCheckInOutSchema,
  attendanceEventSchema,
  attendanceCalendarQuerySchema,
  attendanceSessionsQuerySchema,
  attendanceOverrideSchema,
  overtimeQueueQuerySchema,
  reviewOvertimeSchema,
  setRosterSchema,
  rosterQuerySchema,
  setSpecialDateSchema,
  specialDateQuerySchema,
  markAbsentSchema,
  officeVisitQueueQuerySchema,
  reviewOfficeVisitSchema
} from '../middleware/validate.js';

const router = Router();

// Workforce daily attendance operations (Admin / Employee)
router.post('/check-in', validate(attendanceCheckInOutSchema), attendanceController.checkIn);
router.post('/event', validate(attendanceEventSchema), attendanceController.markEvent);
router.post('/check-out', validate(attendanceCheckInOutSchema), attendanceController.checkOut);

// Attendance sessions list (Super Admin / Admin / Employee via get_attendance_data('Attendance'))
router.get('/sessions', validate(attendanceSessionsQuerySchema, 'query'), attendanceController.listSessions);

// Super Admin Global Attendance Override
router.post('/override', validate(attendanceOverrideSchema), attendanceController.overrideAttendance);
router.put('/override', validate(attendanceOverrideSchema), attendanceController.overrideAttendance);

// Attendance calendar reporting (Super Admin / Admin / Employee for self)
router.get('/calendar', validate(attendanceCalendarQuerySchema, 'query'), attendanceController.getCalendar);
router.get(
  '/calendar/:id',
  validate(uuidParamSchema, 'params'),
  validate(attendanceCalendarQuerySchema, 'query'),
  attendanceController.getCalendar
);

// Overtime review queue & decision (Admin for assigned offices / Super Admin for any)
router.get('/overtime', validate(overtimeQueueQuerySchema, 'query'), attendanceController.getOvertimeQueue);
router.patch(
  '/overtime/:id/review',
  validate(uuidParamSchema, 'params'),
  validate(reviewOvertimeSchema),
  attendanceController.reviewOvertime
);
router.post(
  '/overtime/:id/review',
  validate(uuidParamSchema, 'params'),
  validate(reviewOvertimeSchema),
  attendanceController.reviewOvertime
);

// Employee Roster Duty Schedule (SOP Section 4)
router.get('/rosters', validate(rosterQuerySchema, 'query'), attendanceController.listRosters);
router.post('/rosters', validate(setRosterSchema), attendanceController.setRoster);
router.put('/rosters', validate(setRosterSchema), attendanceController.setRoster);
router.delete('/rosters/:id', validate(uuidParamSchema, 'params'), attendanceController.deleteRoster);

// Programme / Function Special Attendance Dates (SOP Section 4)
router.get('/special-dates', validate(specialDateQuerySchema, 'query'), attendanceController.listSpecialDates);
router.post('/special-dates', validate(setSpecialDateSchema), attendanceController.setSpecialDate);
router.put('/special-dates', validate(setSpecialDateSchema), attendanceController.setSpecialDate);
router.delete('/special-dates/:id', validate(uuidParamSchema, 'params'), attendanceController.deleteSpecialDate);

// Automated / Manual End-of-Day Absent Marker
router.post('/mark-absent', validate(markAbsentSchema), attendanceController.markAbsent);

// Office Visit / Field Work Queue & Review (Admin / Super Admin)
for (const path of ['/office-visits', '/field-work']) {
  router.get(path, validate(officeVisitQueueQuerySchema, 'query'), attendanceController.getOfficeVisitQueue);
  router.patch(
    `${path}/:id/review`,
    validate(uuidParamSchema, 'params'),
    validate(reviewOfficeVisitSchema),
    attendanceController.reviewOfficeVisit
  );
  router.post(
    `${path}/:id/review`,
    validate(uuidParamSchema, 'params'),
    validate(reviewOfficeVisitSchema),
    attendanceController.reviewOfficeVisit
  );
}

export default router;
