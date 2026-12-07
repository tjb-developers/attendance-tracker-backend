import nodemailer from 'nodemailer';
import { config } from '../config/env.js';

let cachedTransporter = null;
let cachedTransportSignature = '';
let transportOverride = null;

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function buildTransportSignature() {
  const { service, host, port, secure, user, ignoreTls } = config.smtp;
  return JSON.stringify({ service, host, port, secure, user, ignoreTls });
}

export function isMailerConfigured() {
  if (transportOverride) return true;
  const { service, host, user, pass } = config.smtp;
  return Boolean((service || host) && user && pass);
}

export function getMailerStatus() {
  return {
    configured: isMailerConfigured(),
    service: config.smtp.service || null,
    host: config.smtp.host || null,
    port: config.smtp.port,
    secure: config.smtp.secure,
    fromEmail: config.smtp.fromEmail,
    fromName: config.smtp.fromName,
    otpTtlMinutes: config.otp.ttlMinutes,
    requireRegistrationOtp: config.otp.requireEmailVerificationOnRegister
  };
}

/**
 * Test helper to inject or clear a custom Nodemailer-compatible transporter.
 */
export function setMailerTransportOverride(customTransport) {
  transportOverride = customTransport || null;
}

export function getTransporter() {
  if (transportOverride) {
    return transportOverride;
  }

  if (!isMailerConfigured()) {
    return null;
  }

  const signature = buildTransportSignature();
  if (cachedTransporter && cachedTransportSignature === signature) {
    return cachedTransporter;
  }

  const transportConfig = config.smtp.service
    ? {
        service: config.smtp.service,
        auth: {
          user: config.smtp.user,
          pass: config.smtp.pass
        }
      }
    : {
        host: config.smtp.host,
        port: config.smtp.port,
        secure: config.smtp.secure,
        auth: {
          user: config.smtp.user,
          pass: config.smtp.pass
        }
      };

  if (config.smtp.ignoreTls) {
    transportConfig.tls = { rejectUnauthorized: false };
  }

  cachedTransporter = nodemailer.createTransport(transportConfig);
  cachedTransportSignature = signature;
  return cachedTransporter;
}

function formatRoleLabel(role) {
  const normalized = String(role || '').trim().toLowerCase();
  if (normalized === 'super_admin') return 'Super Admin';
  if (normalized === 'admin') return 'Office Admin';
  return 'Employee';
}

