import { Router } from 'express';
import authRoutes from './authRoutes.js';
import employeeRoutes from './employeeRoutes.js';
import officeRoutes from './officeRoutes.js';
import adminRoutes from './adminRoutes.js';
import holidayRoutes from './holidayRoutes.js';
import attendanceRoutes from './attendanceRoutes.js';
import reportRoutes from './reportRoutes.js';
import auditLogRoutes from './auditLogRoutes.js';
import announcementRoutes from './announcementRoutes.js';
import leaveRoutes from './leaveRoutes.js';
import officialDutyRoutes from './officialDutyRoutes.js';
import notificationRoutes from './notificationRoutes.js';
import storageRoutes from './storageRoutes.js';

const router = Router();

// Auth routes (login, me, register)
router.use('/auth', authRoutes);

// Employee routes (enroll, list)
router.use('/employees', employeeRoutes);

// Admin Management routes (list, update, status - Super Admin only)
router.use('/admins', adminRoutes);

// Office routes (register office, update, list offices - Admin / Super Admin)
router.use('/offices', officeRoutes);

// Holiday routes (list, declare, edit, delete holidays per office - Authenticated / Admin / Super Admin)
router.use('/holidays', holidayRoutes);

// Attendance & Overtime routes (check-in/out/events, calendar, overtime queue/review)
router.use('/attendance', attendanceRoutes);

// Attendance & Workforce Reports / Analytics routes (Admin / Super Admin)
router.use('/reports', reportRoutes);

// System Audit Logs routes (Super Admin only)
router.use('/audit-logs', auditLogRoutes);

// Announcement routes (CRUD per office - Authenticated / Admin / Super Admin)
router.use('/announcements', announcementRoutes);

// Leave routes (apply, list, review, cancel - Authenticated / Workforce / Admin / Super Admin)
router.use('/leaves', leaveRoutes);

// Official Duties / Field Work Verification routes (Admin / Super Admin)
router.use('/official-duties', officialDutyRoutes);

// Notification & FCM Push Token routes (Authenticated)
router.use('/notifications', notificationRoutes);

// Public Storage proxy routes (Announcement PDFs & Employee Photos via resilient DNS)
router.use('/storage', storageRoutes);

export default router;
