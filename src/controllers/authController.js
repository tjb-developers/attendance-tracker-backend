import { supabaseAdmin, createAuthClient, createUserClient } from '../config/supabase.js';
import { config } from '../config/env.js';
import { getMailerStatus } from '../services/mailerService.js';
import { recordAuditLog } from '../services/auditService.js';
import {
  otpService,
  findUserAccountByEmail,
  consumeOtpRecord,
  normalizeEmail
} from '../services/otpService.js';

/**
 * Invokes `get_login_profile()` RPC using the user's Supabase JWT token.
 * Sends the appropriate HTTP error response and returns null on failure.
 */
async function fetchLoginProfile(res, accessToken) {
  const userClient = createUserClient(accessToken);
  const { data: profile, error: rpcError } = await userClient.rpc('get_login_profile');

  if (rpcError) {
    const msg = rpcError.message || '';
    if (
      msg.includes('Authentication required') ||
      msg.includes('JWT') ||
      msg.includes('JWS') ||
      rpcError.code === 'PGRST301' ||
      rpcError.code === '28000'
    ) {
      res.status(401).json({ error: 'Authentication required or session expired' });
      return null;
    }
    if (msg.includes('inactive or not provisioned') || rpcError.code === '42501') {
      res.status(403).json({
        error: 'Account is inactive or not provisioned'
      });
      return null;
    }
    res.status(400).json({ error: msg });
    return null;
  }

  if (!profile) return null;

  const userId = profile.user_id || profile.id || null;
  const empId = profile.employee_id || profile.emp_id || null;
  const fullName = profile.full_name || profile.emp_name || profile.name || null;
  const email = profile.email || profile.emp_email || null;
  const officeId = profile.office_id || profile.emp_official_id || null;
  const assignedOfficesIds = Array.isArray(profile.assigned_office_ids)
    ? profile.assigned_office_ids
    : (officeId ? [officeId] : []);
  const assignedOffices = Array.isArray(profile.assigned_offices)
    ? profile.assigned_offices.map(o => ({
        id: o.id || o.office_id,
        office_id: o.office_id || o.id,
        office_code: o.office_code ?? null,
        office_name: o.office_name ?? null
      }))
    : (officeId && (profile.assigned_office_code || profile.assigned_office_name)
      ? [{
          id: officeId,
          office_id: officeId,
          office_code: profile.assigned_office_code ?? null,
          office_name: profile.assigned_office_name ?? null
        }]
      : []);

  const addressParts = [
    profile.emp_locality,
    profile.emp_city,
    profile.emp_state,
    profile.emp_pin
  ].filter((part) => part !== undefined && part !== null && String(part).trim() !== '');

  return {
    ...profile,
    id: userId,
    user_id: userId,
    employee_id: empId,
    emp_id: empId,
    name: fullName,
    full_name: fullName,
    emp_name: fullName,
    email,
    emp_email: email,
    office_id: officeId,
    emp_official_id: officeId,
    assigned_office_ids: assignedOfficesIds,
    assigned_offices: assignedOffices,
    assigned_office_name: profile.assigned_office_name ?? null,
    assigned_office_code: profile.assigned_office_code ?? null,
    emp_photo_url: profile.emp_photo_url ?? null,
    photo_url: profile.emp_photo_url ?? null,
    emp_phone: profile.emp_phone ?? null,
    mobile_number: profile.emp_phone ?? null,
    emp_locality: profile.emp_locality ?? null,
    emp_city: profile.emp_city ?? null,
    emp_state: profile.emp_state ?? null,
    emp_pin: profile.emp_pin ?? null,
    residential_address: addressParts.length > 0 ? addressParts.join(', ') : (profile.emp_locality ?? null),
    emp_DOB: profile.emp_DOB ?? null,
    date_of_birth: profile.emp_DOB ?? null,
    emp_DOJ: profile.emp_DOJ ?? null,
    employee_code: profile.employee_code ?? null,
    emp_desig: profile.emp_desig ?? null,
    designation: profile.emp_desig ?? profile.designation ?? null
  };
}

