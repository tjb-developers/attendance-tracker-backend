# attendance-tracker-backend

# Tripura Jal Board Attendance System — Backend REST API

Streamlined Node.js & Express REST API integrated directly with Supabase PostgreSQL RPC functions:
1. `get_login_profile()`
2. `register_user_profile(p_auth_user_id, p_emp_name, p_emp_email, p_role, p_emp_phone)`

---

## 🏛️ Architecture Overview

- **No Services Layer**: All Supabase Auth and RPC functions (`get_login_profile`, `register_user_profile`) are called directly inside `src/controllers/authController.js`.
- **Validation in Middleware**: Centralized schema validation using **Joi** located in [`src/middleware/validate.js`](file:///c:/CODES/TJB%20Admin%20Panel/attendence%20app%20backend/src/middleware/validate.js).
- **Security in `app.js`**: Both **Authentication** (`authenticate`) and **Rate Limiting** (`globalLimiter`, `authLimiter`) are defined and enforced directly in [`src/app.js`](file:///c:/CODES/TJB%20Admin%20Panel/attendence%20app%20backend/src/app.js).
- **Lean Route Footprint**: Only the two active RPC-backed endpoints are mounted:
  - `POST /api/v1/auth/login`
  - `POST /api/v1/auth/register`

---

## 🚀 Quick Start

### 1. Install Dependencies
```bash
cd "c:\CODES\TJB Admin Panel\attendence app backend"
npm install
```

### 2. Environment Configuration
Check your `.env` file:
```env
PORT=8000
NODE_ENV=development
API_PREFIX=/api/v1
CORS_ORIGIN=http://localhost:3000,http://localhost:5173

SUPABASE_URL=https://<your-project-ref>.supabase.co
SUPABASE_SERVICE_ROLE_KEY=<your-supabase-service-role-key>
```

### 3. Start Server
```bash
# Start server
npm start

# Or with live reload
npm run dev
```

### 4. Run Test Suite
```bash
npm test
```

---

## 📡 API Reference & Validation

### 1. User Sign In
* **Endpoint**: `POST /api/v1/auth/login`
* **Access**: Public (guarded by `authLimiter` in `app.js`)
* **Validation (Joi)**:
  * `email`: String, valid email format, max 254 chars, required
  * `password`: String, min 6 chars, max 100 chars, required
* **Flow**:
  1. Authenticates against Supabase Auth: `supabase.auth.signInWithPassword({ email, password })`.
  2. With the authenticated session token, directly calls the PostgreSQL RPC `get_login_profile()`.
  3. Returns `{ success: true, token, user }`.

### 2. User Registration
* **Endpoint**: `POST /api/v1/auth/register`
* **Access**: Authenticated (`authenticate` in `app.js` requires `Authorization: Bearer <token>`) + `authLimiter`
* **Validation (Joi)**:
  * `emp_name`: String, 2 to 150 chars, required
  * `email`: String, valid email format, max 254 chars, required
  * `role`: String, `'employee'` or `'admin'`, default `'employee'`
  * `emp_phone`: String, 10 to 15 digits optionally prefixed with `+`, optional
  * `password` OR `auth_user_id`: Either password (to create auth user) or pre-existing UUID is required
* **Flow**:
  1. Resolves/creates the user in Supabase Auth.
  2. Using the caller's JWT token, directly invokes the PostgreSQL RPC:
     `register_user_profile(p_auth_user_id, p_emp_name, p_emp_email, p_role, p_emp_phone)`.
  3. The RPC verifies caller is an active `admin` or `super_admin`, registers the `Employee` and `User` records, and returns the newly provisioned profile.

---

## Netlify Deployment (Serverless Functions)

This repository includes Netlify Functions configuration (`netlify.toml` and `netlify/functions/`) so the Express API can be hosted directly on Netlify alongside the frontend (`https://attendancetracker.tripurajalboard.com/`):

- `netlify/functions/api.mjs`: Wraps Express (`src/app.js`) using `serverless-http`.
- `netlify/functions/outbox-worker.mjs`: Scheduled every minute (`* * * * *`) to flush notification outbox items.
- `netlify/functions/absent-sweep.mjs`: Scheduled daily at `18:29 UTC` (`23:59 IST`) to run the absent sweep.
- `netlify.toml`: Routes all incoming paths (`/*`) to `/.netlify/functions/api/:splat` via a `200` rewrite rule.

### Required Environment Variables in Netlify
Configure all variables from `.env.example` in **Site settings → Environment variables** (at minimum `NODE_ENV=production`, `API_PREFIX=/api/v1`, `CORS_ORIGIN=https://attendancetracker.tripurajalboard.com`, `JWT_SECRET`, `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, and `SMTP_*` variables).