export function renderOtpEmail({
  purpose,
  otp,
  recipientName = '',
  role = 'employee',
  officeName = '',
  ttlMinutes = config.otp.ttlMinutes
}) {
  const safeOtp = escapeHtml(otp);
  const greetingName = recipientName ? escapeHtml(recipientName) : 'User';
  const roleLabel = escapeHtml(formatRoleLabel(role));
  const cleanOfficeName = String(officeName || '').trim();
  const eyebrowText = cleanOfficeName || 'Attendance System';
  const safeEyebrow = escapeHtml(eyebrowText);
  const systemTitle = cleanOfficeName ? `${cleanOfficeName} Attendance System` : 'Attendance System';
  const scopePrefix = cleanOfficeName ? `${cleanOfficeName} ` : '';
  const safeScopePrefix = cleanOfficeName ? `${escapeHtml(cleanOfficeName)} ` : '';
  const isReset = purpose === 'forgot_password';

  const subject = isReset
    ? `Password Reset OTP (${otp}) - ${systemTitle}`
    : `Verify Your ${formatRoleLabel(role)} Account OTP (${otp}) - ${systemTitle}`;

  const heading = isReset
    ? 'Password Reset Verification'
    : `Welcome to ${escapeHtml(cleanOfficeName || 'Attendance System')} (${roleLabel})`;

  const intro = isReset
    ? `We received a request to reset the password for your ${safeScopePrefix}Attendance account. Use the one-time password (OTP) below to continue:`
    : `Your ${roleLabel} account has been registered${cleanOfficeName ? ` for <strong>${escapeHtml(cleanOfficeName)}</strong>` : ''} on the Attendance System. Enter the verification OTP below to verify your email address and activate login access:`;

  const securityNote = isReset
    ? 'If you did not request a password reset, you can safely ignore this email. Your existing password remains unchanged.'
    : 'For your security, never share this OTP with anyone. Our team will never ask you for this code over phone or chat.';

  const text = [
    `Hello ${recipientName || 'User'},`,
    '',
    isReset
      ? `We received a request to reset the password for your ${scopePrefix}Attendance account.`
      : `Your ${formatRoleLabel(role)} account has been created${cleanOfficeName ? ` for ${cleanOfficeName}` : ''} on the Attendance System.`,
    '',
    `Your 6-digit OTP is: ${otp}`,
    `This OTP is valid for ${ttlMinutes} minutes.`,
    '',
    securityNote,
    '',
    `- ${systemTitle}`,
    'Attendance System • Automated Security Mailer',
    'Designed and Developed by IT Team, TJB'
  ].join('\n');

  const html = `
<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8" /></head>
<body style="margin:0;padding:24px;background-color:#f8fafc;font-family:Arial,Helvetica,sans-serif;color:#0f172a;">
  <div style="max-width:520px;margin:0 auto;background:#ffffff;border:1px solid #e2e8f0;border-radius:12px;overflow:hidden;">
    <div style="background:#1e3a8a;color:#ffffff;padding:20px 24px;">
      <div style="font-size:12px;letter-spacing:1px;text-transform:uppercase;opacity:0.85;">${safeEyebrow}</div>
      <h1 style="margin:6px 0 0;font-size:20px;font-weight:700;">${heading}</h1>
    </div>
    <div style="padding:24px;">
      <p style="margin:0 0 12px;font-size:14px;line-height:1.5;">Hello <strong>${greetingName}</strong>,</p>
      <p style="margin:0 0 20px;font-size:14px;line-height:1.6;color:#334155;">${intro}</p>
      <div style="background:#f1f5f9;border:1px dashed #94a3b8;border-radius:10px;padding:16px;text-align:center;margin:0 0 20px;">
        <div style="font-size:11px;text-transform:uppercase;letter-spacing:1.2px;color:#475569;margin-bottom:6px;">One-Time Password (OTP)</div>
        <div style="font-size:32px;font-weight:800;letter-spacing:8px;color:#0f172a;font-family:'Courier New',monospace;">${safeOtp}</div>
        <div style="font-size:12px;color:#64748b;margin-top:8px;">Expires in <strong>${ttlMinutes} minutes</strong></div>
      </div>
      <p style="margin:0;font-size:12px;line-height:1.5;color:#64748b;">${securityNote}</p>
    </div>
    <div style="background:#f8fafc;border-top:1px solid #e2e8f0;padding:14px 24px;font-size:11px;color:#64748b;text-align:center;line-height:1.6;">
      <div>Attendance System &bull; Automated Security Mailer</div>
      <div style="margin-top:2px;">Designed and Developed by IT Team, TJB</div>
    </div>
  </div>
</body>
</html>`.trim();

  return { subject, text, html };
}

export async function sendMail({ to, subject, text, html }) {
  const transporter = getTransporter();
  if (!transporter) {
    return {
      sent: false,
      skipped: true,
      error: 'SMTP credentials are not configured (set SMTP_HOST or SMTP_SERVICE, SMTP_USER, and SMTP_PASS).'
    };
  }

  try {
    const info = await transporter.sendMail({
      from: `"${config.smtp.fromName}" <${config.smtp.fromEmail}>`,
      to,
      subject,
      text,
      html
    });

    return {
      sent: true,
      skipped: false,
      messageId: info?.messageId || null,
      error: null
    };
  } catch (err) {
    return {
      sent: false,
      skipped: false,
      messageId: null,
      error: err?.message || 'Failed to send email via SMTP'
    };
  }
}

export async function sendOtpEmail({
  to,
  purpose,
  otp,
  recipientName = '',
  role = 'employee',
  officeName = '',
  ttlMinutes = config.otp.ttlMinutes
}) {
  const template = renderOtpEmail({
    purpose,
    otp,
    recipientName,
    role,
    officeName,
    ttlMinutes
  });
  return sendMail({ to, ...template });
}
