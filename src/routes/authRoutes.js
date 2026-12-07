import { Router } from 'express';
import { authController } from '../controllers/authController.js';
import { employeeController } from '../controllers/employeeController.js';
import { uploadEmployeePhoto } from '../middleware/upload.js';
import {
  validate,
  loginSchema,
  registerSchema,
  selfUpdateProfileSchema,
  sendRegistrationOtpSchema,
  resendRegistrationOtpSchema,
  verifyRegistrationOtpSchema,
  forgotPasswordRequestSchema,
  verifyForgotPasswordOtpSchema,
  verifyOtpSchema,
  resetPasswordSchema
} from '../middleware/validate.js';

const router = Router();

// 1. POST /login & POST /logout - validated/protected
router.post('/login', validate(loginSchema), authController.login);
router.post('/logout', authController.logout);

// 2. GET /me & PUT|PATCH /profile|/me - current authenticated user profile (authentication middleware applied in app.js)
router.get('/me', authController.me);
router.put(
  '/profile',
  uploadEmployeePhoto,
  validate(selfUpdateProfileSchema, 'body', { allowEmptyWhenFile: true }),
  employeeController.selfUpdate
);
router.patch(
  '/profile',
  uploadEmployeePhoto,
  validate(selfUpdateProfileSchema, 'body', { allowEmptyWhenFile: true }),
  employeeController.selfUpdate
);
router.put(
  '/me',
  uploadEmployeePhoto,
  validate(selfUpdateProfileSchema, 'body', { allowEmptyWhenFile: true }),
  employeeController.selfUpdate
);
router.patch(
  '/me',
  uploadEmployeePhoto,
  validate(selfUpdateProfileSchema, 'body', { allowEmptyWhenFile: true }),
  employeeController.selfUpdate
);

// 3. POST /register - validated with Joi (authentication middleware applied in app.js)
router.post('/register', validate(registerSchema), authController.register);

// 4. Registration Email OTP endpoints (Nodemailer)
router.post('/register/send-otp', validate(sendRegistrationOtpSchema), authController.sendRegistrationOtp);
router.post('/register/resend-otp', validate(resendRegistrationOtpSchema), authController.resendRegistrationOtp);
router.post('/register/verify-otp', validate(verifyRegistrationOtpSchema), authController.verifyRegistrationOtp);

// 5. Forgot Password & Reset Password OTP endpoints (Nodemailer)
router.post('/forgot-password', validate(forgotPasswordRequestSchema), authController.forgotPassword);
router.post('/forgot-password/send-otp', validate(forgotPasswordRequestSchema), authController.forgotPassword);
router.post('/forgot-password/verify-otp', validate(verifyForgotPasswordOtpSchema), authController.verifyForgotPasswordOtp);
router.post('/forgot-password/reset', validate(resetPasswordSchema), authController.resetPassword);
router.post('/reset-password', validate(resetPasswordSchema), authController.resetPassword);

// 6. Unified OTP verification & Mailer status
router.post('/verify-otp', validate(verifyOtpSchema), authController.verifyOtp);
router.get('/mailer/status', authController.mailerStatus);

export default router;