export async function handleUnverifiedLogin({
  req,
  res,
  email,
  findAccount = findUserAccountByEmail,
  issueOtp = otpService.issueAndSendOtp.bind(otpService),
  auditLog = recordAuditLog
}) {
  const normalizedEmail = normalizeEmail(email);
  const existing = await findAccount(normalizedEmail).catch(() => null);

  if (existing && (existing.user_status === 'inactive' || existing.user_status === 'suspended')) {
    return res.status(403).json({
      error: 'Account is inactive or suspended'
    });
  }

  const otpRes = await issueOtp({
    email: normalizedEmail,
    purpose: 'registration',
    role: existing?.user_role || 'employee',
    userId: existing?.user_id || null,
    officeId: existing?.office_id || null,
    officeName: existing?.office_name || '',
    recipientName: existing?.emp_name || '',
    enforceCooldown: true
  });

  if (otpRes?.sent) {
    await auditLog({
      req,
      actor: {
        id: existing?.user_id || normalizedEmail,
        name: existing?.emp_name || null,
        email: normalizedEmail
      },
      action: 'REGISTRATION_OTP_SEND',
      entity: 'auth',
      entityId: existing?.user_id || normalizedEmail,
      payload: {
        email: normalizedEmail,
        role: existing?.user_role || 'employee',
        trigger: 'login_unverified',
        queued: false
      }
    });

    return res.status(403).json({
      error: 'Email verification required. Please enter the OTP sent to your email.',
      code: 'EMAIL_NOT_VERIFIED',
      requires_otp_verification: true,
      email: normalizedEmail,
      otp_sent: true,
      otp_queued: false,
      otp_expires_at: otpRes.expiresAt || null
    });
  }

  if (otpRes?.status === 429) {
    return res.status(403).json({
      error: `Email verification required. An OTP was already sent to your email. Please check your inbox or wait ${otpRes.retryAfterSeconds}s to resend.`,
      code: 'EMAIL_NOT_VERIFIED',
      requires_otp_verification: true,
      email: normalizedEmail,
      otp_sent: false,
      otp_queued: false,
      cooldown_active: true,
      retry_after_seconds: otpRes.retryAfterSeconds
    });
  }

  if (otpRes?.queued) {
    await auditLog({
      req,
      actor: {
        id: existing?.user_id || normalizedEmail,
        name: existing?.emp_name || null,
        email: normalizedEmail
      },
      action: 'REGISTRATION_OTP_SEND',
      entity: 'auth',
      entityId: existing?.user_id || normalizedEmail,
      payload: {
        email: normalizedEmail,
        role: existing?.user_role || 'employee',
        trigger: 'login_unverified',
        queued: true
      }
    });

    return res.status(403).json({
      error: 'Email verification required. Your verification OTP is queued for delivery.',
      code: 'EMAIL_NOT_VERIFIED',
      requires_otp_verification: true,
      email: normalizedEmail,
      otp_sent: false,
      otp_queued: true,
      outbox_id: otpRes.outboxId || null,
      otp_expires_at: otpRes.expiresAt || null
    });
  }

  return res.status(403).json({
    error: 'Email verification required. Please use Resend OTP to receive your verification code.',
    code: 'EMAIL_NOT_VERIFIED',
    requires_otp_verification: true,
    email: normalizedEmail,
    otp_sent: false,
    otp_queued: false,
    ...(otpRes?.error ? { otp_error: otpRes.error } : {})
  });
}

/**
 * Auth Controller
 * Directly calls Supabase Auth and PostgreSQL RPC functions:
 * 1. get_login_profile()
 * 2. register_user_profile(p_auth_user_id, p_emp_name, p_emp_email, p_role, p_emp_phone)
 */
