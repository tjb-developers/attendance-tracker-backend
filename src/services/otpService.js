import crypto from 'crypto';
import { supabaseAdmin } from '../config/supabase.js';
import { config } from '../config/env.js';
import { sendOtpEmail } from './mailerService.js';

const OTP_TABLE = 'EmailOtp';
const OUTBOX_TABLE = 'NotificationOutbox';
const VALID_PURPOSES = new Set(['registration', 'forgot_password']);

function getOtpCipherKey() {
  return crypto.createHash('sha256').update(String(config.jwt.secret || '')).digest();
}

export function encryptOtpForOutbox(otp) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', getOtpCipherKey(), iv);
  const encrypted = Buffer.concat([cipher.update(String(otp), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

export function decryptOtpFromOutbox(payload) {
  if (!payload || typeof payload !== 'string') return null;
  const parts = payload.split(':');
  if (parts.length !== 3) return null;
  try {
    const [ivHex, tagHex, encHex] = parts;
    const decipher = crypto.createDecipheriv(
      'aes-256-gcm',
      getOtpCipherKey(),
      Buffer.from(ivHex, 'hex')
    );
    decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
    const decrypted = Buffer.concat([
      decipher.update(Buffer.from(encHex, 'hex')),
      decipher.final()
    ]);
    return decrypted.toString('utf8');
  } catch {
    return null;
  }
}

async function scrubOutboxSecret(outboxId, existingMetadata = {}) {
  if (!outboxId) return;
  try {
    const cleanMeta = { ...(existingMetadata && typeof existingMetadata === 'object' ? existingMetadata : {}) };
    delete cleanMeta.delivery_secret;
    await supabaseAdmin
      .from(OUTBOX_TABLE)
      .update({ metadata: cleanMeta, updated_at: new Date().toISOString() })
      .eq('outbox_id', outboxId);
  } catch {
    // Best-effort cleanup
  }
}

async function resolveOfficeName({ officeId = null, userId = null, officeName = '' } = {}) {
  const cleanExplicit = String(officeName || '').trim();
  if (cleanExplicit) return cleanExplicit;

  let targetOfficeId = officeId ? String(officeId).trim() : null;

  if (!targetOfficeId && userId) {
    try {
      const { data: userRow } = await supabaseAdmin
        .from('User')
        .select('office_id')
        .eq('user_Id', userId)
        .maybeSingle();
      targetOfficeId = userRow?.office_id || null;

      if (!targetOfficeId) {
        const { data: empRow } = await supabaseAdmin
          .from('Employee')
          .select('emp_official_id')
          .eq('emp_id', userId)
          .maybeSingle();
        targetOfficeId = empRow?.emp_official_id || null;
      }
    } catch {
      // Ignore lookup errors
    }
  }

  if (targetOfficeId) {
    try {
      const { data: officeRow } = await supabaseAdmin
        .from('Office')
        .select('office_name')
        .eq('office_id', targetOfficeId)
        .maybeSingle();
      if (officeRow?.office_name) {
        return String(officeRow.office_name).trim();
      }
    } catch {
      // Ignore lookup errors
    }
  }

  return '';
}

async function enqueueOtpOutbox({
  otpId,
  email,
  purpose,
  role,
  userId,
  officeId,
  officeName,
  recipientName,
  expiresAt,
  otp,
  lastError
}) {
  const nowMs = Date.now();
  const nextRetryIso = new Date(nowMs + 15000).toISOString();
  const encryptedOtp = encryptOtpForOutbox(otp);
  const purposeLabel = purpose === 'forgot_password' ? 'Password Reset OTP' : 'Account Verification OTP';

  const { data, error } = await supabaseAdmin
    .from(OUTBOX_TABLE)
    .insert({
      dedup_key: `email_otp:${otpId}`,
      event_type: 'email_otp',
      title: `${purposeLabel} (${email})`,
      message: '',
      sender_name: 'Auth Mailer',
      office_id: officeId || null,
      target_scope: 'employees',
      target_emp_id: userId || null,
      target_emp_ids: userId ? [userId] : null,
      reference_id: String(otpId),
      status: 'pending',
      attempts: 0,
      max_attempts: 5,
      next_retry_at: nextRetryIso,
      last_error: lastError || null,
      metadata: {
        otp_id: String(otpId),
        email,
        purpose,
        role: role || 'employee',
        office_id: officeId || null,
        office_name: officeName || '',
        recipient_name: recipientName || '',
        expires_at: expiresAt,
        delivery_secret: encryptedOtp
      }
    })
    .select('outbox_id, next_retry_at')
    .single();

  if (error) {
    console.warn(`[OTP Outbox] Failed to enqueue retry for ${email}: ${error.message}`);
    return { queued: false, error: error.message };
  }

  return {
    queued: true,
    outboxId: data.outbox_id,
    nextRetryAt: data.next_retry_at
  };
}

/**
 * Processes a queued `email_otp` NotificationOutbox entry when retrying failed/delayed SMTP sends.
 */
export async function dispatchOtpOutboxEntry(entry) {
  const meta = entry?.metadata && typeof entry.metadata === 'object' ? entry.metadata : {};
  const otpId = meta.otp_id || entry?.reference_id || null;
  const email = normalizeEmail(meta.email);
  const purpose = meta.purpose || 'registration';
  const role = meta.role || 'employee';
  const recipientName = meta.recipient_name || '';
  const officeName = await resolveOfficeName({
    officeId: meta.office_id || entry?.office_id || null,
    userId: entry?.target_emp_id || null,
    officeName: meta.office_name || ''
  });

  if (!otpId || !email) {
    await scrubOutboxSecret(entry?.outbox_id, meta);
    return { sent: true, provider: 'otp_outbox', skipped: true, reason: 'missing_otp_metadata' };
  }

  const { data: otpRow } = await supabaseAdmin
    .from(OTP_TABLE)
    .select('id, consumed_at, expires_at')
    .eq('id', otpId)
    .maybeSingle();

  if (!otpRow || otpRow.consumed_at || new Date(otpRow.expires_at).getTime() <= Date.now()) {
    await scrubOutboxSecret(entry?.outbox_id, meta);
    return { sent: true, provider: 'otp_outbox', skipped: true, reason: 'otp_consumed_or_expired' };
  }

  const otp = decryptOtpFromOutbox(meta.delivery_secret);
  if (!otp) {
    await scrubOutboxSecret(entry?.outbox_id, meta);
    return { sent: false, provider: 'otp_outbox', error: 'Missing or invalid encrypted OTP payload' };
  }

  const mailRes = await sendOtpEmail({
    to: email,
    purpose,
    otp,
    recipientName,
    role,
    officeName,
    ttlMinutes: config.otp.ttlMinutes
  });

  if (mailRes.sent) {
    const refreshedExpiry = new Date(Date.now() + config.otp.ttlMinutes * 60 * 1000).toISOString();
    await supabaseAdmin
      .from(OTP_TABLE)
      .update({ expires_at: refreshedExpiry })
      .eq('id', otpRow.id)
      .is('consumed_at', null);

    await scrubOutboxSecret(entry?.outbox_id, meta);
    return {
      sent: true,
      provider: 'nodemailer_outbox',
      messageId: mailRes.messageId || null,
      email,
      purpose,
      deliveredAt: new Date().toISOString()
    };
  }

  return {
    sent: false,
    provider: 'nodemailer_outbox',
    error: mailRes.error || 'SMTP delivery failed'
  };
}

export function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

export function generateOtpCode(length = config.otp.length) {
  const min = 10 ** (length - 1);
  const max = 10 ** length;
  return String(crypto.randomInt(min, max));
}

export function generateSecretToken() {
  return crypto.randomBytes(32).toString('hex');
}

export function hashOtpSecret({ email, purpose, secret }) {
  return crypto
    .createHmac('sha256', config.jwt.secret)
    .update(`${normalizeEmail(email)}:${String(purpose || '')}:${String(secret || '')}`)
    .digest('hex');
}

function safeDigestEqual(hexA, hexB) {
  if (!hexA || !hexB || typeof hexA !== 'string' || typeof hexB !== 'string') {
    return false;
  }
  const bufA = Buffer.from(hexA, 'utf8');
  const bufB = Buffer.from(hexB, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function isMissingOtpTableError(error) {
  const msg = String(error?.message || '');
  return (
    msg.includes('EmailOtp') &&
    (msg.includes('does not exist') || msg.includes('Could not find the table'))
  );
}

function formatOtpInfraError(error) {
  if (isMissingOtpTableError(error)) {
    return 'EmailOtp table is missing in Supabase. Please run sql/email_otp_migration.sql in the Supabase SQL Editor.';
  }
  return error?.message || 'OTP store operation failed';
}

/**
 * Looks up a user account across auth.users + public."User" + public."Employee" by email.
 * Uses `find_auth_user_for_otp` RPC first and falls back to Employee + Auth admin scan.
 */
export async function findUserAccountByEmail(rawEmail) {
  const email = normalizeEmail(rawEmail);
  if (!email) return null;

  const { data: rpcData, error: rpcError } = await supabaseAdmin.rpc('find_auth_user_for_otp', {
    p_email: email
  });

  if (!rpcError && rpcData) {
    return rpcData;
  }

  // Fallback when migration RPC is not applied yet:
  // 1) Fast query in Employee table (covers admins and employees)
  const { data: empRow } = await supabaseAdmin
    .from('Employee')
    .select('emp_id, emp_name, emp_email')
    .ilike('emp_email', email)
    .maybeSingle();

  if (empRow?.emp_id) {
    const [{ data: authData }, { data: userRow }] = await Promise.all([
      supabaseAdmin.auth.admin.getUserById(empRow.emp_id),
      supabaseAdmin
        .from('User')
        .select('user_status, user_role')
        .eq('user_Id', empRow.emp_id)
        .maybeSingle()
    ]);

    if (authData?.user) {
      return {
        user_id: authData.user.id,
        email: normalizeEmail(authData.user.email),
        email_confirmed: Boolean(authData.user.email_confirmed_at),
        user_status: userRow?.user_status || 'active',
        user_role: userRow?.user_role || authData.user.user_metadata?.role || 'employee',
        emp_name: empRow.emp_name || authData.user.user_metadata?.full_name || null
      };
    }
  }

  // 2) Fallback scan in Auth Admin users (covers super_admin who has no Employee row)
  const perPage = 200;
  for (let page = 1; page <= 10; page += 1) {
    const { data: listData, error: listError } = await supabaseAdmin.auth.admin.listUsers({
      page,
      perPage
    });
    if (listError || !Array.isArray(listData?.users) || listData.users.length === 0) {
      break;
    }

    const match = listData.users.find(u => normalizeEmail(u.email) === email);
    if (match) {
      const { data: userRow } = await supabaseAdmin
        .from('User')
        .select('user_status, user_role')
        .eq('user_Id', match.id)
        .maybeSingle();

      return {
        user_id: match.id,
        email: normalizeEmail(match.email),
        email_confirmed: Boolean(match.email_confirmed_at),
        user_status: userRow?.user_status || 'active',
        user_role: userRow?.user_role || match.user_metadata?.role || 'employee',
        emp_name: match.user_metadata?.full_name || null
      };
    }

    if (listData.users.length < perPage) break;
  }

  return null;
}

async function getLatestActiveOtpRow(email, purpose) {
  const { data, error } = await supabaseAdmin
    .from(OTP_TABLE)
    .select('*')
    .eq('email', normalizeEmail(email))
    .eq('purpose', purpose)
    .is('consumed_at', null)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();

  if (error) {
    return { row: null, error: formatOtpInfraError(error) };
  }
  return { row: data || null, error: null };
}

export async function consumeOtpRecord(otpId) {
  if (!otpId) return;
  await supabaseAdmin
    .from(OTP_TABLE)
    .update({ consumed_at: new Date().toISOString() })
    .eq('id', otpId)
    .is('consumed_at', null);
}

export const otpService = {
  /**
   * Generates, hashes, stores, and emails a 6-digit OTP via Nodemailer.
   */
  async issueAndSendOtp({
    email: rawEmail,
    purpose,
    role = 'employee',
    userId = null,
    officeId = null,
    officeName = '',
    recipientName = '',
    metadata = {},
    enforceCooldown = true
  }) {
    const email = normalizeEmail(rawEmail);
    if (!VALID_PURPOSES.has(purpose)) {
      return { sent: false, status: 400, error: 'Unsupported OTP purpose' };
    }

    const nowMs = Date.now();
    if (enforceCooldown) {
      const { row: recentRow, error: lookupError } = await getLatestActiveOtpRow(email, purpose);
      if (lookupError) {
        return { sent: false, status: 500, error: lookupError };
      }

      if (recentRow?.created_at && new Date(recentRow.expires_at).getTime() > nowMs) {
        const elapsedSec = Math.floor((nowMs - new Date(recentRow.created_at).getTime()) / 1000);
        const remainingSec = config.otp.resendCooldownSeconds - elapsedSec;
        if (remainingSec > 0) {
          return {
            sent: false,
            status: 429,
            retryAfterSeconds: remainingSec,
            error: `Please wait ${remainingSec} seconds before requesting a new OTP.`
          };
        }
      }
    }

    // Invalidate previous active OTPs for this (email, purpose)
    await supabaseAdmin
      .from(OTP_TABLE)
      .update({ consumed_at: new Date(nowMs).toISOString() })
      .eq('email', email)
      .eq('purpose', purpose)
      .is('consumed_at', null);

    const otp = generateOtpCode(config.otp.length);
    const otpHash = hashOtpSecret({ email, purpose, secret: otp });
    const expiresAt = new Date(nowMs + config.otp.ttlMinutes * 60 * 1000).toISOString();

    const { data: inserted, error: insertError } = await supabaseAdmin
      .from(OTP_TABLE)
      .insert({
        email,
        purpose,
        role: role || null,
        user_id: userId || null,
        otp_hash: otpHash,
        attempts: 0,
        max_attempts: config.otp.maxAttempts,
        expires_at: expiresAt,
        metadata: metadata && typeof metadata === 'object' ? metadata : {}
      })
      .select('id, expires_at')
      .single();

    if (insertError) {
      return {
        sent: false,
        status: 500,
        error: formatOtpInfraError(insertError)
      };
    }

    const resolvedOfficeId = officeId || metadata?.office_id || null;
    const resolvedOfficeName = await resolveOfficeName({
      officeId: resolvedOfficeId,
      userId,
      officeName: officeName || metadata?.office_name || ''
    });

    const mailRes = await sendOtpEmail({
      to: email,
      purpose,
      otp,
      recipientName,
      role,
      officeName: resolvedOfficeName,
      ttlMinutes: config.otp.ttlMinutes
    });

    let queueInfo = { queued: false };
    if (!mailRes.sent) {
      console.warn(`[OTP Mailer] Failed to send ${purpose} OTP to ${email}: ${mailRes.error}`);
      if (!mailRes.skipped) {
        // Keep OTP alive & queue in Supabase NotificationOutbox for automatic retry on network/SMTP recovery
        queueInfo = await enqueueOtpOutbox({
          otpId: inserted.id,
          email,
          purpose,
          role,
          userId,
          officeId: resolvedOfficeId,
          officeName: resolvedOfficeName,
          recipientName,
          expiresAt: inserted.expires_at,
          otp,
          lastError: mailRes.error
        });
        if (!queueInfo.queued) {
          await consumeOtpRecord(inserted.id);
        }
      }
    }

    return {
      sent: mailRes.sent,
      skipped: mailRes.skipped,
      queued: Boolean(queueInfo.queued),
      outboxId: queueInfo.outboxId || null,
      otpId: inserted.id,
      expiresAt: inserted.expires_at,
      messageId: mailRes.messageId || null,
      error: mailRes.error || null
    };
  },

  /**
   * Verifies a 6-digit OTP against the latest unconsumed record for (email, purpose).
   */
  async verifyOtp({ email: rawEmail, otp, purpose, consumeImmediately = false }) {
    const email = normalizeEmail(rawEmail);
    const { row, error } = await getLatestActiveOtpRow(email, purpose);
    if (error) {
      return { valid: false, status: 500, error };
    }

    if (!row) {
      return { valid: false, status: 400, error: 'No active OTP found for this email. Please request a new OTP.' };
    }

    if (new Date(row.expires_at).getTime() <= Date.now()) {
      await consumeOtpRecord(row.id);
      return { valid: false, status: 400, error: 'OTP has expired. Please request a new OTP.' };
    }

    if (row.attempts >= row.max_attempts) {
      await consumeOtpRecord(row.id);
      return { valid: false, status: 429, error: 'Maximum OTP verification attempts exceeded. Please request a new OTP.' };
    }

    const candidateHash = hashOtpSecret({ email, purpose, secret: String(otp || '').trim() });
    if (!safeDigestEqual(candidateHash, row.otp_hash)) {
      const nextAttempts = (row.attempts || 0) + 1;
      const exhausted = nextAttempts >= row.max_attempts;
      await supabaseAdmin
        .from(OTP_TABLE)
        .update({
          attempts: nextAttempts,
          ...(exhausted ? { consumed_at: new Date().toISOString() } : {})
        })
        .eq('id', row.id);

      const remaining = Math.max(0, row.max_attempts - nextAttempts);
      return {
        valid: false,
        status: exhausted ? 429 : 400,
        error: exhausted
          ? 'Maximum OTP verification attempts exceeded. Please request a new OTP.'
          : `Invalid OTP. ${remaining} attempt(s) remaining.`
      };
    }

    const verificationToken = generateSecretToken();
    const tokenHash = hashOtpSecret({ email, purpose, secret: verificationToken });
    const nowIso = new Date().toISOString();

    await supabaseAdmin
      .from(OTP_TABLE)
      .update({
        verified_at: nowIso,
        reset_token_hash: tokenHash,
        ...(consumeImmediately ? { consumed_at: nowIso } : {})
      })
      .eq('id', row.id);

    return {
      valid: true,
      status: 200,
      record: row,
      token: verificationToken
    };
  },

  /**
   * Verifies either a pre-verified registration token OR a 6-digit OTP during enrollment/register.
   * Caller must invoke `consumeOtpRecord(result.otpId)` once provisioning succeeds.
   */
  async verifyPreRegistrationCredential({ email: rawEmail, otp, verificationToken }) {
    const email = normalizeEmail(rawEmail);

    if (verificationToken) {
      const { row, error } = await getLatestActiveOtpRow(email, 'registration');
      if (error) return { valid: false, status: 500, error };
      if (!row || !row.verified_at || !row.reset_token_hash) {
        return { valid: false, status: 400, error: 'Invalid or unverified registration token.' };
      }
      if (new Date(row.expires_at).getTime() <= Date.now()) {
        await consumeOtpRecord(row.id);
        return { valid: false, status: 400, error: 'Registration verification token has expired.' };
      }
      const expectedHash = hashOtpSecret({ email, purpose: 'registration', secret: String(verificationToken).trim() });
      if (!safeDigestEqual(expectedHash, row.reset_token_hash)) {
        return { valid: false, status: 400, error: 'Invalid registration verification token.' };
      }
      return { valid: true, status: 200, otpId: row.id };
    }

    if (otp) {
      const verified = await this.verifyOtp({
        email,
        otp,
        purpose: 'registration',
        consumeImmediately: false
      });
      if (!verified.valid) return verified;
      return { valid: true, status: 200, otpId: verified.record.id };
    }

    return { valid: false, status: 400, error: 'OTP or verification token is required.' };
  },

  /**
   * Verifies a registration OTP:
   * - If the user already exists in Supabase Auth/User, sets `email_confirm: true` so login succeeds.
   * - If pre-registration (user does not exist yet), returns `verification_token` to submit with registration.
   */
  async verifyRegistrationOtp({ email: rawEmail, otp }) {
    const email = normalizeEmail(rawEmail);
    const verified = await this.verifyOtp({
      email,
      otp,
      purpose: 'registration',
      consumeImmediately: false
    });

    if (!verified.valid) {
      return verified;
    }

    const targetUserId = verified.record.user_id || (await findUserAccountByEmail(email))?.user_id || null;
    if (targetUserId) {
      const { error: confirmError } = await supabaseAdmin.auth.admin.updateUserById(targetUserId, {
        email_confirm: true
      });
      if (confirmError) {
        return {
          valid: false,
          status: 500,
          error: `OTP verified, but failed to confirm auth account: ${confirmError.message}`
        };
      }
      await consumeOtpRecord(verified.record.id);
      return {
        valid: true,
        status: 200,
        email,
        userId: targetUserId,
        emailConfirmed: true,
        verificationToken: null
      };
    }

    return {
      valid: true,
      status: 200,
      email,
      userId: null,
      emailConfirmed: false,
      verificationToken: verified.token
    };
  },

  /**
   * Resets a user's password after validating either the 6-digit OTP OR the `reset_token`
   * issued by `verifyOtp(..., purpose: 'forgot_password')`.
   */
  async resetPasswordWithOtpOrToken({ email: rawEmail, otp, resetToken, newPassword }) {
    const email = normalizeEmail(rawEmail);
    let otpRecord = null;

    if (resetToken) {
      const { row, error } = await getLatestActiveOtpRow(email, 'forgot_password');
      if (error) return { success: false, status: 500, error };
      if (!row || !row.verified_at || !row.reset_token_hash) {
        return { success: false, status: 400, error: 'Invalid or expired reset token. Please request a new OTP.' };
      }
      if (new Date(row.expires_at).getTime() <= Date.now()) {
        await consumeOtpRecord(row.id);
        return { success: false, status: 400, error: 'Reset token has expired. Please request a new OTP.' };
      }
      const tokenHash = hashOtpSecret({
        email,
        purpose: 'forgot_password',
        secret: String(resetToken).trim()
      });
      if (!safeDigestEqual(tokenHash, row.reset_token_hash)) {
        return { success: false, status: 400, error: 'Invalid reset token.' };
      }
      otpRecord = row;
    } else if (otp) {
      const verified = await this.verifyOtp({
        email,
        otp,
        purpose: 'forgot_password',
        consumeImmediately: false
      });
      if (!verified.valid) {
        return { success: false, status: verified.status, error: verified.error };
      }
      otpRecord = verified.record;
    } else {
      return { success: false, status: 400, error: 'Either otp or reset_token is required.' };
    }

    const account = otpRecord.user_id
      ? { user_id: otpRecord.user_id, user_status: 'active' }
      : await findUserAccountByEmail(email);

    if (!account?.user_id) {
      await consumeOtpRecord(otpRecord.id);
      return { success: false, status: 404, error: 'No account found for this email address.' };
    }

    const { error: updateErr } = await supabaseAdmin.auth.admin.updateUserById(account.user_id, {
      password: newPassword,
      email_confirm: true
    });

    if (updateErr) {
      return { success: false, status: 400, error: updateErr.message || 'Failed to update password.' };
    }

    await consumeOtpRecord(otpRecord.id);
    return {
      success: true,
      status: 200,
      email,
      userId: account.user_id
    };
  }
};
