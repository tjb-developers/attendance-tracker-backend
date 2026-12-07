import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import morgan from 'morgan';
import rateLimit from 'express-rate-limit';
import jwt from 'jsonwebtoken';
import { config } from './config/env.js';
import { errorHandler } from './middleware/errorHandler.js';
import routes from './routes/index.js';

const app = express();

// ============================================================================
// 1. RATE LIMITERS (Shifted in app.js as requested)
// ============================================================================

// Global Rate Limiter across non-auth API endpoints (auth routes use dedicated authLimiter)
export const globalLimiter = rateLimit({
  windowMs: config.rateLimit.windowMs,
  max: config.rateLimit.maxRequests,
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => req.method === 'OPTIONS' || req.path === '/health' || req.path.startsWith('/auth/'),
  message: { error: 'Too many requests. Please slow down and try again later.' }
});

// Strict Auth Rate Limiter for failed Login and Registration attempts
// skipSuccessfulRequests ensures valid logins/refreshes do not lock out active users
export const authLimiter = rateLimit({
  windowMs: config.authLimit.windowMs,
  max: config.authLimit.maxRequests,
  standardHeaders: true,
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  skip: (req) => req.method === 'OPTIONS',
  message: { error: 'Too many failed authentication attempts from this IP. Please try again later.' }
});

// ============================================================================
// 2. AUTHENTICATION MIDDLEWARE (Shifted in app.js as requested)
// ============================================================================

/**
 * Validates the presence of a Bearer token and attaches it to req.token
 * for passing to user-scoped Supabase client calls.
 */
export const authenticate = (req, res, next) => {
  const authHeader = req.headers.authorization;

  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({
      error: 'Authentication required. Missing or malformed Bearer token.'
    });
  }

  const token = authHeader.split(' ')[1]?.trim();
  if (!token) {
    return res.status(401).json({
      error: 'Authentication required. Bearer token cannot be empty.'
    });
  }

  req.token = token;

  // Extract JWT claims if available
  try {
    const decoded = jwt.decode(token);
    req.user = decoded || null;
  } catch {
    req.user = null;
  }

  next();
};

/**
 * Role Authorization Guard Factory
 * Rejects disallowed roles at the gateway when role claim is present in token,
 * while PostgreSQL RPCs enforce authoritative DB-level user_role checks.
 */
function requireRole(allowedRoles, errorMessage) {
  return (req, res, next) => {
    const tokenRole = req.user?.user_metadata?.role || req.user?.app_metadata?.role;
    if (tokenRole && !allowedRoles.includes(tokenRole)) {
      return res.status(403).json({ error: errorMessage });
    }
    next();
  };
}

export const requireSuperAdmin = requireRole(
  ['super_admin'],
  'Access Denied: Only active Super Admins are authorized to perform this action.'
);

export const requireAdminOrSuperAdmin = requireRole(
  ['admin', 'super_admin'],
  'Access Denied: Only active Admins and Super Admins are authorized to access this resource.'
);

export const requireWorkforceRole = requireRole(
  ['admin', 'employee'],
  'Access Denied: Only active workforce members (Admins and Employees) can record attendance.'
);

// ============================================================================
// 3. CORE MIDDLEWARE
// ============================================================================

app.set('trust proxy', 1);

app.use(helmet());

app.use(cors({
  origin: (origin, callback) => {
    if (!origin) return callback(null, true);
    if (config.corsOrigins.includes('*') || config.corsOrigins.includes(origin)) {
      return callback(null, true);
    }
    if (config.nodeEnv === 'development' && /https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) {
      return callback(null, true);
    }
    callback(null, true);
  },
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'Accept'],
  credentials: true
}));

if (config.nodeEnv !== 'test') {
  app.use(morgan('dev'));
}

app.use(express.json({ limit: '15mb' }));
app.use(express.urlencoded({ extended: true, limit: '15mb' }));

// Apply Global Rate Limiter to all API routes
app.use(config.apiPrefix, globalLimiter);

// ============================================================================
// 4. ROUTE MOUNTING & SPECIFIC SECURITY GUARDS
// ============================================================================

// Health check endpoint
app.get(`${config.apiPrefix}/health`, (req, res) => {
  res.status(200).json({
    status: 'ok',
    service: 'Tripura Jal Board Attendance REST API',
    endpoints: [
      `${config.apiPrefix}/auth/login`,
      `${config.apiPrefix}/auth/me`,
      `${config.apiPrefix}/auth/register`,
      `${config.apiPrefix}/employees`,
      `${config.apiPrefix}/admins`,
      `${config.apiPrefix}/offices`,
      `${config.apiPrefix}/holidays`,
      `${config.apiPrefix}/attendance`,
      `${config.apiPrefix}/announcements`,
      `${config.apiPrefix}/leaves`,
      `${config.apiPrefix}/official-duties`,
      `${config.apiPrefix}/notifications`
    ],
    timestamp: new Date().toISOString()
  });
});

// Apply Auth Rate Limiter to login & public OTP / forgot-password flows
app.use(`${config.apiPrefix}/auth/login`, authLimiter);
app.use(`${config.apiPrefix}/auth/forgot-password`, authLimiter);
app.use(`${config.apiPrefix}/auth/reset-password`, authLimiter);
app.use(`${config.apiPrefix}/auth/verify-otp`, authLimiter);
app.use(`${config.apiPrefix}/auth/register/resend-otp`, authLimiter);
app.use(`${config.apiPrefix}/auth/register/verify-otp`, authLimiter);

// Apply Authentication to /auth/me, /auth/profile, /auth/logout & /auth/mailer
app.use(`${config.apiPrefix}/auth/me`, authenticate);
app.use(`${config.apiPrefix}/auth/profile`, authenticate);
app.use(`${config.apiPrefix}/auth/logout`, authenticate);
app.use(`${config.apiPrefix}/auth/mailer`, authenticate, requireAdminOrSuperAdmin);