export const authController = {
  /**
   * POST /api/v1/auth/login
   * Validates credentials against Supabase Auth, then invokes `get_login_profile()` RPC.
   */
  async login(req, res, next) {
    try {
      const { email, password } = req.body;
      const normalizedEmail = normalizeEmail(email);

      // 1. Authenticate with Supabase Auth using an isolated client so supabaseAdmin is never mutated
      const authClient = createAuthClient();
      const { data: authData, error: authError } = await authClient.auth.signInWithPassword({
        email: normalizedEmail,
        password
      });

      if (authError || !authData?.session) {
        const errMsg = authError?.message || 'No session returned';
        console.error(`[Auth] Login failed for ${email}:`, errMsg);

        if (errMsg.toLowerCase().includes('email not confirmed')) {
          return handleUnverifiedLogin({ req, res, email: normalizedEmail });
        }

        return res.status(401).json({
          error: errMsg === 'Invalid login credentials' ? 'Invalid email or password' : (authError?.message || 'Invalid email or password')
        });
      }

      const accessToken = authData.session.access_token;

      // 2. Call PostgreSQL RPC function `get_login_profile()` using user's access token
      const profile = await fetchLoginProfile(res, accessToken);
      if (!profile) return;

      await recordAuditLog({
        req,
        actor: profile,
        action: 'LOGIN',
        entity: 'auth',
        entityId: profile.id,
        payload: {
          role: profile.role,
          office_id: profile.office_id ?? null
        }
      });

      // 3. Return session token and user profile
      return res.status(200).json({
        success: true,
        token: accessToken,
        user: profile
      });
    } catch (err) {
      next(err);
    }
  },

  /**
   * POST /api/v1/auth/logout
   * Protected endpoint: logs audit event and invalidates caller session if requested.
   */
  async logout(req, res, next) {
    try {
      const role = req.user?.user_metadata?.role || req.user?.app_metadata?.role || null;
      await recordAuditLog({
        req,
        action: 'LOGOUT',
        entity: 'auth',
        entityId: req.user?.sub || req.user?.user_id || req.user?.id || null,
        payload: { role }
      });

      return res.status(200).json({
        success: true,
        message: 'Logged out successfully'
      });
    } catch (err) {
      next(err);
    }
  },

  /**
   * GET /api/v1/auth/me
   * Protected endpoint: uses req.token to invoke `get_login_profile()` RPC
   * so the web app preserves session state across page refreshes.
   */
  async me(req, res, next) {
    try {
      const profile = await fetchLoginProfile(res, req.token);
      if (!profile) return;

      return res.status(200).json({
        success: true,
        user: profile
      });
    } catch (err) {
      next(err);
    }
  },

  /**
   * POST /api/v1/auth/register
   * Authenticated endpoint: calls `register_user_profile(...)` RPC directly.
   * Only active admins / super_admins can invoke this.
   */
  async register(req, res, next) {
    let createdAuthUserId = null;
    try {
      const { emp_name, email, password, auth_user_id, role, emp_phone, otp, verification_token, otp_token } = req.body;
      const normalizedEmail = normalizeEmail(email);
      const targetRole = role || 'employee';
      const preToken = verification_token || otp_token || null;
      const hasPreVerification = Boolean(otp || preToken);

      let verifiedPreCred = null;
      if (hasPreVerification) {
        verifiedPreCred = await otpService.verifyPreRegistrationCredential({
          email: normalizedEmail,
          otp,
          verificationToken: preToken
        });
        if (!verifiedPreCred.valid) {
          return res.status(verifiedPreCred.status || 400).json({ error: verifiedPreCred.error });
        }
      }

      const requireOtpPostRegister = config.otp.requireEmailVerificationOnRegister && !hasPreVerification;
      let targetAuthUserId = auth_user_id;

      // 1. If auth_user_id is not provided, create user in Supabase Auth first
      if (!targetAuthUserId && password) {
        // Try admin creation using dedicated supabaseAdmin client
        const { data: createdUser, error: createError } = await supabaseAdmin.auth.admin.createUser({
          email: normalizedEmail,
          password,
          email_confirm: !requireOtpPostRegister
        });

        if (createError) {
          // If admin creation fails (e.g. anon key used), try isolated signUp client
          const authClient = createAuthClient();
          const { data: signUpData, error: signUpError } = await authClient.auth.signUp({
            email: normalizedEmail,
            password
          });

          if (signUpError || !signUpData?.user) {
            return res.status(400).json({
              error: signUpError?.message || createError.message || 'Failed to create auth user'
            });
          }
          targetAuthUserId = signUpData.user.id;
        } else {
          targetAuthUserId = createdUser.user.id;
          createdAuthUserId = createdUser.user.id;
        }
      }

      if (!targetAuthUserId) {
        return res.status(400).json({
          error: 'Unable to determine Auth User ID for registration.'
        });
      }

      // 2. Call PostgreSQL RPC `register_user_profile(...)` using the caller's JWT token
      // The RPC checks: v_actor_id := auth.uid() and verifies caller is active admin/super_admin
      const callerClient = createUserClient(req.token);
      const { data: regResult, error: rpcError } = await callerClient.rpc('register_user_profile', {
        p_auth_user_id: targetAuthUserId,
        p_emp_name: emp_name.trim(),
        p_emp_email: normalizedEmail,
        p_role: targetRole,
        p_emp_phone: emp_phone ? emp_phone.trim() : null
      });

      if (rpcError) {
        if (createdAuthUserId) {
          await supabaseAdmin.auth.admin.deleteUser(createdAuthUserId).catch(() => {});
        }
        const msg = rpcError.message || '';
        if (msg.includes('Authentication required')) {
          return res.status(401).json({ error: 'Authentication required' });
        }
        if (msg.includes('Not authorized') || msg.includes('Only super_admin')) {
          return res.status(403).json({ error: msg });
        }
        if (msg.includes('already exists')) {
          return res.status(409).json({ error: 'User profile already exists' });
        }
        return res.status(400).json({ error: msg });
      }

      if (verifiedPreCred?.otpId) {
        await consumeOtpRecord(verifiedPreCred.otpId);
      }

      let otpPayload = {
        otp_required: false,
        email_verified: true
      };

      if (requireOtpPostRegister) {
        const otpRes = await otpService.issueAndSendOtp({
          email: normalizedEmail,
          purpose: 'registration',
          role: targetRole,
          userId: targetAuthUserId,
          officeId: regResult?.office_id || req.body.office_id || null,
          officeName: req.body.office_name || '',
          recipientName: emp_name.trim(),
          enforceCooldown: false
        });
        otpPayload = {
          otp_required: true,
          email_verified: false,
          otp_sent: otpRes.sent,
          otp_queued: Boolean(otpRes.queued),
          otp_expires_at: otpRes.expiresAt || null,
          ...(otpRes.error ? { otp_error: otpRes.error } : {})
        };
      }

      await recordAuditLog({
        req,
        action: 'USER_REGISTER',
        entity: 'auth',
        entityId: targetAuthUserId || regResult?.user_id || normalizedEmail,
        payload: {
          email: normalizedEmail,
          emp_name: emp_name.trim(),
          role: targetRole,
          otp_required: otpPayload.otp_required
        }
      });

      return res.status(201).json({
        success: true,
        user: regResult,
        ...otpPayload
      });
    } catch (err) {
      if (createdAuthUserId) {
        await supabaseAdmin.auth.admin.deleteUser(createdAuthUserId).catch(() => {});
      }
      next(err);
    }
  },

  /**
   * POST /api/v1/auth/register/send-otp (Admin / Super Admin)
   * Sends a 6-digit registration OTP to an Admin or Employee email before or after account creation.
   */
  async sendRegistrationOtp(req, res, next) {
    try {
      const email = normalizeEmail(req.body.email);
      const recipientName = (req.body.emp_name || req.body.full_name || '').trim();
      const role = req.body.role || 'employee';
      const officeId = req.body.office_id || null;
      const officeName = (req.body.office_name || '').trim();

      const existing = await findUserAccountByEmail(email);
      if (existing?.email_confirmed) {
        return res.status(409).json({
          error: 'An active verified account with this email already exists.'
        });
      }

      const otpRes = await otpService.issueAndSendOtp({
        email,
        purpose: 'registration',
        role: existing?.user_role || role,
        userId: existing?.user_id || null,
        officeId: existing?.office_id || officeId,
        officeName: existing?.office_name || officeName,
        recipientName: existing?.emp_name || recipientName,
        enforceCooldown: true
      });

      if (!otpRes.sent) {
        if (otpRes.queued) {
          await recordAuditLog({
            req,
            action: 'REGISTRATION_OTP_SEND',
            entity: 'auth',
            entityId: existing?.user_id || email,
            payload: { email, role: existing?.user_role || role, queued: true }
          });
          return res.status(202).json({
            success: true,
            sent: false,
            queued: true,
            outbox_id: otpRes.outboxId,
            message: 'Temporary email/network delay. Registration OTP is queued in Supabase Outbox for automatic retry.',
            email,
            expires_at: otpRes.expiresAt
          });
        }
        return res.status(otpRes.status || 500).json({ error: otpRes.error || 'Failed to send registration OTP' });
      }

      await recordAuditLog({
        req,
        action: 'REGISTRATION_OTP_SEND',
        entity: 'auth',
        entityId: existing?.user_id || email,
        payload: { email, role: existing?.user_role || role, queued: false }
      });

      return res.status(200).json({
        success: true,
        message: 'Registration verification OTP sent to email.',
        email,
        expires_at: otpRes.expiresAt
      });
    } catch (err) {
      next(err);
    }
  },

  /**
   * POST /api/v1/auth/register/resend-otp (Public + Rate Limited)
   * Resends registration verification OTP for an existing unconfirmed account.
   */
  async resendRegistrationOtp(req, res, next) {
    try {
      const email = normalizeEmail(req.body.email);
      const existing = await findUserAccountByEmail(email);

      if (!existing || existing.email_confirmed || existing.user_status === 'inactive' || existing.user_status === 'suspended') {
        return res.status(200).json({
          success: true,
          message: 'If an unverified account exists for this email, a verification OTP has been sent.'
        });
      }

      const otpRes = await otpService.issueAndSendOtp({
        email,
        purpose: 'registration',
        role: existing.user_role,
        userId: existing.user_id,
        officeId: existing.office_id || null,
        officeName: existing.office_name || '',
        recipientName: existing.emp_name || '',
        enforceCooldown: true
      });

      if (!otpRes.sent) {
        if (otpRes.queued) {
          await recordAuditLog({
            req,
            actor: { id: existing.user_id, name: existing.emp_name || null, email },
            action: 'REGISTRATION_OTP_SEND',
            entity: 'auth',
            entityId: existing.user_id,
            payload: { email, role: existing.user_role, resend: true, queued: true }
          });
          return res.status(202).json({
            success: true,
            sent: false,
            queued: true,
            outbox_id: otpRes.outboxId,
            message: 'Temporary email/network delay. Verification OTP is queued in Supabase Outbox for automatic retry.',
            email,
            expires_at: otpRes.expiresAt
          });
        }
        return res.status(otpRes.status || 500).json({ error: otpRes.error || 'Failed to send verification OTP' });
      }

      await recordAuditLog({
        req,
        actor: { id: existing.user_id, name: existing.emp_name || null, email },
        action: 'REGISTRATION_OTP_SEND',
        entity: 'auth',
        entityId: existing.user_id,
        payload: { email, role: existing.user_role, resend: true, queued: false }
      });

      return res.status(200).json({
        success: true,
        message: 'Verification OTP sent to email.',
        email,
        expires_at: otpRes.expiresAt
      });
    } catch (err) {
      next(err);
    }
  },

  /**
   * POST /api/v1/auth/register/verify-otp (Public + Rate Limited)
   * Verifies registration OTP for Admin/Employee and confirms their Supabase Auth email.
   */
  async verifyRegistrationOtp(req, res, next) {
    try {
      const { email, otp } = req.body;
      const result = await otpService.verifyRegistrationOtp({ email, otp });
      if (!result.valid) {
        return res.status(result.status || 400).json({ error: result.error });
      }

      const verifiedAcc = await findUserAccountByEmail(result.email).catch(() => null);
      await recordAuditLog({
        req,
        actor: {
          id: result.userId || verifiedAcc?.user_id || null,
          name: verifiedAcc?.emp_name || null,
          email: result.email
        },
        action: 'OTP_VERIFY',
        entity: 'auth',
        entityId: result.userId || verifiedAcc?.user_id || result.email,
        payload: {
          purpose: 'registration',
          email: result.email,
          email_confirmed: result.emailConfirmed
        }
      });

      return res.status(200).json({
        success: true,
        verified: true,
        purpose: 'registration',
        email: result.email,
        email_confirmed: result.emailConfirmed,
        user_id: result.userId,
        ...(result.verificationToken ? { verification_token: result.verificationToken } : {}),
        message: result.emailConfirmed
          ? 'Email verified successfully. You may now log in.'
          : 'Email OTP verified. Submit verification_token during registration to complete setup.'
      });
    } catch (err) {
      next(err);
    }
  },

  /**
   * POST /api/v1/auth/forgot-password (Public + Rate Limited)
   * Sends a 6-digit password reset OTP via Nodemailer to any active Admin, Employee, or Super Admin.
   */
  async forgotPassword(req, res, next) {
    try {
      const email = normalizeEmail(req.body.email);
      const account = await findUserAccountByEmail(email);

      if (!account || account.user_status === 'inactive') {
        return res.status(200).json({
          success: true,
          message: 'If an active account exists for this email, a password reset OTP has been sent.'
        });
      }

      const otpRes = await otpService.issueAndSendOtp({
        email,
        purpose: 'forgot_password',
        role: account.user_role,
        userId: account.user_id,
        officeId: account.office_id || null,
        officeName: account.office_name || '',
        recipientName: account.emp_name || '',
        enforceCooldown: true
      });

      if (!otpRes.sent) {
        if (otpRes.queued) {
          await recordAuditLog({
            req,
            actor: { id: account.user_id, name: account.emp_name || null, email },
            action: 'FORGOT_PASSWORD_OTP_SEND',
            entity: 'auth',
            entityId: account.user_id,
            payload: { email, role: account.user_role, queued: true }
          });
          return res.status(202).json({
            success: true,
            sent: false,
            queued: true,
            outbox_id: otpRes.outboxId,
            message: 'Temporary email/network delay. Password reset OTP is queued in Supabase Outbox for automatic retry.',
            expires_at: otpRes.expiresAt
          });
        }
        return res.status(otpRes.status || 500).json({
          error: otpRes.error || 'Failed to send password reset OTP'
        });
      }

      await recordAuditLog({
        req,
        actor: { id: account.user_id, name: account.emp_name || null, email },
        action: 'FORGOT_PASSWORD_OTP_SEND',
        entity: 'auth',
        entityId: account.user_id,
        payload: { email, role: account.user_role, queued: false }
      });

      return res.status(200).json({
        success: true,
        message: 'If an active account exists for this email, a password reset OTP has been sent.',
        expires_at: otpRes.expiresAt
      });
    } catch (err) {
      next(err);
    }
  },

  /**
   * POST /api/v1/auth/forgot-password/verify-otp (Public + Rate Limited)
   * Verifies forgot-password OTP and issues a short-lived `reset_token`.
   */
  async verifyForgotPasswordOtp(req, res, next) {
    try {
      const email = normalizeEmail(req.body.email);
      const { otp } = req.body;

      const verified = await otpService.verifyOtp({
        email,
        otp,
        purpose: 'forgot_password',
        consumeImmediately: false
      });

      if (!verified.valid) {
        return res.status(verified.status || 400).json({ error: verified.error });
      }

      const account = await findUserAccountByEmail(email).catch(() => null);
      await recordAuditLog({
        req,
        actor: {
          id: account?.user_id || null,
          name: account?.emp_name || null,
          email
        },
        action: 'OTP_VERIFY',
        entity: 'auth',
        entityId: account?.user_id || email,
        payload: {
          purpose: 'forgot_password',
          email
        }
      });

      return res.status(200).json({
        success: true,
        verified: true,
        purpose: 'forgot_password',
        email,
        reset_token: verified.token,
        message: 'OTP verified. Submit reset_token or otp along with new_password to reset your password.'
      });
    } catch (err) {
      next(err);
    }
  },

  /**
   * POST /api/v1/auth/verify-otp (Unified endpoint supporting purpose: registration | forgot_password)
   */
  async verifyOtp(req, res, next) {
    if ((req.body.purpose || 'registration') === 'forgot_password') {
      return authController.verifyForgotPasswordOtp(req, res, next);
    }
    return authController.verifyRegistrationOtp(req, res, next);
  },

  /**
   * POST /api/v1/auth/reset-password (Public + Rate Limited)
   * Resets user password after validating OTP or `reset_token`.
   */
  async resetPassword(req, res, next) {
    try {
      const { email, otp, reset_token } = req.body;
      const newPassword = req.body.new_password || req.body.password;

      const result = await otpService.resetPasswordWithOtpOrToken({
        email,
        otp,
        resetToken: reset_token,
        newPassword
      });

      if (!result.success) {
        return res.status(result.status || 400).json({ error: result.error });
      }

      const account = await findUserAccountByEmail(result.email).catch(() => null);
      await recordAuditLog({
        req,
        actor: {
          id: account?.user_id || null,
          name: account?.emp_name || null,
          email: result.email
        },
        action: 'PASSWORD_RESET',
        entity: 'auth',
        entityId: account?.user_id || result.email,
        payload: {
          email: result.email,
          method: reset_token ? 'reset_token' : 'otp'
        }
      });

      return res.status(200).json({
        success: true,
        email: result.email,
        message: 'Password has been reset successfully. You may now log in with your new password.'
      });
    } catch (err) {
      next(err);
    }
  },

  /**
   * GET /api/v1/auth/mailer/status (Admin / Super Admin)
   */
  mailerStatus(req, res) {
    return res.status(200).json({
      success: true,
      mailer: getMailerStatus()
    });
  }
};
