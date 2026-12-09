import crypto from 'crypto';
import dotenv from 'dotenv';
dotenv.config();

export const config = {
  port: parseInt(process.env.PORT || '8000', 10),
  nodeEnv: process.env.NODE_ENV || 'development',
  apiPrefix: process.env.API_PREFIX || '/api/v1',
  corsOrigins: (process.env.CORS_ORIGIN || 'https://attendancetracker.tripurajalboard.com,http://localhost:3000,http://localhost:5173')
    .split(',')
    .map(o => o.trim()),
  jwt: {
    secret: process.env.JWT_SECRET || (process.env.NODE_ENV === 'production' ? '' : crypto.randomBytes(32).toString('hex')),
    expiresIn: process.env.JWT_EXPIRES_IN || '7d'
  },
  supabase: {
    url: process.env.SUPABASE_URL || '',
    serviceRoleKey: process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY || process.env.SUPABASE_KEY || '',
    key: process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY || process.env.SUPABASE_KEY || '',
    dnsServers: (process.env.DNS_SERVERS || '8.8.8.8,1.1.1.1,8.8.4.4,1.0.0.1')
      .split(',')
      .map(s => s.trim())
      .filter(Boolean),
    fallbackIps: (process.env.SUPABASE_FALLBACK_IPS || '')
      .split(',')
      .map(s => s.trim())
      .filter(Boolean)
  },
  rateLimit: {
    windowMs: parseInt(process.env.RATE_LIMIT_WINDOW_MS || '900000', 10),
    maxRequests: parseInt(process.env.RATE_LIMIT_MAX_REQUESTS || '2000', 10)
  },
  authLimit: {
    windowMs: parseInt(process.env.AUTH_LIMIT_WINDOW_MS || '900000', 10),
    maxRequests: parseInt(process.env.AUTH_LIMIT_MAX_REQUESTS || '30', 10)
  },
  absentJob: {
    enabled: process.env.ABSENT_JOB_ENABLED !== 'false',
    time: process.env.ABSENT_JOB_TIME || '23:59',
    catchupYesterday: process.env.ABSENT_JOB_CATCHUP !== 'false'
  },
  firebase: {
    enabled: process.env.FIREBASE_ENABLED === 'true',
    projectId: process.env.FIREBASE_PROJECT_ID || 'attendance-tracker-514e9',
    serviceAccountJson: process.env.FIREBASE_SERVICE_ACCOUNT_JSON || '',
    serviceAccountPath: process.env.FIREBASE_SERVICE_ACCOUNT_PATH || process.env.GOOGLE_APPLICATION_CREDENTIALS || '',
    androidChannelId: process.env.FIREBASE_ANDROID_CHANNEL_ID || 'attendance_system_channel'
  },
  outbox: {
    enabled: process.env.OUTBOX_WORKER_ENABLED !== 'false',
    emailEnabled: process.env.OUTBOX_EMAIL_ENABLED !== 'false',
    deliveryMode: (process.env.OUTBOX_DELIVERY_MODE || 'supabase').trim().toLowerCase(),
    pollIntervalMs: Math.max(1000, parseInt(process.env.OUTBOX_POLL_INTERVAL_MS || '5000', 10)),
    batchSize: Math.min(100, Math.max(1, parseInt(process.env.OUTBOX_BATCH_SIZE || '20', 10)))
  },
  smtp: {
    service: process.env.SMTP_SERVICE || '',
    host: process.env.SMTP_HOST || '',
    port: parseInt(process.env.SMTP_PORT || '587', 10),
    secure: process.env.SMTP_SECURE !== undefined
      ? process.env.SMTP_SECURE === 'true'
      : parseInt(process.env.SMTP_PORT || '587', 10) === 465,
    user: process.env.SMTP_USER || '',
    pass: process.env.SMTP_PASS || '',
    fromEmail: process.env.SMTP_FROM_EMAIL || process.env.SMTP_USER || 'no-reply@attendance.local',
    fromName: process.env.SMTP_FROM_NAME || 'Attendance System',
    ignoreTls: process.env.SMTP_IGNORE_TLS === 'true'
  },
  otp: {
    length: 6,
    ttlMinutes: Math.max(1, parseInt(process.env.OTP_TTL_MINUTES || '10', 10)),
    maxAttempts: Math.max(1, parseInt(process.env.OTP_MAX_ATTEMPTS || '5', 10)),
    resendCooldownSeconds: Math.max(15, parseInt(process.env.OTP_RESEND_COOLDOWN_SECONDS || '60', 10)),
    requireEmailVerificationOnRegister: process.env.REQUIRE_REGISTRATION_OTP !== 'false'
  }
};