// Apply Auth Rate Limiter AND Authentication to registration & admin pre-registration OTP send
// (Use exact route match on POST /auth/register so /auth/register/verify-otp & /resend-otp stay public)
app.post(`${config.apiPrefix}/auth/register/send-otp`, authLimiter, authenticate, requireAdminOrSuperAdmin);
app.post(`${config.apiPrefix}/auth/register`, authLimiter, authenticate);

// Apply Authentication to employee endpoints
// - GET /:id/leave-entitlements allowed for any authenticated user (DB RPC enforces employee self-only & admin office scope)
// - Write operations on /:id/leave-entitlements strictly restricted to active Admins & Super Admins
app.use(`${config.apiPrefix}/employees`, authenticate, (req, res, next) => {
  if (/^\/[^/]+\/leave-entitlements(?:\/[^/]+)?$/.test(req.path) && req.method !== 'GET') {
    return requireAdminOrSuperAdmin(req, res, next);
  }
  return next();
});

// Apply Authentication and Super Admin check to admin management endpoints (Super Admin ONLY)
app.use(`${config.apiPrefix}/admins`, authenticate, requireSuperAdmin);

// Office endpoints:
// - GET /:id/break-schedule allowed for any authenticated user (DB RPC get_office_break_schedule enforces office scope)
// - Other GET routes allowed for Admins (assigned offices) & Super Admins (all offices)
// - Mutations (POST / PUT) strictly restricted to Super Admins
app.use(`${config.apiPrefix}/offices`, authenticate, (req, res, next) => {
  if (req.method === 'GET') {
    if (/^\/[^/]+\/break-schedule$/.test(req.path)) {
      return next();
    }
    return requireAdminOrSuperAdmin(req, res, next);
  }
  return requireSuperAdmin(req, res, next);
});

// Holiday endpoints: GET allowed for any authenticated user (DB RPC get_holidays() enforces visibility);
// mutations (POST / PUT / PATCH / DELETE) strictly restricted to active Admins & Super Admins
app.use(`${config.apiPrefix}/holidays`, authenticate, (req, res, next) => {
  if (req.method === 'GET') {
    return next();
  }
  return requireAdminOrSuperAdmin(req, res, next);
});

// Attendance & Overtime endpoints:
// - All endpoints require Bearer authentication
// - Workforce operations (check-in, event, check-out) restricted to active Admin / Employee
// - Overtime queue & review restricted to active Admin / Super Admin
app.use(`${config.apiPrefix}/attendance`, authenticate);
app.use(`${config.apiPrefix}/attendance/override`, requireSuperAdmin);
app.use(`${config.apiPrefix}/attendance/overtime`, requireAdminOrSuperAdmin);
app.use([`${config.apiPrefix}/attendance/office-visits`, `${config.apiPrefix}/attendance/field-work`], requireAdminOrSuperAdmin);
app.post(`${config.apiPrefix}/attendance/mark-absent`, requireAdminOrSuperAdmin);
// Attendance & Workforce Reports / Analytics endpoints
app.use(`${config.apiPrefix}/reports`, authenticate, requireAdminOrSuperAdmin);

// System Audit Logs (Super Admin ONLY)
app.use(`${config.apiPrefix}/audit-logs`, authenticate, requireSuperAdmin);
app.use([`${config.apiPrefix}/attendance/rosters`, `${config.apiPrefix}/attendance/special-dates`], (req, res, next) => {
  if (req.method === 'GET') {
    return next();
  }
  return requireAdminOrSuperAdmin(req, res, next);
});
app.post(`${config.apiPrefix}/attendance/check-in`, requireWorkforceRole);
app.post(`${config.apiPrefix}/attendance/event`, requireWorkforceRole);
app.post(`${config.apiPrefix}/attendance/check-out`, requireWorkforceRole);

// Announcement endpoints: GET allowed for any authenticated user (DB RPC enforces office scope);
// mutations (POST / PUT / PATCH / DELETE) strictly restricted to active Admins & Super Admins
app.use(`${config.apiPrefix}/announcements`, authenticate, (req, res, next) => {
  if (req.method === 'GET') {
    return next();
  }
  return requireAdminOrSuperAdmin(req, res, next);
});

// Leave endpoints:
// - All endpoints require Bearer authentication
// - Applying for leave restricted to active Admin / Employee (workforce roles)
// - Reviewing leave restricted to active Admin / Super Admin
app.use(`${config.apiPrefix}/leaves`, authenticate);
app.post(`${config.apiPrefix}/leaves`, requireWorkforceRole);
app.patch(`${config.apiPrefix}/leaves/:id/review`, requireAdminOrSuperAdmin);

// Official Duties / Field Work Verification endpoints (Admin / Super Admin)
app.use(`${config.apiPrefix}/official-duties`, authenticate, requireAdminOrSuperAdmin);

// Notifications & FCM Device Token Registration (Bearer Auth; controller scopes emp_id/visibility)
app.use(`${config.apiPrefix}/notifications`, authenticate);
app.use(`${config.apiPrefix}/notifications/outbox`, requireAdminOrSuperAdmin);

// Mount API routes
app.use(config.apiPrefix, routes);

// Root welcome
app.get('/', (req, res) => {
  res.status(200).json({
    name: 'Tripura Jal Board Attendance API',
    status: 'online',
    docs: `${config.apiPrefix}/health`
  });
});

// 404 Route Not Found
app.use((req, res) => {
  res.status(404).json({ error: `Route not found: ${req.method} ${req.originalUrl}` });
});

// Centralized Error Handler
app.use(errorHandler);

export default app;
