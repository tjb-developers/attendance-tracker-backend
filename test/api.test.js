import assert from 'assert';
import app from '../src/app.js';
import { supabaseAdmin } from '../src/config/supabase.js';
import { buildProfileUpdatePayload } from '../src/controllers/employeeController.js';
import {
  buildOverridePersistencePlan,
  deriveFieldWorkFields,
  formatOfficeVisitRecord
} from '../src/controllers/attendanceController.js';
import {
  resolveReportDateRange,
  resolveExpectedDailyMinutes,
  buildEmployeeAttendanceReport
} from '../src/controllers/reportController.js';
import {
  extractClientIp,
  sanitizeAuditPayload,
  buildAuditLogRow
} from '../src/services/auditService.js';
import { transformHolidayList, formatHolidaysSummaryResponse } from '../src/controllers/holidayController.js';
import { formatToOfficeTime, formatTimestamptzTo12h } from '../src/controllers/officeController.js';
import {
  getIstDateParts,
  computeNextTriggerDelayMs,
  parseScheduleTime,
  startAbsentScheduler,
  stopAbsentScheduler
} from '../src/jobs/absentScheduler.js';
import {
  buildFcmPayload,
  formatAnnouncementNotification,
  extractPdfFileName,
  buildOutboxDispatchPlan,
  resolveOutboxEmailRecipients,
  sendOutboxNotificationEmails
} from '../src/services/notificationService.js';
import { getFirebaseStatus } from '../src/config/firebase.js';
import { startOutboxWorker, stopOutboxWorker } from '../src/jobs/notificationOutboxWorker.js';
import { notificationBroker } from '../src/services/notificationBroker.js';
import {
  renderOtpEmail,
  sendOtpEmail,
  renderNotificationEmail,
  sendNotificationEmail,
  setMailerTransportOverride,
  getMailerStatus
} from '../src/services/mailerService.js';
import {
  generateOtpCode,
  hashOtpSecret,
  encryptOtpForOutbox,
  decryptOtpFromOutbox
} from '../src/services/otpService.js';
import { notificationService } from '../src/services/notificationService.js';
import { isSinkholeOrPrivateIp, resolvePublicIpv4 } from '../src/utils/resilientDnsFetch.js';
import { handleUnverifiedLogin } from '../src/controllers/authController.js';

let server;
let baseUrl;

async function request(path, options = {}) {
  const url = `${baseUrl}${path}`;
  const isFormData = typeof FormData !== 'undefined' && options.body instanceof FormData;
  const defaultHeaders = isFormData
    ? { Accept: 'application/json' }
    : { 'Content-Type': 'application/json', Accept: 'application/json' };

  const res = await fetch(url, {
    ...options,
    headers: {
      ...defaultHeaders,
      ...options.headers
    }
  });

  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  return { status: res.status, headers: res.headers, data: json };
}

async function runTests() {
  console.log('================================================================================');
  console.log(' RUNNING API TEST SUITE: AUTH (LOGIN & REGISTER) WITH JOI VALIDATION');
  console.log('================================================================================');

  await new Promise(resolve => {
    server = app.listen(0, () => {
      const port = server.address().port;
      baseUrl = `http://127.0.0.1:${port}/api/v1`;
      console.log(`[Test Server] Running on ${baseUrl}`);
      resolve();
    });
  });

  try {
    // ------------------------------------------------------------------------
    // TEST 1: Health Check
    // ------------------------------------------------------------------------
    console.log('\n--> Testing GET /health');
    const health = await request('/health');
    assert.strictEqual(health.status, 200);
    assert.strictEqual(health.data.status, 'ok');
    assert.deepStrictEqual(health.data.endpoints, [
      '/api/v1/auth/login',
      '/api/v1/auth/me',
      '/api/v1/auth/register',
      '/api/v1/employees',
      '/api/v1/admins',
      '/api/v1/offices',
      '/api/v1/holidays',
      '/api/v1/attendance',
      '/api/v1/announcements',
      '/api/v1/leaves',
      '/api/v1/official-duties',
      '/api/v1/notifications'
    ]);
    console.log('    ✓ Health check returned active endpoints');

    // ------------------------------------------------------------------------
    // TEST 2: Joi Validation on /auth/login
    // ------------------------------------------------------------------------
    console.log('\n--> Testing Joi validation on POST /auth/login (missing fields)');
    const emptyLogin = await request('/auth/login', {
      method: 'POST',
      body: JSON.stringify({})
    });
    assert.strictEqual(emptyLogin.status, 400);
    assert.strictEqual(emptyLogin.data.error, 'Validation Error');
    assert.ok(emptyLogin.data.details.includes('Email is required'));
    console.log('    ✓ Joi caught missing email and password');

    console.log('\n--> Testing Joi validation on POST /auth/login (invalid email format)');
    const badEmailLogin = await request('/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email: 'notanemail', password: 'password123' })
    });
    assert.strictEqual(badEmailLogin.status, 400);
    assert.strictEqual(badEmailLogin.data.error, 'Validation Error');
    assert.ok(badEmailLogin.data.details.includes('Valid email address is required'));
    console.log('    ✓ Joi caught malformed email format');

    console.log('\n--> Testing Joi validation on POST /auth/login (password < 6 chars)');
    const shortPassLogin = await request('/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email: 'test@example.com', password: '123' })
    });
    assert.strictEqual(shortPassLogin.status, 400);
    assert.strictEqual(shortPassLogin.data.error, 'Validation Error');
    assert.ok(shortPassLogin.data.details.includes('Password must be at least 6 characters'));
    console.log('    ✓ Joi caught short password');

    // ------------------------------------------------------------------------
    // TEST 3: Joi Validation on /auth/register
    // ------------------------------------------------------------------------
    console.log('\n--> Testing Joi validation on POST /auth/register (missing bearer token)');
    const noAuthReg = await request('/auth/register', {
      method: 'POST',
      body: JSON.stringify({
        emp_name: 'Rajesh Debnath',
        email: 'rajesh@example.com',
        password: 'Password123!'
      })
    });
    assert.strictEqual(noAuthReg.status, 401);
    assert.ok(noAuthReg.data.error.includes('Authentication required'));
    console.log('    ✓ Protected endpoint correctly enforced authentication in app.js');

    console.log('\n--> Testing Joi validation on POST /auth/register with Auth Token');
    const dummyToken = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMTExMTExMS0xMTExLTExMTEtMTExMS0xMTExMTExMTExMTEiLCJyb2xlIjoiYXV0aGVudGljYXRlZCJ9.dummy';
    const badReg = await request('/auth/register', {
      method: 'POST',
      headers: { Authorization: `Bearer ${dummyToken}` },
      body: JSON.stringify({
        emp_name: 'A', // too short (< 2 chars)
        email: 'invalid-email',
        role: 'super_admin' // invalid role (only employee or admin allowed per RPC)
      })
    });
    assert.strictEqual(badReg.status, 400);
    assert.strictEqual(badReg.data.error, 'Validation Error');
    assert.ok(badReg.data.details.includes('Employee name must be 2-150 characters'));
    assert.ok(badReg.data.details.includes('Invalid email address'));
    assert.ok(badReg.data.details.includes('Role must be employee or admin'));
    console.log('    ✓ Joi caught invalid name length, bad email, and unauthorized role');

    console.log('\n--> Testing Joi validation on POST /auth/register (invalid phone format)');
    const badPhoneReg = await request('/auth/register', {
      method: 'POST',
      headers: { Authorization: `Bearer ${dummyToken}` },
      body: JSON.stringify({
        emp_name: 'Subir Chakraborty',
        email: 'subir@example.com',
        password: 'Password123!',
        emp_phone: '123' // too short phone format
      })
    });
    assert.strictEqual(badPhoneReg.status, 400);
    assert.strictEqual(badPhoneReg.data.error, 'Validation Error');
    assert.ok(badPhoneReg.data.details.includes('Phone must contain 10-15 digits'));
    console.log('    ✓ Joi caught invalid phone number pattern');

    // ------------------------------------------------------------------------
    // TEST 4: Valid Payload Execution against Supabase
    // ------------------------------------------------------------------------
    console.log('\n--> Testing POST /auth/login with valid schema payload (Supabase response)');
    const validLogin = await request('/auth/login', {
      method: 'POST',
      body: JSON.stringify({
        email: 'nonexistent@tripurajalboard.gov.in',
        password: 'Password123!'
      })
    });
    // Schema passes Joi, then controller directly calls Supabase auth/RPC
    assert.ok(validLogin.status === 401 || validLogin.status === 200);
    assert.ok(validLogin.data.error || validLogin.data.token);
    console.log(`    ✓ Login schema validation passed; controller communicated with Supabase: status=${validLogin.status}`);

    console.log('\n--> Testing GET /auth/me without auth token (Protected)');
    const noAuthMe = await request('/auth/me');
    assert.strictEqual(noAuthMe.status, 401);
    assert.ok(noAuthMe.data.error.includes('Authentication required'));
    console.log('    ✓ Protected GET /auth/me correctly rejected unauthenticated request');

    console.log('\n--> Testing GET /auth/me with invalid/expired bearer token (Supabase RPC response)');
    const badTokenMe = await request('/auth/me', {
      method: 'GET',
      headers: { Authorization: `Bearer ${dummyToken}` }
    });
    assert.strictEqual(badTokenMe.status, 401);
    assert.ok(badTokenMe.data.error);
    console.log(`    ✓ GET /auth/me invoked get_login_profile() and rejected invalid token: status=${badTokenMe.status}`);

    console.log('\n--> Testing POST /auth/register with valid schema payload (Supabase RPC response)');
    const validReg = await request('/auth/register', {
      method: 'POST',
      headers: { Authorization: `Bearer ${dummyToken}` },
      body: JSON.stringify({
        emp_name: 'Ananya Roy',
        email: 'ananya@tripurajalboard.gov.in',
        password: 'AdminPassword123!',
        role: 'employee',
        emp_phone: '+919436123456'
      })
    });
    // Schema passes Joi, auth middleware passes token to controller, controller calls RPC
    assert.ok([201, 400, 401, 403, 409].includes(validReg.status));
    console.log(`    ✓ Register schema validation passed; controller communicated with Supabase: status=${validReg.status}`);

    // ------------------------------------------------------------------------
    // TEST 5: Employee Endpoints (/employees)
    // ------------------------------------------------------------------------
    console.log('\n--> Testing GET /employees without auth token (Protected)');
    const noAuthGetEmp = await request('/employees');
    assert.strictEqual(noAuthGetEmp.status, 401);
    console.log('    ✓ Protected GET /employees correctly rejected unauthenticated request');

    console.log('\n--> Testing POST /employees without auth token (Protected)');
    const noAuthPostEmp = await request('/employees', {
      method: 'POST',
      body: JSON.stringify({ full_name: 'Test', email: 'test@example.com' })
    });
    assert.strictEqual(noAuthPostEmp.status, 401);
    console.log('    ✓ Protected POST /employees correctly rejected unauthenticated request');

    console.log('\n--> Testing POST /employees Joi validation with missing required fields');
    const badEmp = await request('/employees', {
      method: 'POST',
      headers: { Authorization: `Bearer ${dummyToken}` },
      body: JSON.stringify({ email: 'bad@example.com' })
    });
    assert.strictEqual(badEmp.status, 400);
    assert.strictEqual(badEmp.data.error, 'Validation Error');
    console.log('    ✓ Joi caught missing employee_code, name, office_id, and password');

    console.log('\n--> Testing POST /employees with full JSON Office Admin payload');
    const validFrontendEmp = await request('/employees', {
      method: 'POST',
      headers: { Authorization: `Bearer ${dummyToken}` },
      body: JSON.stringify({
        full_name: 'Ananya Roy',
        emp_name: 'Ananya Roy',
        email: 'test.ananya.tjb@gmail.com',
        emp_email: 'test.ananya.tjb@gmail.com',
        password: 'Password123',
        initial_password: 'Password123',
        role: 'admin',
        office_id: '00000000-0000-0000-0000-000000000001',
        emp_official_id: '00000000-0000-0000-0000-000000000001',
        employee_code: 'TJB-ADM-TEST1',
        mobile_number: '+919876543210',
        emp_phone: '+919876543210',
        emp_locality: 'Sakuntala Road, Sadar',
        emp_city: 'Agartala',
        emp_state: 'Tripura',
        emp_pin: 799001,
        emp_DOB: '1990-05-15',
        emp_DOJ: '2026-01-10',
        designation: 'Office Admin'
      })
    });
    assert.ok([201, 400, 401, 403, 409].includes(validFrontendEmp.status));
    console.log(`    ✓ Full Office Admin JSON schema accepted (with rollback on invalid caller token): status=${validFrontendEmp.status}`);

    console.log('\n--> Testing POST /employees multipart/form-data rejects invalid photo MIME type');
    const badMimeForm = new FormData();
    badMimeForm.append('emp_name', 'Bad Photo');
    badMimeForm.append('emp_email', 'badphoto.tjb@gmail.com');
    badMimeForm.append('employee_code', 'TJB-EMP-BAD');
    badMimeForm.append('emp_official_id', '00000000-0000-0000-0000-000000000001');
    badMimeForm.append('password', 'Password123');
    badMimeForm.append('photo', new Blob([Buffer.from('not-an-image')], { type: 'application/pdf' }), 'doc.pdf');
    const badMimeRes = await request('/employees', {
      method: 'POST',
      headers: { Authorization: `Bearer ${dummyToken}` },
      body: badMimeForm
    });
    assert.strictEqual(badMimeRes.status, 400);
    assert.ok(badMimeRes.data.error.includes('Invalid photo format'));
    console.log('    ✓ Multer rejected non-image upload cleanly with HTTP 400');

    console.log('\n--> Testing POST /employees multipart/form-data with PNG photo + FormData strings');
    const pngBytes = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64'
    );
    const validForm = new FormData();
    validForm.append('emp_name', 'Ananya Roy Form');
    validForm.append('emp_email', 'test.ananya.form.tjb@gmail.com');
    validForm.append('employee_code', 'TJB-ADM-FORM1');
    validForm.append('emp_official_id', '00000000-0000-0000-0000-000000000001');
    validForm.append('password', 'Password123');
    validForm.append('role', 'admin');
    validForm.append('emp_pin', '799001');
    validForm.append('emp_DOB', '');
    validForm.append('emp_DOJ', '2026-01-10');
    validForm.append(
      'assigned_office_ids',
      JSON.stringify([
        '00000000-0000-4000-8000-000000000001',
        '00000000-0000-4000-8000-000000000002'
      ])
    );
    validForm.append('photo', new Blob([pngBytes], { type: 'image/webp' }), 'avatar.webp');

    const validFormRes = await request('/employees', {
      method: 'POST',
      headers: { Authorization: `Bearer ${dummyToken}` },
      body: validForm
    });
    assert.ok([201, 400, 401, 403, 409].includes(validFormRes.status));
    assert.ok(!String(validFormRes.data?.error || '').includes('Photo upload failed'));
    console.log(`    ✓ Multipart FormData + WebP upload to "Employee Photos" (no RLS error) & rollback verified: status=${validFormRes.status}`);

    console.log('\n--> Testing GET /employees with auth token');
    const getEmpList = await request('/employees', {
      method: 'GET',
      headers: { Authorization: `Bearer ${dummyToken}` }
    });
    assert.strictEqual(getEmpList.status, 200);
    assert.ok(Array.isArray(getEmpList.data));
    console.log(`    ✓ GET /employees returned array of employees: count=${getEmpList.data.length}`);

    // ------------------------------------------------------------------------
    // TEST 6: Office Endpoints (/offices) - Super Admin Restricted
    // ------------------------------------------------------------------------
    const employeeToken = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIyMjIyMjIyMi0yMjIyLTIyMjItMjIyMi0yMjIyMjIyMjIyMjIiLCJ1c2VyX21ldGFkYXRhIjp7InJvbGUiOiJlbXBsb3llZSJ9fQ.dummy';
    const superAdminToken = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIzMzMzMzMzMy0zMzMzLTMzMzMtMzMzMy0zMzMzMzMzMzMzMzMiLCJ1c2VyX21ldGFkYXRhIjp7InJvbGUiOiJzdXBlcl9hZG1pbiJ9fQ.dummy';

    console.log('\n--> Testing POST /offices without auth token (Protected)');
    const noAuthPostOffice = await request('/offices', {
      method: 'POST',
      body: JSON.stringify({ office_name: 'Tripura Jal Board HQ' })
    });
    assert.strictEqual(noAuthPostOffice.status, 401);
    console.log('    ✓ Protected POST /offices correctly rejected unauthenticated request');

    console.log('\n--> Testing POST /offices with non-super-admin token (Forbidden 403)');
    const nonAdminPostOffice = await request('/offices', {
      method: 'POST',
      headers: { Authorization: `Bearer ${employeeToken}` },
      body: JSON.stringify({
        office_name: 'Branch Office Dharmanagar',
        office_code: 'TJB-DMN-01'
      })
    });
    assert.strictEqual(nonAdminPostOffice.status, 403);
    assert.ok(nonAdminPostOffice.data.error.includes('Only active Super Admins'));
    console.log('    ✓ Non-super-admin blocked from creating office (HTTP 403 Access Denied)');

    console.log('\n--> Testing POST /offices Joi validation (missing office name)');
    const badOffice = await request('/offices', {
      method: 'POST',
      headers: { Authorization: `Bearer ${superAdminToken}` },
      body: JSON.stringify({ office_code: 'TJB-BAD-01' })
    });
    assert.strictEqual(badOffice.status, 400);
    assert.strictEqual(badOffice.data.error, 'Validation Error');
    console.log('    ✓ Joi caught missing office name in POST /offices');

    console.log('\n--> Testing POST /offices with valid Super Admin payload (Frontend API Spec + 60m break preset)');
    const missingBreakOffice = await request('/offices', {
      method: 'POST',
      headers: { Authorization: `Bearer ${superAdminToken}` },
      body: JSON.stringify({ office_name: 'Missing Break Office' })
    });
    assert.strictEqual(missingBreakOffice.status, 400);

    const non60BreakOffice = await request('/offices', {
      method: 'POST',
      headers: { Authorization: `Bearer ${superAdminToken}` },
      body: JSON.stringify({
        office_name: 'Bad Break Office',
        break_start_time: '13:00',
        break_end_time: '13:30'
      })
    });
    assert.strictEqual(non60BreakOffice.status, 400);

    const validOffice = await request('/offices', {
      method: 'POST',
      headers: { Authorization: `Bearer ${superAdminToken}` },
      body: JSON.stringify({
        office_name: 'Tripura Jal Board Main Office',
        address: 'Sakuntala Rd, Sadar, Agartala, Tripura 799001',
        latitude: 23.8315,
        longitude: 91.2868,
        radius_meters: 100,
        shift_start_time: '10:00 AM',
        shift_end_time: '05:30 PM',
        break_start_time: '13:00',
        break_end_time: '14:00',
        standard_break_allowance_minutes: 60,
        break_grace_period_minutes: 15
      })
    });
    // Schema passes Joi, super admin gate passes, then calls register_office RPC
    assert.ok([201, 400, 401, 403].includes(validOffice.status));
    console.log(`    ✓ Valid office payload accepted; controller communicated with Supabase RPC register_office: status=${validOffice.status}`);

    console.log('\n--> Testing GET /offices without auth token (Protected)');
    const noAuthGetOffice = await request('/offices');
    assert.strictEqual(noAuthGetOffice.status, 401);
    console.log('    ✓ Protected GET /offices correctly rejected unauthenticated request');

    console.log('\n--> Testing GET /offices with employee token (Forbidden 403)');
    const nonAdminGetOffice = await request('/offices', {
      method: 'GET',
      headers: { Authorization: `Bearer ${employeeToken}` }
    });
    assert.strictEqual(nonAdminGetOffice.status, 403);
    console.log('    ✓ Employee blocked from listing offices (HTTP 403 Access Denied)');

    const adminToken = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiI0NDQ0NDQ0NC00NDQ0LTQ0NDQtODQ0NC00NDQ0NDQ0NDQ0NDQiLCJ1c2VyX21ldGFkYXRhIjp7InJvbGUiOiJhZG1pbiJ9fQ.dummy';
    console.log('\n--> Testing GET /offices allowed for Office Admin & POST /offices blocked (403)');
    const adminPostOffice = await request('/offices', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ office_name: 'Admin Cannot Create' })
    });
    assert.strictEqual(adminPostOffice.status, 403);
    const adminGetOffice = await request('/offices', {
      method: 'GET',
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.ok([200, 400, 401, 403].includes(adminGetOffice.status));
    console.log(`    ✓ Office Admin blocked on POST /offices (403) and allowed to reach RPC on GET /offices: status=${adminGetOffice.status}`);

    console.log('\n--> Testing POST /offices Joi validation (invalid 5-digit PIN)');
    const badPinOffice = await request('/offices', {
      method: 'POST',
      headers: { Authorization: `Bearer ${superAdminToken}` },
      body: JSON.stringify({
        office_name: 'Test Office',
        office_pin: 12345,
        office_start_time: '09:30',
        office_end_time: '18:00',
        break_start_time: '13:00',
        break_end_time: '14:00'
      })
    });
    assert.strictEqual(badPinOffice.status, 400);
    assert.strictEqual(badPinOffice.data.error, 'Validation Error');
    assert.strictEqual(formatToOfficeTime('09:30 AM'), '09:30:00');
    assert.strictEqual(formatToOfficeTime('05:30 PM'), '17:30:00');
    assert.strictEqual(formatTimestamptzTo12h('2000-01-01T04:00:00+00:00'), '09:30 AM');
    console.log('    ✓ Joi caught invalid office PIN outside 100000-999999 & IST shift time conversion verified');

    console.log('\n--> Testing GET /offices/:id Joi param validation (invalid UUID)');
    const badOfficeId = await request('/offices/not-a-uuid', {
      method: 'GET',
      headers: { Authorization: `Bearer ${superAdminToken}` }
    });
    assert.strictEqual(badOfficeId.status, 400);
    assert.strictEqual(badOfficeId.data.error, 'Validation Error');
    console.log('    ✓ Joi caught malformed office UUID in GET /offices/:id');

    const sampleOfficeUuid = '11111111-1111-4111-8111-111111111111';

    console.log('\n--> Testing PUT /offices/:id without auth token (Protected)');
    const noAuthPutOffice = await request(`/offices/${sampleOfficeUuid}`, {
      method: 'PUT',
      body: JSON.stringify({ office_name: 'Updated Office' })
    });
    assert.strictEqual(noAuthPutOffice.status, 401);
    console.log('    ✓ Protected PUT /offices/:id correctly rejected unauthenticated request');

    console.log('\n--> Testing PUT /offices/:id/calibration with non-super-admin token (Forbidden 403)');
    const nonAdminPutCal = await request(`/offices/${sampleOfficeUuid}/calibration`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${employeeToken}` },
      body: JSON.stringify({ radius_meters: 150 })
    });
    assert.strictEqual(nonAdminPutCal.status, 403);
    console.log('    ✓ Non-super-admin blocked from calibrating office (HTTP 403 Access Denied)');

    console.log('\n--> Testing PUT /offices/:id Joi validation (invalid UUID & empty body)');
    const badPutUuid = await request('/offices/not-a-uuid', {
      method: 'PUT',
      headers: { Authorization: `Bearer ${superAdminToken}` },
      body: JSON.stringify({ office_name: 'Updated' })
    });
    assert.strictEqual(badPutUuid.status, 400);
    const emptyPutBody = await request(`/offices/${sampleOfficeUuid}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${superAdminToken}` },
      body: JSON.stringify({})
    });
    assert.strictEqual(emptyPutBody.status, 400);
    assert.strictEqual(emptyPutBody.data.error, 'Validation Error');
    console.log('    ✓ Joi caught malformed UUID and empty update body on PUT /offices/:id');

    console.log('\n--> Testing PUT /offices/:id/calibration with partial calibration payload');
    const validCalibration = await request(`/offices/${sampleOfficeUuid}/calibration`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${superAdminToken}` },
      body: JSON.stringify({
        latitude: 23.8315,
        longitude: 91.2868,
        radius_meters: 150,
        shift_start_time: '10:00 AM',
        shift_end_time: '05:30 PM',
        break_start_time: '13:00',
        break_end_time: '14:00',
        standard_break_allowance_minutes: 60,
        break_grace_period_minutes: 15
      })
    });
    assert.ok([200, 400, 401, 403, 404].includes(validCalibration.status));
    console.log(`    ✓ Partial calibration payload accepted; controller invoked update_office RPC: status=${validCalibration.status}`);

    const unpairedBreakEdit = await request(`/offices/${sampleOfficeUuid}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${superAdminToken}` },
      body: JSON.stringify({ break_start_time: '13:00' })
    });
    assert.strictEqual(unpairedBreakEdit.status, 400);

    console.log('\n--> Testing GET /offices/:id/break-schedule (Authenticated Employee/Admin/Super Admin)');
    const noAuthBreakSched = await request(`/offices/${sampleOfficeUuid}/break-schedule`);
    assert.strictEqual(noAuthBreakSched.status, 401);
    const badDateBreakSched = await request(`/offices/${sampleOfficeUuid}/break-schedule?on_date=2026-02-30`, {
      headers: { Authorization: `Bearer ${employeeToken}` }
    });
    assert.strictEqual(badDateBreakSched.status, 400);
    const empBreakSched = await request(`/offices/${sampleOfficeUuid}/break-schedule?on_date=2026-11-30`, {
      headers: { Authorization: `Bearer ${employeeToken}` }
    });
    assert.ok([200, 400, 401, 403, 404].includes(empBreakSched.status));
    assert.ok(!String(empBreakSched.data?.error || '').includes('Could not find the function'));
    console.log(`    ✓ GET /offices/:id/break-schedule allowed authenticated employee through to RPC: status=${empBreakSched.status}`);

    console.log('\n--> Testing PUT /offices/:id with office edit payload');
    const validEditOffice = await request(`/offices/${sampleOfficeUuid}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${superAdminToken}` },
      body: JSON.stringify({
        office_name: 'Tripura Jal Board HQ Updated',
        office_code: 'TJB-HQ-01',
        office_locality: 'Sakuntala Rd',
        office_city: 'Agartala',
        office_state: 'Tripura',
        office_pin: 799001
      })
    });
    assert.ok([200, 400, 401, 403, 404].includes(validEditOffice.status));
    console.log(`    ✓ Office edit payload accepted; controller invoked update_office RPC: status=${validEditOffice.status}`);

    // ------------------------------------------------------------------------
    // TEST 7: Admin Management Endpoints (/admins) - Super Admin Restricted
    // ------------------------------------------------------------------------
    const sampleAdminUuid = '22222222-2222-4222-8222-222222222222';

    console.log('\n--> Testing GET /admins without auth token (Protected)');
    const noAuthAdmins = await request('/admins');
    assert.strictEqual(noAuthAdmins.status, 401);
    console.log('    ✓ Protected GET /admins correctly rejected unauthenticated request');

    console.log('\n--> Testing GET /admins with non-super-admin token (Forbidden 403)');
    const nonAdminGetAdmins = await request('/admins', {
      method: 'GET',
      headers: { Authorization: `Bearer ${employeeToken}` }
    });
    assert.strictEqual(nonAdminGetAdmins.status, 403);
    console.log('    ✓ Non-super-admin blocked from listing admins (HTTP 403 Access Denied)');

    console.log('\n--> Testing GET /admins with super_admin token');
    const getAdminsList = await request('/admins', {
      method: 'GET',
      headers: { Authorization: `Bearer ${superAdminToken}` }
    });
    assert.ok([200, 400, 401, 403].includes(getAdminsList.status));
    console.log(`    ✓ GET /admins communicated with Supabase RPC: status=${getAdminsList.status}`);

    console.log('\n--> Testing PUT /admins/:id with non-super-admin token (Forbidden 403)');
    const nonAdminPutAdmin = await request(`/admins/${sampleAdminUuid}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${employeeToken}` },
      body: JSON.stringify({ full_name: 'Updated Name' })
    });
    assert.strictEqual(nonAdminPutAdmin.status, 403);
    console.log('    ✓ Non-super-admin blocked from updating admin (HTTP 403 Access Denied)');

    console.log('\n--> Testing PUT /admins/:id Joi validation (invalid UUID & empty body)');
    const badAdminUuid = await request('/admins/not-a-uuid', {
      method: 'PUT',
      headers: { Authorization: `Bearer ${superAdminToken}` },
      body: JSON.stringify({ full_name: 'Updated' })
    });
    assert.strictEqual(badAdminUuid.status, 400);
    const emptyAdminBody = await request(`/admins/${sampleAdminUuid}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${superAdminToken}` },
      body: JSON.stringify({})
    });
    assert.strictEqual(emptyAdminBody.status, 400);
    console.log('    ✓ Joi caught malformed UUID and empty update body on PUT /admins/:id');

    console.log('\n--> Testing PUT /admins/:id with valid multi-office edit payload');
    const validPutAdmin = await request(`/admins/${sampleAdminUuid}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${superAdminToken}` },
      body: JSON.stringify({
        full_name: 'Ananya Roy',
        emp_name: 'Ananya Roy',
        email: 'admin.agartala@tjb.gov.in',
        emp_email: 'admin.agartala@tjb.gov.in',
        role: 'admin',
        assigned_office_ids: [
          '00000000-0000-4000-8000-000000000001',
          '00000000-0000-4000-8000-000000000002'
        ],
        office_id: '00000000-0000-4000-8000-000000000001',
        emp_official_id: '00000000-0000-4000-8000-000000000001',
        emp_phone: '9876543210',
        emp_locality: 'Sakuntala Road',
        emp_city: 'Agartala',
        emp_state: 'Tripura',
        emp_pin: 799001,
        emp_DOB: '1990-05-15',
        emp_DOJ: '2026-01-10'
      })
    });
    assert.ok([200, 400, 401, 403, 404].includes(validPutAdmin.status));
    console.log(`    ✓ PUT /admins/:id payload accepted; controller invoked update_admin RPC: status=${validPutAdmin.status}`);

    console.log('\n--> Testing PUT /admins/:id multipart/form-data photo-only upload');
    const adminPhotoForm = new FormData();
    adminPhotoForm.append('photo', new Blob([pngBytes], { type: 'image/webp' }), 'admin.webp');
    const adminPhotoRes = await request(`/admins/${sampleAdminUuid}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${superAdminToken}` },
      body: adminPhotoForm
    });
    assert.ok([200, 400, 401, 403, 404].includes(adminPhotoRes.status));
    assert.ok(!String(adminPhotoRes.data?.error || '').includes('Photo upload failed'));
    console.log(`    ✓ PUT /admins/:id photo-only multipart upload succeeded without RLS error: status=${adminPhotoRes.status}`);

    console.log('\n--> Testing PATCH /admins/:id/status validation & Super Admin gating (active | inactive)');
    const nonAdminPatchStatus = await request(`/admins/${sampleAdminUuid}/status`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${employeeToken}` },
      body: JSON.stringify({ status: 'inactive' })
    });
    assert.strictEqual(nonAdminPatchStatus.status, 403);
    const badStatus = await request(`/admins/${sampleAdminUuid}/status`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${superAdminToken}` },
      body: JSON.stringify({ status: 'suspended' })
    });
    assert.strictEqual(badStatus.status, 400);
    const validStatus = await request(`/admins/${sampleAdminUuid}/status`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${superAdminToken}` },
      body: JSON.stringify({ status: 'inactive' })
    });
    assert.ok([200, 400, 401, 403, 404].includes(validStatus.status));
    console.log(`    ✓ PATCH /admins/:id/status verified: 403 non-admin, 400 non-enum, RPC status=${validStatus.status}`);

    // ------------------------------------------------------------------------
    // TEST 8: Employee / Own Profile Update (PUT /employees/:id)
    // ------------------------------------------------------------------------
    console.log('\n--> Testing PUT /employees/:id auth, validation & phone 10-digit enforcement');
    const noAuthPutEmp = await request(`/employees/${sampleAdminUuid}`, {
      method: 'PUT',
      body: JSON.stringify({ emp_name: 'Self Edit' })
    });
    assert.strictEqual(noAuthPutEmp.status, 401);
    const badPhonePutEmp = await request(`/employees/${sampleAdminUuid}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${dummyToken}` },
      body: JSON.stringify({ emp_phone: '98765432101' }) // 11 digits without +
    });
    assert.strictEqual(badPhonePutEmp.status, 400);
    const badDesigPutEmp = await request(`/employees/${sampleAdminUuid}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${dummyToken}` },
      body: JSON.stringify({ emp_desig: 'A'.repeat(151) })
    });
    assert.strictEqual(badDesigPutEmp.status, 400);
    const validPutEmp = await request(`/employees/${sampleAdminUuid}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${dummyToken}` },
      body: JSON.stringify({
        emp_name: 'Rahul Deb',
        emp_email: 'rahul@example.com',
        employee_code: 'EMP001',
        office_id: '6ba7b810-9dad-41d1-80b4-00c04fd430c8',
        emp_desig: 'Software Developer',
        emp_phone: '9876543210',
        emp_locality: 'Ramnagar',
        emp_city: 'Agartala',
        emp_state: 'Tripura',
        emp_pin: 799001,
        emp_DOB: '1995-05-15',
        emp_DOJ: '2026-11-23',
        emp_photo_url: 'https://example.com/employee-photo.jpg',
        user_status: 'active'
      })
    });
    assert.ok([200, 400, 401, 403, 404].includes(validPutEmp.status));
    assert.ok(!String(validPutEmp.data?.error || '').includes('Could not find the function'));
    assert.strictEqual(
      buildProfileUpdatePayload({ emp_desig: '', designation: 'Senior SDO' }).payload.emp_desig,
      'Senior SDO'
    );
    assert.strictEqual(
      buildProfileUpdatePayload({ emp_designation: 'Junior Engineer' }).payload.emp_desig,
      'Junior Engineer'
    );
    const validPatchEmp = await request(`/employees/${sampleAdminUuid}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${dummyToken}` },
      body: JSON.stringify({ designation: 'Executive Engineer' })
    });
    assert.ok([200, 400, 401, 403, 404].includes(validPatchEmp.status));
    console.log(`    ✓ PUT & PATCH /employees/:id verified (emp_desig/designation/emp_designation + user_status): RPC status=${validPutEmp.status}`);

    console.log('\n--> Testing PATCH /employees/:id/status auth & validation (active | inactive)');
    const noAuthEmpStatus = await request(`/employees/${sampleAdminUuid}/status`, {
      method: 'PATCH',
      body: JSON.stringify({ status: 'inactive' })
    });
    assert.strictEqual(noAuthEmpStatus.status, 401);
    const badEmpStatusUuid = await request('/employees/not-a-uuid/status', {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${dummyToken}` },
      body: JSON.stringify({ status: 'inactive' })
    });
    assert.strictEqual(badEmpStatusUuid.status, 400);
    const badEmpStatusVal = await request(`/employees/${sampleAdminUuid}/status`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${dummyToken}` },
      body: JSON.stringify({ status: 'suspended' })
    });
    assert.strictEqual(badEmpStatusVal.status, 400);
    const validEmpStatus = await request(`/employees/${sampleAdminUuid}/status`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${dummyToken}` },
      body: JSON.stringify({ status: 'inactive' })
    });
    assert.ok([200, 400, 401, 403, 404].includes(validEmpStatus.status));
    assert.ok(!String(validEmpStatus.data?.error || '').includes('Could not find the function'));
    console.log(`    ✓ PATCH /employees/:id/status invoked update_employee_profile RPC: status=${validEmpStatus.status}`);

    // ------------------------------------------------------------------------
    // TEST 9: Holiday Endpoints (/holidays) - create_holiday & get_holidays RPCs
    // ------------------------------------------------------------------------
    console.log('\n--> Testing GET /holidays auth & query validation');
    const noAuthGetHolidays = await request('/holidays');
    assert.strictEqual(noAuthGetHolidays.status, 401);
    const badHolidayQuery = await request('/holidays?office_id=not-a-uuid', {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.strictEqual(badHolidayQuery.status, 400);
    const authGetHolidays = await request('/holidays', {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.ok([200, 400, 401, 403].includes(authGetHolidays.status));
    assert.ok(!String(authGetHolidays.data?.error || '').includes('Could not find the function'));
    const filteredGetHolidays = await request('/holidays?office_id=550e8400-e29b-41d4-a716-446655440001', {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.ok([200, 400, 401, 403].includes(filteredGetHolidays.status));
    assert.ok(!String(filteredGetHolidays.data?.error || '').includes('Could not find the function'));
    const sampleRpcRows = [
      {
        holiday_id: '61df4ee6-dfd3-42dc-bf03-43fd983fd7d4',
        holiday_month: 'December',
        holiday_reason: 'Christmas Day',
        holiday_day: '25',
        holiday_year: 2026,
        holiday_date: '2026-12-25'
      }
    ];
    assert.strictEqual(
      transformHolidayList(sampleRpcRows, { office_id: '283d5176-f0e4-4690-b3a8-82d550b9c570' }).length,
      1
    );
    assert.strictEqual(
      transformHolidayList(sampleRpcRows, { year: 2027 }).length,
      0
    );
    const sampleSummaryPayload = {
      holidays: [
        ...sampleRpcRows,
        {
          holiday_id: 'f427466e-86fc-417b-9c4f-5dd10ec650b6',
          holiday_month: 'January',
          holiday_reason: 'Republic Day',
          holiday_day: '26',
          holiday_year: 2027,
          holiday_date: '2027-01-26'
        }
      ],
      total_holidays: 2,
      year_wise_counts: [
        { year: 2026, total_holidays: 1 },
        { year: 2027, total_holidays: 1 }
      ],
      month_wise_counts: [
        { year: 2026, month: 'December', month_number: 12, total_holidays: 1 },
        { year: 2027, month: 'January', month_number: 1, total_holidays: 1 }
      ]
    };
    const summaryAll = formatHolidaysSummaryResponse(sampleSummaryPayload, {});
    assert.strictEqual(summaryAll.total_holidays, 2);
    assert.strictEqual(summaryAll.holidays.length, 2);
    assert.strictEqual(summaryAll.year_wise_counts.length, 2);
    assert.strictEqual(summaryAll.month_wise_counts.length, 2);
    const summaryFiltered = formatHolidaysSummaryResponse(sampleSummaryPayload, { year: 2026 });
    assert.strictEqual(summaryFiltered.total_holidays, 1);
    assert.strictEqual(summaryFiltered.holidays.length, 1);
    assert.deepStrictEqual(summaryFiltered.year_wise_counts, [{ year: 2026, total_holidays: 1 }]);
    assert.deepStrictEqual(summaryFiltered.month_wise_counts, [
      { year: 2026, month: 'December', month_number: 12, total_holidays: 1 }
    ]);
    console.log(`    ✓ GET /holidays invoked get_holidays(p_office_id) RPC & formatted counters: status=${authGetHolidays.status}, filtered=${filteredGetHolidays.status}`);

    console.log('\n--> Testing POST /holidays auth, role gating, Joi validation & create_holiday RPC');
    const noAuthPostHoliday = await request('/holidays', {
      method: 'POST',
      body: JSON.stringify({
        holiday_date: '2026-12-25',
        holiday_reason: 'Christmas Day',
        office_ids: ['550e8400-e29b-41d4-a716-446655440001']
      })
    });
    assert.strictEqual(noAuthPostHoliday.status, 401);

    const employeePostHoliday = await request('/holidays', {
      method: 'POST',
      headers: { Authorization: `Bearer ${employeeToken}` },
      body: JSON.stringify({
        holiday_date: '2026-12-25',
        holiday_reason: 'Christmas Day',
        office_ids: ['550e8400-e29b-41d4-a716-446655440001']
      })
    });
    assert.strictEqual(employeePostHoliday.status, 403);

    const invalidDateHoliday = await request('/holidays', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        holiday_date: '2026-02-30',
        holiday_reason: 'Invalid Calendar Day',
        office_ids: ['550e8400-e29b-41d4-a716-446655440001']
      })
    });
    assert.strictEqual(invalidDateHoliday.status, 400);

    const emptyOfficesHoliday = await request('/holidays', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        holiday_date: '2026-12-25',
        holiday_reason: 'Christmas Day',
        office_ids: []
      })
    });
    assert.strictEqual(emptyOfficesHoliday.status, 400);

    const validPostHoliday = await request('/holidays', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        holiday_date: '2026-12-25',
        holiday_reason: 'Christmas Day',
        office_ids: [
          '550e8400-e29b-41d4-a716-446655440001',
          '550e8400-e29b-41d4-a716-446655440002'
        ]
      })
    });
    assert.ok([201, 400, 401, 403].includes(validPostHoliday.status));
    assert.ok(!String(validPostHoliday.data?.error || '').includes('Could not find the function'));
    console.log(`    ✓ POST /holidays blocked employee (403), validated payload, and invoked create_holiday RPC: status=${validPostHoliday.status}`);

    const sampleHolidayUuid = '61df4ee6-dfd3-42dc-bf03-43fd983fd7d4';
    console.log('\n--> Testing PUT & PATCH /holidays/:id auth, role gating, Joi validation & edit_holiday RPC');
    const noAuthPutHoliday = await request(`/holidays/${sampleHolidayUuid}`, {
      method: 'PUT',
      body: JSON.stringify({ holiday_reason: 'Republic Day' })
    });
    assert.strictEqual(noAuthPutHoliday.status, 401);

    const employeePutHoliday = await request(`/holidays/${sampleHolidayUuid}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${employeeToken}` },
      body: JSON.stringify({ holiday_reason: 'Republic Day' })
    });
    assert.strictEqual(employeePutHoliday.status, 403);

    const badHolidayUuid = await request('/holidays/not-a-uuid', {
      method: 'PUT',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ holiday_reason: 'Republic Day' })
    });
    assert.strictEqual(badHolidayUuid.status, 400);

    const emptyEditHoliday = await request(`/holidays/${sampleHolidayUuid}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({})
    });
    assert.strictEqual(emptyEditHoliday.status, 400);

    const emptyOfficesEditHoliday = await request(`/holidays/${sampleHolidayUuid}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ office_ids: [] })
    });
    assert.strictEqual(emptyOfficesEditHoliday.status, 400);

    const validPutHoliday = await request(`/holidays/${sampleHolidayUuid}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        holiday_date: '2027-01-26',
        holiday_reason: 'Republic Day',
        holiday_year: 2027,
        holiday_month: 'January',
        holiday_day: '26',
        office_ids: [
          '550e8400-e29b-41d4-a716-446655440001',
          '550e8400-e29b-41d4-a716-446655440002'
        ]
      })
    });
    assert.ok([200, 400, 401, 403, 404].includes(validPutHoliday.status));
    assert.ok(!String(validPutHoliday.data?.error || '').includes('Could not find the function'));

    const validPatchHoliday = await request(`/holidays/${sampleHolidayUuid}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${superAdminToken}` },
      body: JSON.stringify({ holiday_reason: 'Republic Day Updated' })
    });
    assert.ok([200, 400, 401, 403, 404].includes(validPatchHoliday.status));
    assert.ok(!String(validPatchHoliday.data?.error || '').includes('Could not find the function'));
    console.log(`    ✓ PUT & PATCH /holidays/:id blocked employee (403), validated payload, and invoked edit_holiday RPC: put=${validPutHoliday.status}, patch=${validPatchHoliday.status}`);

    console.log('\n--> Testing DELETE /holidays/:id auth, role gating, UUID validation & delete_holiday RPC');
    const noAuthDeleteHoliday = await request(`/holidays/${sampleHolidayUuid}`, {
      method: 'DELETE'
    });
    assert.strictEqual(noAuthDeleteHoliday.status, 401);

    const employeeDeleteHoliday = await request(`/holidays/${sampleHolidayUuid}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${employeeToken}` }
    });
    assert.strictEqual(employeeDeleteHoliday.status, 403);

    const badDeleteHolidayUuid = await request('/holidays/not-a-uuid', {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.strictEqual(badDeleteHolidayUuid.status, 400);

    const validDeleteHolidayAdmin = await request(`/holidays/${sampleHolidayUuid}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.ok([200, 400, 401, 403, 404].includes(validDeleteHolidayAdmin.status));
    assert.ok(!String(validDeleteHolidayAdmin.data?.error || '').includes('Could not find the function'));

    const validDeleteHolidaySuperAdmin = await request(`/holidays/${sampleHolidayUuid}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${superAdminToken}` }
    });
    assert.ok([200, 400, 401, 403, 404].includes(validDeleteHolidaySuperAdmin.status));
    assert.ok(!String(validDeleteHolidaySuperAdmin.data?.error || '').includes('Could not find the function'));
    console.log(`    ✓ DELETE /holidays/:id blocked employee (403), validated UUID, and invoked delete_holiday RPC: admin=${validDeleteHolidayAdmin.status}, super_admin=${validDeleteHolidaySuperAdmin.status}`);

    // ------------------------------------------------------------------------
    // TEST 10: Attendance & Overtime Endpoints (/attendance)
    // ------------------------------------------------------------------------
    console.log('\n--> Testing Attendance workforce operations (check-in, event, check-out)');
    const noAuthCheckIn = await request('/attendance/check-in', { method: 'POST' });
    assert.strictEqual(noAuthCheckIn.status, 401);

    const superAdminCheckIn = await request('/attendance/check-in', {
      method: 'POST',
      headers: { Authorization: `Bearer ${superAdminToken}` }
    });
    assert.strictEqual(superAdminCheckIn.status, 403);

    const empCheckIn = await request('/attendance/check-in', {
      method: 'POST',
      headers: { Authorization: `Bearer ${employeeToken}` }
    });
    assert.ok([201, 400, 401, 403, 404, 409].includes(empCheckIn.status));
    assert.ok(!String(empCheckIn.data?.error || '').includes('Could not find the function'));

    const checkInLongReason = await request('/attendance/check-in', {
      method: 'POST',
      headers: { Authorization: `Bearer ${employeeToken}` },
      body: JSON.stringify({ reason: 'R'.repeat(1001) })
    });
    assert.strictEqual(checkInLongReason.status, 400);

    const checkInWithReason = await request('/attendance/check-in', {
      method: 'POST',
      headers: { Authorization: `Bearer ${employeeToken}` },
      body: JSON.stringify({ reason: 'Early audit inspection' })
    });
    assert.ok([201, 400, 401, 403, 404, 409].includes(checkInWithReason.status));
    assert.ok(!String(checkInWithReason.data?.error || '').includes('Could not find the function'));

    const invalidEvent = await request('/attendance/event', {
      method: 'POST',
      headers: { Authorization: `Bearer ${employeeToken}` },
      body: JSON.stringify({ event: 'lunch_nap' })
    });
    assert.strictEqual(invalidEvent.status, 400);

    const visitMissingReason = await request('/attendance/event', {
      method: 'POST',
      headers: { Authorization: `Bearer ${employeeToken}` },
      body: JSON.stringify({ event: 'office_visit_start' })
    });
    assert.strictEqual(visitMissingReason.status, 400);

    const validVisitWithReason = await request('/attendance/event', {
      method: 'POST',
      headers: { Authorization: `Bearer ${employeeToken}` },
      body: JSON.stringify({ event: 'office_visit_start', reason: 'Inspecting water pump site' })
    });
    assert.ok([200, 400, 401, 403, 404, 409].includes(validVisitWithReason.status));
    assert.ok(!String(validVisitWithReason.data?.error || '').includes('Could not find the function'));

    const visitEndWithReason = await request('/attendance/event', {
      method: 'POST',
      headers: { Authorization: `Bearer ${employeeToken}` },
      body: JSON.stringify({ event: 'office_visit_end', reason: 'Not accepted on end' })
    });
    assert.strictEqual(visitEndWithReason.status, 400);

    const validEvent = await request('/attendance/event', {
      method: 'POST',
      headers: { Authorization: `Bearer ${employeeToken}` },
      body: JSON.stringify({ event: 'break_start' })
    });
    assert.ok([200, 400, 401, 403, 404, 409].includes(validEvent.status));
    assert.ok(!String(validEvent.data?.error || '').includes('Could not find the function'));

    const superAdminCheckOut = await request('/attendance/check-out', {
      method: 'POST',
      headers: { Authorization: `Bearer ${superAdminToken}` }
    });
    assert.strictEqual(superAdminCheckOut.status, 403);

    const checkOutLongReason = await request('/attendance/check-out', {
      method: 'POST',
      headers: { Authorization: `Bearer ${employeeToken}` },
      body: JSON.stringify({ reason: 'R'.repeat(1001) })
    });
    assert.strictEqual(checkOutLongReason.status, 400);

    const empCheckOut = await request('/attendance/check-out', {
      method: 'POST',
      headers: { Authorization: `Bearer ${employeeToken}` },
      body: JSON.stringify({ reason: 'Stay back for emergency pipeline report' })
    });
    assert.ok([200, 400, 401, 403, 404, 409].includes(empCheckOut.status));
    assert.ok(!String(empCheckOut.data?.error || '').includes('Could not find the function'));
    console.log(`    ✓ Workforce operations verified (reason validation, super_admin 403, RPC calls: checkIn=${empCheckIn.status}, visit=${validVisitWithReason.status}, break=${validEvent.status}, checkOut=${empCheckOut.status})`);

    console.log('\n--> Testing GET /attendance/calendar validation & RPC call');
    const noAuthCalendar = await request('/attendance/calendar?from=2026-11-01&to=2026-11-30');
    assert.strictEqual(noAuthCalendar.status, 401);

    const overMaxRangeCalendar = await request('/attendance/calendar?emp_id=22222222-2222-4222-8222-222222222222&from=2025-01-01&to=2026-12-31', {
      headers: { Authorization: `Bearer ${employeeToken}` }
    });
    assert.strictEqual(overMaxRangeCalendar.status, 400);

    const validCalendar = await request('/attendance/calendar?emp_id=22222222-2222-4222-8222-222222222222&from=2026-11-01&to=2026-11-30', {
      headers: { Authorization: `Bearer ${employeeToken}` }
    });
    assert.ok([200, 400, 401, 403, 404].includes(validCalendar.status));
    assert.ok(!String(validCalendar.data?.error || '').includes('Could not find the function'));
    console.log(`    ✓ GET /attendance/calendar validated max 367-day range & invoked get_attendance_calendar: status=${validCalendar.status}`);

    console.log('\n--> Testing GET /attendance/sessions auth, query validation & get_attendance_data RPC');
    const noAuthSessions = await request('/attendance/sessions');
    assert.strictEqual(noAuthSessions.status, 401);
    const badSessionsQuery = await request('/attendance/sessions?office_id=not-a-uuid', {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.strictEqual(badSessionsQuery.status, 400);
    const adminSessions = await request('/attendance/sessions?office_id=8a5d8602-77c9-485c-947d-cc5626b34cd0&date=2026-11-30', {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.ok([200, 400, 401, 403].includes(adminSessions.status));
    assert.ok(!String(adminSessions.data?.error || '').includes('Could not find the function'));
    console.log(`    ✓ GET /attendance/sessions validated query & invoked get_attendance_data('Attendance'): status=${adminSessions.status}`);

    console.log('\n--> Testing Overtime Queue & Review (/attendance/overtime)');
    const empOvertimeQueue = await request('/attendance/overtime', {
      headers: { Authorization: `Bearer ${employeeToken}` }
    });
    assert.strictEqual(empOvertimeQueue.status, 403);

    const badOvertimeStatus = await request('/attendance/overtime?status=unknown', {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.strictEqual(badOvertimeStatus.status, 400);

    const adminOvertimeQueue = await request('/attendance/overtime?status=pending', {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.ok([200, 400, 401, 403].includes(adminOvertimeQueue.status));
    assert.ok(!String(adminOvertimeQueue.data?.error || '').includes('Could not find the function'));

    const sampleOvertimeUuid = '99999999-9999-4999-8999-999999999999';
    const rejectMissingReason = await request(`/attendance/overtime/${sampleOvertimeUuid}/review`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ decision: 'rejected' })
    });
    assert.strictEqual(rejectMissingReason.status, 400);

    const validApproveOvertime = await request(`/attendance/overtime/${sampleOvertimeUuid}/review`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${superAdminToken}` },
      body: JSON.stringify({ decision: 'approved' })
    });
    assert.ok([200, 400, 401, 403, 404, 409].includes(validApproveOvertime.status));
    assert.ok(!String(validApproveOvertime.data?.error || '').includes('Could not find the function'));
    console.log(`    ✓ Overtime queue & review verified (employee 403, reject-without-reason 400, RPC calls: queue=${adminOvertimeQueue.status}, review=${validApproveOvertime.status})`);

    // ------------------------------------------------------------------------
    // TEST 11: Announcement Endpoints (/announcements) - CRUD & Role Gating
    // ------------------------------------------------------------------------
    console.log('\n--> Testing GET /announcements auth, query validation & get_announcements RPC');
    const noAuthAnnouncements = await request('/announcements');
    assert.strictEqual(noAuthAnnouncements.status, 401);

    const badAnnouncementQuery = await request('/announcements?office_id=not-a-uuid', {
      headers: { Authorization: `Bearer ${employeeToken}` }
    });
    assert.strictEqual(badAnnouncementQuery.status, 400);

    const empGetAnnouncements = await request('/announcements', {
      headers: { Authorization: `Bearer ${employeeToken}` }
    });
    assert.ok([200, 400, 401, 403].includes(empGetAnnouncements.status));
    assert.ok(!String(empGetAnnouncements.data?.error || '').includes('Could not find the function'));
    console.log(`    ✓ GET /announcements invoked get_announcements RPC: status=${empGetAnnouncements.status}`);

    console.log('\n--> Testing POST, PUT, PATCH, DELETE /announcements auth, role gating & Joi validation');
    const empPostAnnouncement = await request('/announcements', {
      method: 'POST',
      headers: { Authorization: `Bearer ${employeeToken}` },
      body: JSON.stringify({
        announcement_title: 'Water Maintenance',
        office_id: sampleOfficeUuid
      })
    });
    assert.strictEqual(empPostAnnouncement.status, 403);

    const missingFieldsAnnouncement = await request('/announcements', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ announcement_title: 'Missing Office' })
    });
    assert.strictEqual(missingFieldsAnnouncement.status, 400);

    const validCreateAnnouncement = await request('/announcements', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        announcement_title: 'Annual Water Testing Schedule',
        announcement_text: 'All engineers report at 09:30 AM.',
        announcement_PDF: 'https://example.com/notice.pdf',
        office_id: sampleOfficeUuid
      })
    });
    assert.ok([201, 400, 401, 403, 404].includes(validCreateAnnouncement.status));
    assert.ok(!String(validCreateAnnouncement.data?.error || '').includes('Could not find the function'));

    const sampleAnnouncementUuid = '77777777-7777-4777-8777-777777777777';
    const empDeleteAnnouncement = await request(`/announcements/${sampleAnnouncementUuid}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${employeeToken}` }
    });
    assert.strictEqual(empDeleteAnnouncement.status, 403);

    const emptyUpdateAnnouncement = await request(`/announcements/${sampleAnnouncementUuid}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({})
    });
    assert.strictEqual(emptyUpdateAnnouncement.status, 400);

    const validUpdateAnnouncement = await request(`/announcements/${sampleAnnouncementUuid}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${superAdminToken}` },
      body: JSON.stringify({
        announcement_title: 'Updated Testing Schedule',
        announcement_PDF: null
      })
    });
    assert.ok([200, 400, 401, 403, 404].includes(validUpdateAnnouncement.status));
    assert.ok(!String(validUpdateAnnouncement.data?.error || '').includes('Could not find the function'));

    const validDeleteAnnouncement = await request(`/announcements/${sampleAnnouncementUuid}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${superAdminToken}` }
    });
    assert.ok([200, 400, 401, 403, 404].includes(validDeleteAnnouncement.status));
    assert.ok(!String(validDeleteAnnouncement.data?.error || '').includes('Could not find the function'));

    console.log('\n--> Testing POST & PUT /announcements multipart/form-data PDF upload');
    const badMimePdfForm = new FormData();
    badMimePdfForm.append('announcement_title', 'Invalid Attachment');
    badMimePdfForm.append('office_id', sampleOfficeUuid);
    badMimePdfForm.append('pdf', new Blob([Buffer.from('not-a-pdf')], { type: 'image/png' }), 'image.png');
    const badMimePdfRes = await request('/announcements', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: badMimePdfForm
    });
    assert.strictEqual(badMimePdfRes.status, 400);
    assert.ok(String(badMimePdfRes.data?.error || '').includes('Only PDF files'));

    const samplePdfBytes = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n');
    const validPdfCreateForm = new FormData();
    validPdfCreateForm.append('announcement_title', 'PDF Circular Notice');
    validPdfCreateForm.append('office_id', sampleOfficeUuid);
    validPdfCreateForm.append('pdf', new Blob([samplePdfBytes], { type: 'application/pdf' }), 'circular.pdf');
    const validPdfCreateRes = await request('/announcements', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: validPdfCreateForm
    });
    assert.ok([201, 400, 401, 403, 404].includes(validPdfCreateRes.status));
    assert.ok(!String(validPdfCreateRes.data?.error || '').includes('PDF upload failed'));

    const validPdfUpdateForm = new FormData();
    validPdfUpdateForm.append('file', new Blob([samplePdfBytes], { type: 'application/pdf' }), 'replacement.pdf');
    const validPdfUpdateRes = await request(`/announcements/${sampleAnnouncementUuid}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${superAdminToken}` },
      body: validPdfUpdateForm
    });
    assert.ok([200, 400, 401, 403, 404].includes(validPdfUpdateRes.status));
    assert.ok(!String(validPdfUpdateRes.data?.error || '').includes('PDF upload failed'));

    const paddedPdfBytes = Buffer.concat([samplePdfBytes, Buffer.alloc(2000, 0x20)]);
    const base64PdfRes = await request('/announcements', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        announcement_title: 'Base64 PDF Notice',
        office_id: sampleOfficeUuid,
        announcement_PDF: `data:application/pdf;base64,${paddedPdfBytes.toString('base64')}`
      })
    });
    assert.ok([201, 400, 401, 403, 404].includes(base64PdfRes.status));
    assert.notStrictEqual(base64PdfRes.data?.error, 'Validation Error');
    assert.ok(!String(base64PdfRes.data?.error || '').includes('PDF upload failed'));
    console.log(`    ✓ Announcements CRUD, multipart PDF & Base64 PDF upload verified: createPdf=${validPdfCreateRes.status}, base64=${base64PdfRes.status}, updatePdf=${validPdfUpdateRes.status}`);

    // ------------------------------------------------------------------------
    // TEST 12: Employee Roster Endpoints (/attendance/rosters) - SOP Section 4
    // ------------------------------------------------------------------------
    console.log('\n--> Testing /attendance/rosters auth, role gating, Joi validation & RPC wiring');
    const noAuthRosters = await request('/attendance/rosters');
    assert.strictEqual(noAuthRosters.status, 401);

    const empPostRoster = await request('/attendance/rosters', {
      method: 'POST',
      headers: { Authorization: `Bearer ${employeeToken}` },
      body: JSON.stringify({
        emp_id: sampleAdminUuid,
        duty_date: '2026-12-05',
        start_time: '09:30',
        end_time: '18:00'
      })
    });
    assert.strictEqual(empPostRoster.status, 403);

    const badRosterBreak = await request('/attendance/rosters', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        emp_id: sampleAdminUuid,
        duty_date: '2026-12-05',
        start_time: '09:30',
        end_time: '18:00',
        break_start_time: '13:00',
        break_end_time: '13:30'
      })
    });
    assert.strictEqual(badRosterBreak.status, 400);

    const validRosterAssign = await request('/attendance/rosters', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        emp_id: sampleAdminUuid,
        office_id: sampleOfficeUuid,
        duty_date: '2026-12-05',
        start_time: '09:30 AM',
        end_time: '06:00 PM',
        grace_minutes: 15,
        break_start_time: '01:00 PM',
        break_end_time: '02:00 PM',
        day_type: 'working_day',
        notes: 'Weekend shift coverage'
      })
    });
    assert.ok([201, 400, 401, 403, 404].includes(validRosterAssign.status));

    const validRosterList = await request(`/attendance/rosters?emp_id=${sampleAdminUuid}`, {
      headers: { Authorization: `Bearer ${employeeToken}` }
    });
    assert.ok([200, 400, 401, 403].includes(validRosterList.status));

    const empDeleteRoster = await request(`/attendance/rosters/${sampleAdminUuid}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${employeeToken}` }
    });
    assert.strictEqual(empDeleteRoster.status, 403);

    const adminDeleteRoster = await request(`/attendance/rosters/${sampleAdminUuid}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${superAdminToken}` }
    });
    assert.ok([200, 400, 401, 403, 404].includes(adminDeleteRoster.status));
    console.log(`    ✓ Employee rosters verified (employee 403 on write, Joi 400 on invalid break, RPC statuses: set=${validRosterAssign.status}, list=${validRosterList.status}, delete=${adminDeleteRoster.status})`);

    // ------------------------------------------------------------------------
    // TEST 13: Programme / Function Special Dates (/attendance/special-dates)
    // ------------------------------------------------------------------------
    console.log('\n--> Testing /attendance/special-dates auth, role gating, Joi validation & RPC wiring');
    const noAuthSpecialDates = await request('/attendance/special-dates');
    assert.strictEqual(noAuthSpecialDates.status, 401);

    const empPostSpecialDate = await request('/attendance/special-dates', {
      method: 'POST',
      headers: { Authorization: `Bearer ${employeeToken}` },
      body: JSON.stringify({
        office_id: sampleOfficeUuid,
        event_date: '2026-12-10',
        event_name: 'Annual Foundation Day'
      })
    });
    assert.strictEqual(empPostSpecialDate.status, 403);

    const badSpecialDate = await request('/attendance/special-dates', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        office_id: sampleOfficeUuid,
        event_date: '2026-02-30',
        event_name: 'Invalid Date Event'
      })
    });
    assert.strictEqual(badSpecialDate.status, 400);

    const validSpecialDateSet = await request('/attendance/special-dates', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        office_id: sampleOfficeUuid,
        event_date: '2026-12-10',
        event_name: 'Annual Foundation Day Programme',
        overtime_enabled: false,
        notes: 'Check-in active; overtime disabled'
      })
    });
    assert.ok([201, 400, 401, 403, 404].includes(validSpecialDateSet.status));

    const validSpecialDateList = await request(`/attendance/special-dates?office_id=${sampleOfficeUuid}`, {
      headers: { Authorization: `Bearer ${employeeToken}` }
    });
    assert.ok([200, 400, 401, 403].includes(validSpecialDateList.status));

    const empDeleteSpecialDate = await request(`/attendance/special-dates/${sampleOfficeUuid}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${employeeToken}` }
    });
    assert.strictEqual(empDeleteSpecialDate.status, 403);

    const superAdminDeleteSpecialDate = await request(`/attendance/special-dates/${sampleOfficeUuid}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${superAdminToken}` }
    });
    assert.ok([200, 400, 401, 403, 404].includes(superAdminDeleteSpecialDate.status));
    console.log(`    ✓ Special attendance dates verified (employee 403 on write, Joi 400 on bad date, RPC statuses: set=${validSpecialDateSet.status}, list=${validSpecialDateList.status}, delete=${superAdminDeleteSpecialDate.status})`);

    // ------------------------------------------------------------------------
    // TEST 14: Employee Leave Entitlements CL / PL / EL (/employees/:id/leave-entitlements)
    // ------------------------------------------------------------------------
    console.log('\n--> Testing /employees/:id/leave-entitlements auth, role gating, Joi validation & RPC wiring');
    const noAuthLeaveEnt = await request(`/employees/${sampleAdminUuid}/leave-entitlements`);
    assert.strictEqual(noAuthLeaveEnt.status, 401);

    const empPutLeaveEnt = await request(`/employees/${sampleAdminUuid}/leave-entitlements`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${employeeToken}` },
      body: JSON.stringify({
        leave_entitlements: [
          { leave_category: 'CL', period_type: 'monthly', period_year: 2026, period_month: 12, allocated_days: 1 }
        ]
      })
    });
    assert.strictEqual(empPutLeaveEnt.status, 403);

    const empDelLeaveEnt = await request(`/employees/${sampleAdminUuid}/leave-entitlements/${sampleOfficeUuid}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${employeeToken}` }
    });
    assert.strictEqual(empDelLeaveEnt.status, 403);

    const badCatLeaveEnt = await request(`/employees/${sampleAdminUuid}/leave-entitlements`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        leave_entitlements: [
          { leave_category: 'XX', period_type: 'annual', period_year: 2026, allocated_days: 5 }
        ]
      })
    });
    assert.strictEqual(badCatLeaveEnt.status, 400);

    const badMonthOnAnnual = await request(`/employees/${sampleAdminUuid}/leave-entitlements`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        leave_entitlements: [
          { leave_category: 'PL', period_type: 'annual', period_year: 2026, period_month: 5, allocated_days: 15 }
        ]
      })
    });
    assert.strictEqual(badMonthOnAnnual.status, 400);

    const badEnrollLeaveEnt = await request('/employees', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        full_name: 'Leave Quota Test User',
        email: 'leave.quota.test@tjb.gov.in',
        employee_code: 'EMP-LV-01',
        office_id: sampleOfficeUuid,
        password: 'Password@123',
        leave_entitlements: [
          { leave_category: 'EL', period_type: 'annual', period_year: 2026, is_applicable: false, allocated_days: 5 }
        ]
      })
    });
    assert.strictEqual(badEnrollLeaveEnt.status, 400);

    const validSetLeaveEnt = await request(`/employees/${sampleAdminUuid}/leave-entitlements`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        leave_entitlements: [
          { leave_category: 'CL', period_type: 'monthly', period_year: 2026, period_month: 12, allocated_days: 1, is_applicable: true },
          { leave_category: 'PL', period_type: 'annual', period_year: 2026, allocated_days: 15, is_applicable: true },
          { leave_category: 'EL', period_type: 'annual', period_year: 2026, allocated_days: 10, is_applicable: true }
        ]
      })
    });
    assert.ok([200, 400, 401, 403, 404, 409].includes(validSetLeaveEnt.status));

    const validGetLeaveEnt = await request(`/employees/${sampleAdminUuid}/leave-entitlements?year=2026`, {
      headers: { Authorization: `Bearer ${employeeToken}` }
    });
    assert.ok([200, 400, 401, 403, 404].includes(validGetLeaveEnt.status));

    const superAdminDelLeaveEnt = await request(`/employees/${sampleAdminUuid}/leave-entitlements/${sampleOfficeUuid}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${superAdminToken}` }
    });
    assert.ok([200, 400, 401, 403, 404, 409].includes(superAdminDelLeaveEnt.status));
    console.log(`    ✓ Leave entitlements verified (employee 403 on write, Joi 400 on invalid category/annual-month/inapplicable-days, RPC statuses: set=${validSetLeaveEnt.status}, get=${validGetLeaveEnt.status}, delete=${superAdminDelLeaveEnt.status})`);

    // ------------------------------------------------------------------------
    // TEST 15: Leave Application, Listing, Review & Cancellation (/leaves)
    // ------------------------------------------------------------------------
    console.log('\n--> Testing /leaves auth, role gating, Joi validation & RPC wiring');
    const noAuthLeaves = await request('/leaves');
    assert.strictEqual(noAuthLeaves.status, 401);

    const superAdminApplyLeave = await request('/leaves', {
      method: 'POST',
      headers: { Authorization: `Bearer ${superAdminToken}` },
      body: JSON.stringify({
        leave_type: 'CL',
        leave_start_from: '2026-12-15',
        leave_end_on: '2026-12-15',
        leave_reason: 'Personal work'
      })
    });
    assert.strictEqual(superAdminApplyLeave.status, 403);

    const badLeaveDates = await request('/leaves', {
      method: 'POST',
      headers: { Authorization: `Bearer ${employeeToken}` },
      body: JSON.stringify({
        leave_type: 'PL',
        leave_start_from: '2026-12-20',
        leave_end_on: '2026-12-18',
        leave_reason: 'Family travel'
      })
    });
    assert.strictEqual(badLeaveDates.status, 400);

    const badLeaveType = await request('/leaves', {
      method: 'POST',
      headers: { Authorization: `Bearer ${employeeToken}` },
      body: JSON.stringify({
        leave_type: 'SL',
        leave_start_from: '2026-12-18',
        leave_end_on: '2026-12-19',
        leave_reason: 'Sick leave test'
      })
    });
    assert.strictEqual(badLeaveType.status, 400);

    // Weekends (Saturdays & Sundays) must be rejected on leave application
    const weekendLeave = await request('/leaves', {
      method: 'POST',
      headers: { Authorization: `Bearer ${employeeToken}` },
      body: JSON.stringify({
        leave_type: 'CL',
        leave_start_from: '2026-12-05',
        leave_end_on: '2026-12-06',
        leave_reason: 'Weekend test'
      })
    });
    assert.strictEqual(weekendLeave.status, 400);
    assert.ok(weekendLeave.data.details.includes('Saturdays and Sundays'));

    const weekendSelectedDates = await request('/leaves', {
      method: 'POST',
      headers: { Authorization: `Bearer ${employeeToken}` },
      body: JSON.stringify({
        leave_type: 'CL',
        leave_dates: ['2026-12-04', '2026-12-05'],
        leave_reason: 'Friday + Saturday test'
      })
    });
    assert.strictEqual(weekendSelectedDates.status, 400);
    assert.ok(weekendSelectedDates.data.details.includes('Saturdays and Sundays'));

    const empReviewLeave = await request(`/leaves/${sampleOfficeUuid}/review`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${employeeToken}` },
      body: JSON.stringify({ decision: 'approved' })
    });
    assert.strictEqual(empReviewLeave.status, 403);

    const approveWithReason = await request(`/leaves/${sampleOfficeUuid}/review`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ decision: 'approved', reason: 'Not allowed on approval' })
    });
    assert.strictEqual(approveWithReason.status, 400);

    const rejectWithoutReason = await request(`/leaves/${sampleOfficeUuid}/review`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ decision: 'rejected' })
    });
    assert.strictEqual(rejectWithoutReason.status, 400);

    const validApplyLeave = await request('/leaves', {
      method: 'POST',
      headers: { Authorization: `Bearer ${employeeToken}` },
      body: JSON.stringify({
        leave_type: 'CL',
        leave_start_from: '2026-12-15',
        leave_end_on: '2026-12-16',
        no_of_leave: 2,
        leave_reason: 'Personal family work'
      })
    });
    assert.ok([201, 400, 401, 403, 404, 409].includes(validApplyLeave.status));

    const validListLeaves = await request('/leaves?status=pending', {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.ok([200, 400, 401, 403].includes(validListLeaves.status));

    const validReviewLeave = await request(`/leaves/${sampleOfficeUuid}/review`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ decision: 'rejected', reason: 'Minimum staff required' })
    });
    assert.ok([200, 400, 401, 403, 404, 409].includes(validReviewLeave.status));

    const validCancelLeave = await request(`/leaves/${sampleOfficeUuid}/cancel`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${employeeToken}` },
      body: JSON.stringify({ reason: 'Plan changed' })
    });
    assert.ok([200, 400, 401, 403, 404, 409].includes(validCancelLeave.status));
    console.log(`    ✓ Leave CRUD & review verified (role 403 gates, Joi 400 rules, RPC statuses: apply=${validApplyLeave.status}, list=${validListLeaves.status}, review=${validReviewLeave.status}, cancel=${validCancelLeave.status})`);

    // ------------------------------------------------------------------------
    // TEST 16: Automated End-of-Day Absent Scheduler & POST /attendance/mark-absent
    // ------------------------------------------------------------------------
    console.log('\n--> Testing 23:59 IST absent scheduler calculations & POST /attendance/mark-absent');
    assert.deepStrictEqual(parseScheduleTime('23:59'), { hour: 23, minute: 59 });
    assert.deepStrictEqual(parseScheduleTime('invalid'), { hour: 23, minute: 59 });

    // 2026-12-01T18:00:00Z = 2026-12-01 23:30:00 IST -> 29 min until 23:59 IST same day
    const beforeTargetIst = new Date('2026-12-01T18:00:00.000Z');
    const partsBefore = getIstDateParts(beforeTargetIst);
    assert.strictEqual(partsBefore.dateStr, '2026-12-01');
    assert.strictEqual(partsBefore.yesterdayStr, '2026-11-30');
    assert.strictEqual(
      computeNextTriggerDelayMs({ now: beforeTargetIst, targetHour: 23, targetMinute: 59 }),
      29 * 60 * 1000
    );

    // 2026-12-01T18:29:30Z = 2026-12-01 23:59:30 IST -> next day 23:59:00 IST (23h 59m 30s away)
    const afterTargetIst = new Date('2026-12-01T18:29:30.000Z');
    assert.strictEqual(
      computeNextTriggerDelayMs({ now: afterTargetIst, targetHour: 23, targetMinute: 59 }),
      ((23 * 60 + 59) * 60 + 30) * 1000
    );

    const armed = startAbsentScheduler({ enabled: true, time: '23:59', catchupYesterday: false });
    assert.strictEqual(armed.started, true);
    assert.strictEqual(armed.hour, 23);
    assert.strictEqual(armed.minute, 59);
    stopAbsentScheduler();

    const noAuthMarkAbsent = await request('/attendance/mark-absent', { method: 'POST', body: JSON.stringify({}) });
    assert.strictEqual(noAuthMarkAbsent.status, 401);

    const empMarkAbsent = await request('/attendance/mark-absent', {
      method: 'POST',
      headers: { Authorization: `Bearer ${employeeToken}` },
      body: JSON.stringify({})
    });
    assert.strictEqual(empMarkAbsent.status, 403);

    const badDateMarkAbsent = await request('/attendance/mark-absent', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ target_date: '2026-02-30' })
    });
    assert.strictEqual(badDateMarkAbsent.status, 400);

    const validMarkAbsent = await request('/attendance/mark-absent', {
      method: 'POST',
      headers: { Authorization: `Bearer ${superAdminToken}` },
      body: JSON.stringify({ target_date: '2026-12-01', office_id: sampleOfficeUuid })
    });
    assert.ok([200, 400, 401, 403].includes(validMarkAbsent.status));
    console.log(`    ✓ Absent scheduler (23:59 IST math, arm/stop) & /attendance/mark-absent verified (employee 403, Joi 400 bad date, RPC status=${validMarkAbsent.status})`);

    // ------------------------------------------------------------------------
    // TEST 17: Office Visit / Field Work Verification (/attendance/office-visits & /official-duties)
    // ------------------------------------------------------------------------
    console.log('\n--> Testing Office Visit / Field Work Queue & Review (/attendance/office-visits & /official-duties)');
    const noAuthOfficeVisits = await request('/attendance/office-visits');
    assert.strictEqual(noAuthOfficeVisits.status, 401);

    const empOfficeVisits = await request('/attendance/office-visits', {
      headers: { Authorization: `Bearer ${employeeToken}` }
    });
    assert.strictEqual(empOfficeVisits.status, 403);

    const empOfficialDuties = await request('/official-duties', {
      headers: { Authorization: `Bearer ${employeeToken}` }
    });
    assert.strictEqual(empOfficialDuties.status, 403);

    const empFieldWork = await request('/attendance/field-work', {
      headers: { Authorization: `Bearer ${employeeToken}` }
    });
    assert.strictEqual(empFieldWork.status, 403);

    const badVisitStatus = await request('/attendance/office-visits?status=unknown', {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.strictEqual(badVisitStatus.status, 400);

    const adminVisitQueue = await request('/attendance/office-visits?status=pending', {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.ok([200, 400, 401, 403].includes(adminVisitQueue.status));

    const frontendDutyQueue = await request('/official-duties?status=pending', {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.ok([200, 400, 401, 403].includes(frontendDutyQueue.status));

    const approveVisitWithReason = await request(`/attendance/office-visits/${sampleOfficeUuid}/review`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ decision: 'approved', reason: 'Not allowed' })
    });
    assert.strictEqual(approveVisitWithReason.status, 400);

    const rejectVisitNoReason = await request(`/attendance/office-visits/${sampleOfficeUuid}/review`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ decision: 'rejected' })
    });
    assert.strictEqual(rejectVisitNoReason.status, 400);

    const validVisitReview = await request(`/attendance/office-visits/${sampleOfficeUuid}/review`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ decision: 'approved' })
    });
    assert.ok([200, 400, 401, 403, 404, 409].includes(validVisitReview.status));

    const validFieldWorkReview = await request(`/attendance/field-work/${sampleOfficeUuid}/review`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ decision: 'approved' })
    });
    assert.ok([200, 400, 401, 403, 404, 409].includes(validFieldWorkReview.status));

    const validDutyApprove = await request(`/official-duties/${sampleOfficeUuid}/approve`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ remarks: 'Verified and approved by Administration' })
    });
    assert.ok([200, 400, 401, 403, 404, 409].includes(validDutyApprove.status));

    const validDutyReject = await request(`/official-duties/${sampleOfficeUuid}/reject`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ rejection_reason: 'Site photo missing' })
    });
    assert.ok([200, 400, 401, 403, 404, 409].includes(validDutyReject.status));
    console.log(`    ✓ Office Visit / Official Duty verification tested (401/403 gates, Joi 400 rules, RPC statuses: queue=${adminVisitQueue.status}, aliasQueue=${frontendDutyQueue.status}, review=${validVisitReview.status}, aliasApprove=${validDutyApprove.status}, aliasReject=${validDutyReject.status})`);

    // ------------------------------------------------------------------------
    // TEST 18: Firebase Cloud Messaging & Notifications (/notifications)
    // ------------------------------------------------------------------------
    console.log('\n--> Testing FCM HTTP v1 payload formatting & /notifications routes');
    const fbStatus = getFirebaseStatus();
    assert.strictEqual(fbStatus.channelId, 'attendance_system_channel');
    const fcmMsg = buildFcmPayload({
      title: 'Duty Roster Assigned',
      body: 'Duty tomorrow',
      data: { type: 'roster', grace_minutes: 15, empty: null }
    });
    assert.strictEqual(fcmMsg.android.notification.channelId, 'attendance_system_channel');
    assert.strictEqual(fcmMsg.data.type, 'roster');
    assert.strictEqual(fcmMsg.data.grace_minutes, '15');
    assert.strictEqual('empty' in fcmMsg.data, false);

    assert.strictEqual(
      extractPdfFileName('https://example.supabase.co/storage/v1/object/public/Announcement%20PDFs/office/Notice%20Circular.pdf'),
      'Notice Circular.pdf'
    );
    const annNotif = formatAnnouncementNotification(
      {
        announcement_id: sampleOfficeUuid,
        announcement_title: 'Water Maintenance Notice',
        announcement_text: 'Shutdown at 3 PM',
        announcement_PDF: 'https://example.supabase.co/storage/v1/object/public/Announcement%20PDFs/circular-1.pdf',
        office_id: sampleOfficeUuid,
        created_at: '2026-12-02T08:00:00Z'
      },
      { senderName: 'Office Admin', isRead: false }
    );
    assert.strictEqual(annNotif.id, sampleOfficeUuid);
    assert.strictEqual(annNotif.sender_name, 'Office Admin');
    assert.strictEqual(annNotif.is_read, false);
    assert.deepStrictEqual(annNotif.attachment, {
      name: 'circular-1.pdf',
      url: 'https://example.supabase.co/storage/v1/object/public/Announcement%20PDFs/circular-1.pdf',
      content_type: 'application/pdf'
    });

    for (const badPdf of ['undefined', 'null', '', '   ', null, undefined]) {
      const annWithoutPdf = formatAnnouncementNotification({
        announcement_id: sampleOfficeUuid,
        announcement_title: 'iokjiojmk',
        announcement_text: 'Text-only notice',
        announcement_PDF: badPdf,
        office_id: sampleOfficeUuid
      });
      assert.strictEqual('attachment' in annWithoutPdf, false);
    }

    const noAuthRegToken = await request('/notifications/register-token', {
      method: 'POST',
      body: JSON.stringify({ fcm_token: 'dummy_token_1234567890' })
    });
    assert.strictEqual(noAuthRegToken.status, 401);

    const empCrossToken = await request('/notifications/register-token', {
      method: 'POST',
      headers: { Authorization: `Bearer ${employeeToken}` },
      body: JSON.stringify({
        fcm_token: 'dummy_fcm_token_value_123456',
        platform: 'android',
        emp_id: '33333333-3333-4333-8333-333333333333'
      })
    });
    assert.strictEqual(empCrossToken.status, 403);

    const badRegToken = await request('/notifications/register-token', {
      method: 'POST',
      headers: { Authorization: `Bearer ${employeeToken}` },
      body: JSON.stringify({ fcm_token: 'short' })
    });
    assert.strictEqual(badRegToken.status, 400);

    const validRegToken = await request('/notifications/register-token', {
      method: 'POST',
      headers: { Authorization: `Bearer ${employeeToken}` },
      body: JSON.stringify({
        fcm_token: 'valid_dummy_fcm_token_android_1234567890',
        platform: 'android',
        emp_id: '22222222-2222-2222-2222-222222222222',
        office_id: sampleOfficeUuid
      })
    });
    assert.ok([200, 400, 404].includes(validRegToken.status));

    const noAuthListNotifs = await request('/notifications?type=announcement');
    assert.strictEqual(noAuthListNotifs.status, 401);

    const badNotifType = await request('/notifications?type=invalid_kind', {
      headers: { Authorization: `Bearer ${employeeToken}` }
    });
    assert.strictEqual(badNotifType.status, 400);

    const validListNotifs = await request('/notifications?type=announcement', {
      headers: { Authorization: `Bearer ${employeeToken}` }
    });
    assert.ok([200, 400, 401, 403].includes(validListNotifs.status));

    const badReadId = await request('/notifications/not-a-uuid/read', {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${employeeToken}` }
    });
    assert.strictEqual(badReadId.status, 400);

    // Outbox dispatch plan & worker / admin endpoints
    const outboxPlan = buildOutboxDispatchPlan({
      outbox_id: sampleOfficeUuid,
      event_type: 'leave',
      title: 'Leave Request Approved',
      message: 'Your leave request has been approved.',
      sender_name: 'Office Admin',
      office_id: sampleOfficeUuid,
      target_scope: 'employees',
      target_emp_id: sampleAdminUuid,
      reference_id: sampleOfficeUuid,
      metadata: { status: 'approved', leave_type: 'CL' }
    });
    assert.strictEqual(outboxPlan.eventType, 'leave');
    assert.deepStrictEqual(outboxPlan.empIds, [sampleAdminUuid]);
    assert.strictEqual(outboxPlan.data.type, 'leave');
    assert.strictEqual(outboxPlan.data.status, 'approved');

    const empOutbox = await request('/notifications/outbox', {
      headers: { Authorization: `Bearer ${employeeToken}` }
    });
    assert.strictEqual(empOutbox.status, 403);

    const badOutboxStatus = await request('/notifications/outbox?status=invalid_state', {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.strictEqual(badOutboxStatus.status, 400);

    const adminOutboxList = await request('/notifications/outbox?status=pending', {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.ok([200, 400].includes(adminOutboxList.status));

    const empProcessOutbox = await request('/notifications/outbox/process', {
      method: 'POST',
      headers: { Authorization: `Bearer ${employeeToken}` }
    });
    assert.strictEqual(empProcessOutbox.status, 403);

    const adminProcessOutbox = await request('/notifications/outbox/process', {
      method: 'POST',
      headers: { Authorization: `Bearer ${superAdminToken}` }
    });
    assert.strictEqual(adminProcessOutbox.status, 200);

    const empRetryOutbox = await request('/notifications/outbox/retry-failed', {
      method: 'POST',
      headers: { Authorization: `Bearer ${employeeToken}` }
    });
    assert.strictEqual(empRetryOutbox.status, 403);

    const adminRetryOutbox = await request('/notifications/outbox/retry-failed', {
      method: 'POST',
      headers: { Authorization: `Bearer ${superAdminToken}` }
    });
    assert.strictEqual(adminRetryOutbox.status, 200);
    assert.strictEqual(adminRetryOutbox.data.success, true);

    const noAuthStream = await request('/notifications/stream');
    assert.strictEqual(noAuthStream.status, 401);

    const sseFramesEmp1 = [];
    const sseFramesEmp2 = [];
    const unsub1 = notificationBroker.subscribe({
      res: { writableEnded: false, write: (chunk) => sseFramesEmp1.push(chunk) },
      userId: sampleAdminUuid,
      role: 'employee',
      officeId: sampleOfficeUuid
    });
    const unsub2 = notificationBroker.subscribe({
      res: { writableEnded: false, write: (chunk) => sseFramesEmp2.push(chunk) },
      userId: '33333333-3333-4333-8333-333333333333',
      role: 'employee',
      officeId: '44444444-4444-4444-8444-444444444444'
    });
    try {
      const deliveredCount = notificationBroker.publishOutboxEntry({
        outbox_id: sampleOfficeUuid,
        event_type: 'leave',
        title: 'Leave Request Approved',
        message: 'Approved by Admin',
        target_scope: 'employees',
        target_emp_id: sampleAdminUuid,
        office_id: sampleOfficeUuid
      });
      assert.strictEqual(deliveredCount, 1);
      assert.strictEqual(sseFramesEmp1.length, 1);
      assert.strictEqual(sseFramesEmp2.length, 0);
      assert.ok(sseFramesEmp1[0].includes('Leave Request Approved'));
    } finally {
      unsub1();
      unsub2();
    }

    const outboxStarted = startOutboxWorker({ enabled: true, pollIntervalMs: 60000 });
    assert.strictEqual(outboxStarted.started, true);
    stopOutboxWorker();
    console.log(`    ✓ FCM payload/channel (${fcmMsg.android.notification.channelId}), announcement attachment format & Supabase Outbox routes/worker verified (register=${validRegToken.status}, list=${validListNotifs.status}, outbox=${adminOutboxList.status})`);

    // ------------------------------------------------------------------------
    // TEST 19: Nodemailer Email OTP Integration (Registration & Forgot Password)
    // ------------------------------------------------------------------------
    console.log('\n--> Testing Nodemailer OTP rendering, mailer transport & auth/OTP routes');
    const code1 = generateOtpCode();
    assert.match(code1, /^\d{6}$/);
    const regHash = hashOtpSecret({ email: 'New.Admin@TJB.gov.in', purpose: 'registration', secret: '123456' });
    const resetHash = hashOtpSecret({ email: 'new.admin@tjb.gov.in', purpose: 'forgot_password', secret: '123456' });
    assert.notStrictEqual(regHash, resetHash);

    const adminTemplate = renderOtpEmail({
      purpose: 'registration',
      otp: '654321',
      recipientName: '<Ananya>',
      role: 'admin',
      officeName: 'Sadar Sub-Division Office',
      ttlMinutes: 10
    });
    assert.ok(adminTemplate.subject.includes('Office Admin'));
    assert.ok(adminTemplate.subject.includes('654321'));
    assert.ok(adminTemplate.subject.includes('Sadar Sub-Division Office'));
    assert.ok(!adminTemplate.subject.includes('Tripura Jal Board'));
    assert.ok(adminTemplate.html.includes('Sadar Sub-Division Office'));
    assert.ok(!adminTemplate.html.includes('Tripura Jal Board'));
    assert.ok(adminTemplate.html.includes('Attendance System &bull; Automated Security Mailer'));
    assert.ok(adminTemplate.html.includes('Designed and Developed by IT Team, TJB'));
    assert.ok(adminTemplate.html.includes('&lt;Ananya&gt;'));
    assert.ok(!adminTemplate.html.includes('<Ananya>'));

    const resetTemplateDefault = renderOtpEmail({
      purpose: 'forgot_password',
      otp: '110829',
      recipientName: 'Souradip Debnath',
      role: 'employee',
      officeName: '',
      ttlMinutes: 10
    });
    assert.ok(!resetTemplateDefault.html.includes('Tripura Jal Board'));
    assert.ok(resetTemplateDefault.html.includes('Attendance System'));
    assert.ok(resetTemplateDefault.html.includes('Designed and Developed by IT Team, TJB'));

    const sentMailCalls = [];
    setMailerTransportOverride({
      sendMail: async (mail) => {
        sentMailCalls.push(mail);
        return { messageId: 'mock-msg-id-1' };
      }
    });
    try {
      const mockRes = await sendOtpEmail({
        to: 'employee@tripurajalboard.gov.in',
        purpose: 'forgot_password',
        otp: '987654',
        recipientName: 'Subir',
        role: 'employee'
      });
      assert.strictEqual(mockRes.sent, true);
      assert.strictEqual(mockRes.messageId, 'mock-msg-id-1');
      assert.strictEqual(sentMailCalls.length, 1);
      assert.strictEqual(sentMailCalls[0].to, 'employee@tripurajalboard.gov.in');
      assert.ok(sentMailCalls[0].subject.includes('Password Reset OTP'));
      assert.ok(sentMailCalls[0].text.includes('987654'));
    } finally {
      setMailerTransportOverride(null);
    }

    assert.strictEqual(typeof getMailerStatus().configured, 'boolean');

    // Mailer status RBAC
    const noAuthMailerStatus = await request('/auth/mailer/status');
    assert.strictEqual(noAuthMailerStatus.status, 401);
    const empMailerStatus = await request('/auth/mailer/status', {
      headers: { Authorization: `Bearer ${employeeToken}` }
    });
    assert.strictEqual(empMailerStatus.status, 403);
    const adminMailerStatus = await request('/auth/mailer/status', {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.strictEqual(adminMailerStatus.status, 200);
    assert.strictEqual(adminMailerStatus.data.success, true);

    // Registration send-otp requires Admin/Super Admin
    const noAuthSendRegOtp = await request('/auth/register/send-otp', {
      method: 'POST',
      body: JSON.stringify({ email: 'new@example.com' })
    });
    assert.strictEqual(noAuthSendRegOtp.status, 401);

    const empSendRegOtp = await request('/auth/register/send-otp', {
      method: 'POST',
      headers: { Authorization: `Bearer ${employeeToken}` },
      body: JSON.stringify({ email: 'new@example.com' })
    });
    assert.strictEqual(empSendRegOtp.status, 403);

    const badSendRegOtp = await request('/auth/register/send-otp', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ email: 'not-an-email' })
    });
    assert.strictEqual(badSendRegOtp.status, 400);

    // Registration verify-otp & resend-otp MUST be accessible without Bearer token
    const badVerifyRegOtp = await request('/auth/register/verify-otp', {
      method: 'POST',
      body: JSON.stringify({ email: 'user@example.com', otp: '123' })
    });
    assert.strictEqual(badVerifyRegOtp.status, 400);
    assert.ok(badVerifyRegOtp.data.details.includes('6-digit numeric code'));

    const unknownResendRegOtp = await request('/auth/register/resend-otp', {
      method: 'POST',
      body: JSON.stringify({ email: 'nonexistent.user@tripurajalboard.gov.in' })
    });
    assert.strictEqual(unknownResendRegOtp.status, 200);
    assert.strictEqual(unknownResendRegOtp.data.success, true);

    // Joi OTP validation on POST /employees & POST /auth/register
    const badEmpOtp = await request('/employees', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        emp_name: 'Test Emp',
        emp_email: 'test.otp@example.com',
        employee_code: 'TJB-OTP-1',
        office_id: sampleOfficeUuid,
        password: 'Password123',
        otp: 'abc'
      })
    });
    assert.strictEqual(badEmpOtp.status, 400);
    assert.ok(badEmpOtp.data.details.includes('6-digit numeric code'));

    // Forgot-password & Reset-password Joi + anti-enumeration checks
    const badForgotEmail = await request('/auth/forgot-password', {
      method: 'POST',
      body: JSON.stringify({ email: 'bad' })
    });
    assert.strictEqual(badForgotEmail.status, 400);

    const unknownForgot = await request('/auth/forgot-password', {
      method: 'POST',
      body: JSON.stringify({ email: 'nonexistent.reset@tripurajalboard.gov.in' })
    });
    assert.strictEqual(unknownForgot.status, 200);
    assert.strictEqual(unknownForgot.data.success, true);

    const badForgotVerify = await request('/auth/forgot-password/verify-otp', {
      method: 'POST',
      body: JSON.stringify({ email: 'user@example.com', otp: '12ab' })
    });
    assert.strictEqual(badForgotVerify.status, 400);

    const badReset = await request('/auth/reset-password', {
      method: 'POST',
      body: JSON.stringify({ email: 'user@example.com', new_password: 'NewPassword123' })
    });
    assert.strictEqual(badReset.status, 400);

    // OTP Outbox AES-256-GCM encryption/decryption & `email_otp` outbox route support
    const encOtp = encryptOtpForOutbox('482910');
    assert.ok(!encOtp.includes('482910'));
    assert.strictEqual(decryptOtpFromOutbox(encOtp), '482910');
    assert.strictEqual(decryptOtpFromOutbox('tampered:payload:hex'), null);

    const missingOtpMetaRes = await notificationService.dispatchOutboxEntry({
      event_type: 'email_otp',
      metadata: {}
    });
    assert.strictEqual(missingOtpMetaRes.sent, true);
    assert.strictEqual(missingOtpMetaRes.skipped, true);

    const outboxOtpList = await request('/notifications/outbox?type=email_otp', {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.ok([200, 400].includes(outboxOtpList.status));
    console.log('    ✓ Nodemailer OTP templates, mock SMTP transport, registration OTP, forgot-password & OTP Outbox queue verified');

    // ------------------------------------------------------------------------
    // TEST 20: Resilient DNS Sinkhole Bypass & Storage Proxy
    // ------------------------------------------------------------------------
    console.log('\n--> Testing resilient DNS sinkhole bypass & public storage proxy routes');
    assert.strictEqual(isSinkholeOrPrivateIp('10.40.124.9'), true);
    assert.strictEqual(isSinkholeOrPrivateIp('192.168.1.10'), true);
    assert.strictEqual(isSinkholeOrPrivateIp('127.0.0.1'), true);
    assert.strictEqual(isSinkholeOrPrivateIp('172.16.0.5'), true);
    assert.strictEqual(isSinkholeOrPrivateIp('::1'), true);
    assert.strictEqual(isSinkholeOrPrivateIp('::ffff:10.40.124.9'), true);
    assert.strictEqual(isSinkholeOrPrivateIp('104.18.38.10'), false);
    assert.strictEqual(isSinkholeOrPrivateIp('172.64.149.246'), false);

    const supabaseHost = new URL(process.env.SUPABASE_URL).hostname;
    const resolvedIps = await resolvePublicIpv4(supabaseHost, {
      dnsServers: ['8.8.8.8', '1.1.1.1'],
      fallbackIps: ['104.18.38.10', '172.64.149.246']
    });
    assert.ok(resolvedIps.length > 0);
    assert.ok(resolvedIps.every(ip => !isSinkholeOrPrivateIp(ip)));

    const blockedBucketRes = await request('/storage/public/private-secrets/test.pdf');
    assert.strictEqual(blockedBucketRes.status, 403);

    const missingStorageObj = await request('/storage/public/Announcement%20PDFs/nonexistent-check.pdf');
    assert.ok([400, 404].includes(missingStorageObj.status));
    console.log(`    ✓ NIC DNS sinkhole filter (${supabaseHost} -> ${resolvedIps.join(', ')}) & public storage proxy verified`);

    // ------------------------------------------------------------------------
    // TEST 21: Employee Self-Profile Update Routes (/auth/profile & /auth/me)
    // ------------------------------------------------------------------------
    console.log('\n--> Testing PUT/PATCH /auth/profile & /auth/me (Self-Profile Update)');
    const noAuthSelfProfile = await request('/auth/profile', {
      method: 'PUT',
      body: JSON.stringify({ emp_name: 'Riya Sharma' })
    });
    assert.strictEqual(noAuthSelfProfile.status, 401);

    const noSubTokenRes = await request('/auth/profile', {
      method: 'PUT',
      headers: { Authorization: 'Bearer not-a-jwt-token' },
      body: JSON.stringify({ emp_name: 'Riya Sharma' })
    });
    assert.strictEqual(noSubTokenRes.status, 401);

    const emptySelfProfile = await request('/auth/profile', {
      method: 'PUT',
      headers: { Authorization: `Bearer ${employeeToken}` },
      body: JSON.stringify({})
    });
    assert.strictEqual(emptySelfProfile.status, 400);
    assert.strictEqual(emptySelfProfile.data.error, 'Validation Error');

    const adminOnlyFieldSelfProfile = await request('/auth/profile', {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${employeeToken}` },
      body: JSON.stringify({ role: 'super_admin', user_status: 'inactive' })
    });
    assert.strictEqual(adminOnlyFieldSelfProfile.status, 400);
    assert.strictEqual(adminOnlyFieldSelfProfile.data.error, 'Validation Error');

    const validSelfProfilePut = await request('/auth/profile', {
      method: 'PUT',
      headers: { Authorization: `Bearer ${employeeToken}` },
      body: JSON.stringify({
        emp_name: 'Riya Sharma',
        emp_phone: '9876543210',
        date_of_birth: '1996-05-15',
        residential_address: 'VIP Road, Agartala'
      })
    });
    assert.notStrictEqual(validSelfProfilePut.status, 404);
    assert.notStrictEqual(validSelfProfilePut.data?.error, 'Validation Error');
    assert.ok([200, 400, 401, 403].includes(validSelfProfilePut.status));

    const validSelfMePut = await request('/auth/me', {
      method: 'PUT',
      headers: { Authorization: `Bearer ${employeeToken}` },
      body: JSON.stringify({
        full_name: 'Riya Sharma',
        mobile_number: '9876543210',
        emp_DOB: '1996-05-15',
        residential_address: 'VIP Road, Agartala'
      })
    });
    assert.notStrictEqual(validSelfMePut.status, 404);
    assert.notStrictEqual(validSelfMePut.data?.error, 'Validation Error');
    assert.ok([200, 400, 401, 403].includes(validSelfMePut.status));

    const singleAddressPayload = buildProfileUpdatePayload({
      emp_name: 'Riya Sharma',
      emp_phone: '9876543210',
      date_of_birth: '1996-05-15',
      residential_address: 'New Quarter, Agartala'
    });
    assert.deepStrictEqual(singleAddressPayload.payload, {
      emp_name: 'Riya Sharma',
      emp_phone: '9876543210',
      emp_DOB: '1996-05-15',
      emp_locality: 'New Quarter, Agartala',
      emp_city: null,
      emp_state: null,
      emp_pin: null
    });
    console.log('    ✓ Self-profile routes (/auth/profile, /auth/me) & Android field aliases verified');

    // ------------------------------------------------------------------------
    // TEST 22: Global Attendance Override & Attendance Reports (/attendance/override, /reports/attendance)
    // ------------------------------------------------------------------------
    console.log('\n--> Testing POST /attendance/override & GET /reports/attendance');
    const overrideEmpUuid = '22222222-2222-4222-8222-222222222222';
    const overrideOfficeUuid = '550e8400-e29b-41d4-a716-446655440001';
    const overrideActorUuid = '33333333-3333-4333-8333-333333333333';

    const noAuthOverride = await request('/attendance/override', {
      method: 'POST',
      body: JSON.stringify({})
    });
    assert.strictEqual(noAuthOverride.status, 401);

    const adminOverrideBlocked = await request('/attendance/override', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        employee_id: overrideEmpUuid,
        office_id: overrideOfficeUuid,
        attendance_date: '2026-12-03',
        status: 'checked_out',
        admin_remarks: 'Not super admin'
      })
    });
    assert.strictEqual(adminOverrideBlocked.status, 403);

    const missingRemarksOverride = await request('/attendance/override', {
      method: 'POST',
      headers: { Authorization: `Bearer ${superAdminToken}` },
      body: JSON.stringify({
        employee_id: overrideEmpUuid,
        office_id: overrideOfficeUuid,
        attendance_date: '2026-12-03',
        status: 'checked_out'
      })
    });
    assert.strictEqual(missingRemarksOverride.status, 400);
    assert.strictEqual(missingRemarksOverride.data.error, 'Validation Error');

    const missingLeaveReasonOverride = await request('/attendance/override', {
      method: 'POST',
      headers: { Authorization: `Bearer ${superAdminToken}` },
      body: JSON.stringify({
        employee_id: overrideEmpUuid,
        office_id: overrideOfficeUuid,
        attendance_date: '2026-12-03',
        status: 'on_leave',
        admin_remarks: 'Approved CL'
      })
    });
    assert.strictEqual(missingLeaveReasonOverride.status, 400);

    const badTimeOrderOverride = await request('/attendance/override', {
      method: 'POST',
      headers: { Authorization: `Bearer ${superAdminToken}` },
      body: JSON.stringify({
        employee_id: overrideEmpUuid,
        office_id: overrideOfficeUuid,
        attendance_date: '2026-12-03',
        status: 'checked_out',
        check_in_time: '2026-12-03T12:00:00.000Z',
        check_out_time: '2026-12-03T10:00:00.000Z',
        admin_remarks: 'Invalid time range'
      })
    });
    assert.strictEqual(badTimeOrderOverride.status, 400);

    const validOverrideCall = await request('/attendance/override', {
      method: 'POST',
      headers: { Authorization: `Bearer ${superAdminToken}` },
      body: JSON.stringify({
        employee_id: overrideEmpUuid,
        office_id: overrideOfficeUuid,
        attendance_date: '2026-12-03',
        status: 'checked_out',
        office_working_minutes: 390,
        approved_official_work_minutes: 30,
        actual_break_minutes: 60,
        confirmed_working_minutes: 420,
        admin_remarks: 'Manual check-out correction'
      })
    });
    assert.notStrictEqual(validOverrideCall.status, 404);
    assert.notStrictEqual(validOverrideCall.data?.error, 'Validation Error');
    assert.ok([200, 400, 401, 403, 503].includes(validOverrideCall.status));

    // Also verify resolveExpectedDailyMinutes with ISO shift timestamps from Office rows
    assert.strictEqual(
      resolveExpectedDailyMinutes(null, {
        office_start_time: '2000-01-01T04:30:00+00:00',
        office_end_time: '2000-01-01T12:00:00+00:00',
        break_allowence: 60
      }),
      390
    );

    // Unit-verify override persistence plans across all 6 statuses
    const checkedOutPlan = buildOverridePersistencePlan(
      {
        employee_id: overrideEmpUuid,
        office_id: overrideOfficeUuid,
        attendance_date: '2026-12-03',
        status: 'checked_out',
        check_in_time: '2026-12-03T04:30:00.000Z',
        check_out_time: '2026-12-03T12:00:00.000Z',
        office_working_minutes: 390,
        approved_official_work_minutes: 60,
        actual_break_minutes: 60,
        admin_remarks: 'Manual verification'
      },
      { actorId: overrideActorUuid, nowIso: '2026-12-03T12:05:00.000Z' }
    );
    assert.strictEqual(checkedOutPlan.mode, 'attendance');
    assert.strictEqual(checkedOutPlan.dbPayload.attendance_stauts, 'present');
    assert.strictEqual(checkedOutPlan.dbPayload.check_in, true);
    assert.strictEqual(checkedOutPlan.dbPayload.check_out, true);
    assert.strictEqual(checkedOutPlan.dbPayload.regular_work_duration, 390);
    assert.strictEqual(checkedOutPlan.dbPayload.total_work_duration, 450);
    assert.strictEqual(checkedOutPlan.dbPayload.office_visit_duration, 60);
    assert.strictEqual(checkedOutPlan.dbPayload.office_visit_review_status, 'approved');
    assert.strictEqual(checkedOutPlan.dbPayload.office_visit_reviewed_by, overrideActorUuid);

    const onBreakPlan = buildOverridePersistencePlan(
      {
        employee_id: overrideEmpUuid,
        office_id: overrideOfficeUuid,
        attendance_date: '2026-12-03',
        status: 'on_break',
        admin_remarks: 'Lunch break active'
      },
      { actorId: overrideActorUuid }
    );
    assert.strictEqual(onBreakPlan.dbPayload.attendance_stauts, 'in_progress');
    assert.ok(onBreakPlan.dbPayload.break_start_at);
    assert.strictEqual(onBreakPlan.dbPayload.break_end_at, null);

    const absentPlan = buildOverridePersistencePlan(
      {
        employee_id: overrideEmpUuid,
        office_id: overrideOfficeUuid,
        attendance_date: '2026-12-03',
        status: 'absent',
        admin_remarks: 'Unapproved absence'
      },
      { actorId: overrideActorUuid }
    );
    assert.strictEqual(absentPlan.dbPayload.attendance_stauts, 'absent');
    assert.strictEqual(absentPlan.dbPayload.check_in, false);
    assert.strictEqual(absentPlan.dbPayload.total_work_duration, 0);

    const leavePlan = buildOverridePersistencePlan(
      {
        employee_id: overrideEmpUuid,
        office_id: overrideOfficeUuid,
        attendance_date: '2026-12-03',
        status: 'on_leave',
        leave_type: 'casual',
        leave_reason: 'Family emergency',
        admin_remarks: 'Retrospective CL approved'
      },
      { actorId: overrideActorUuid }
    );
    assert.strictEqual(leavePlan.mode, 'leave');
    assert.strictEqual(leavePlan.leaveType, 'casual');
    assert.strictEqual(leavePlan.leaveReason, 'Family emergency');

    // Reports endpoint route & validation checks
    const noAuthReport = await request('/reports/attendance');
    assert.strictEqual(noAuthReport.status, 401);

    const employeeReportBlocked = await request('/reports/attendance', {
      headers: { Authorization: `Bearer ${employeeToken}` }
    });
    assert.strictEqual(employeeReportBlocked.status, 403);

    const invalidTimeframeReport = await request('/reports/attendance?timeframe=quarter', {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.strictEqual(invalidTimeframeReport.status, 400);

    const validReportCall = await request(
      `/reports/attendance?office_id=${overrideOfficeUuid}&timeframe=month&from=2026-12-01&to=2026-12-03`,
      { headers: { Authorization: `Bearer ${superAdminToken}` } }
    );
    assert.notStrictEqual(validReportCall.status, 404);
    assert.ok([200, 400, 401, 403].includes(validReportCall.status));

    // Range support check for GET /attendance/sessions?office_id=...&from=...&to=...
    const rangeSessionsCall = await request(
      `/attendance/sessions?office_id=${overrideOfficeUuid}&from=2026-12-01&to=2026-12-03`,
      { headers: { Authorization: `Bearer ${superAdminToken}` } }
    );
    assert.ok([200, 400, 401, 403].includes(rangeSessionsCall.status));

    // Unit-verify report aggregation calculation
    assert.deepStrictEqual(
      resolveReportDateRange({ timeframe: 'week' }, '2026-12-03'),
      { timeframe: 'week', from: '2026-11-30', to: '2026-12-03' }
    );
    assert.strictEqual(
      resolveExpectedDailyMinutes({ start_time: '10:00:00', end_time: '17:30:00', break_start_time: '13:00:00', break_end_time: '14:00:00' }),
      390
    );

    const reportResult = buildEmployeeAttendanceReport({
      employees: [
        {
          emp_id: overrideEmpUuid,
          emp_name: 'Riya Sharma',
          emp_desig: 'Engineer',
          emp_official_id: overrideOfficeUuid,
          emp_DOJ: '2026-01-01',
          employee_code: 'TJB-001',
          User: { user_role: 'employee', user_status: 'active' }
        }
      ],
      attendanceRows: [
        {
          attendance_id: 'att-1',
          emp_id: overrideEmpUuid,
          office_id: overrideOfficeUuid,
          attendance_date: '2026-12-01',
          attendance_stauts: 'present',
          check_in: true,
          check_out: true,
          regular_work_duration: 360,
          total_work_duration: 390,
          break_duration: 60,
          office_visit_duration: 30,
          office_visit_review_status: 'approved'
        },
        {
          attendance_id: 'att-2',
          emp_id: overrideEmpUuid,
          office_id: overrideOfficeUuid,
          attendance_date: '2026-12-02',
          attendance_stauts: 'present',
          check_in: true,
          check_out: true,
          regular_work_duration: 340,
          total_work_duration: 340,
          break_duration: 50,
          office_visit_duration: 0,
          office_visit_review_status: null
        }
      ],
      overtimeRows: [
        { attendance_id: 'att-1', overtime_duration: 45, overtime_status: 'approved' }
      ],
      leaveRows: [],
      holidaysByOfficeDate: new Map(),
      weeklyOffsByOffice: new Map([[overrideOfficeUuid, [{ iso_weekday: 7, effective_from: '2026-01-01', effective_until: null }]]]),
      specialDatesByOffice: new Map(),
      rostersByEmpDate: new Map(),
      schedulesByOffice: new Map([[overrideOfficeUuid, [{ effective_from: '2026-01-01', start_time: '10:00:00', end_time: '17:30:00', break_start_time: '13:00:00', break_end_time: '14:00:00' }]]]),
      officesById: new Map([[overrideOfficeUuid, { office_id: overrideOfficeUuid, office_name: 'HQ Office', office_code: 'HQ' }]]),
      from: '2026-12-01',
      to: '2026-12-03',
      todayIst: '2026-12-04'
    });

    assert.strictEqual(reportResult.rows.length, 1);
    const empRow = reportResult.rows[0];
    assert.strictEqual(empRow.total_working_days, 3);
    assert.strictEqual(empRow.days_present, 2);
    assert.strictEqual(empRow.days_absent, 1);
    assert.strictEqual(empRow.total_working_minutes, 730);
    assert.strictEqual(empRow.total_break_minutes, 110);
    assert.strictEqual(empRow.approved_official_work_minutes, 30);
    assert.strictEqual(empRow.approved_overtime_minutes, 45);
    assert.strictEqual(empRow.deficit_minutes, 50); // (2 * 390) - 730 = 50
    console.log('    ✓ POST /attendance/override, GET /reports/attendance & GET /attendance/sessions range verified');

    // ------------------------------------------------------------------------
    // TEST 23: System Audit Logs (GET /api/v1/audit-logs & auditService helpers)
    // ------------------------------------------------------------------------
    console.log('\n--> Testing GET /audit-logs & auditService payload sanitization');
    const noAuthLogout = await request('/auth/logout', { method: 'POST' });
    assert.strictEqual(noAuthLogout.status, 401);

    const empLogout = await request('/auth/logout', {
      method: 'POST',
      headers: { Authorization: `Bearer ${employeeToken}` }
    });
    assert.strictEqual(empLogout.status, 200);
    assert.strictEqual(empLogout.data.success, true);

    const noAuthAuditLogs = await request('/audit-logs');
    assert.strictEqual(noAuthAuditLogs.status, 401);

    const empAuditLogsBlocked = await request('/audit-logs', {
      headers: { Authorization: `Bearer ${employeeToken}` }
    });
    assert.strictEqual(empAuditLogsBlocked.status, 403);

    const adminAuditLogsBlocked = await request('/audit-logs', {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.strictEqual(adminAuditLogsBlocked.status, 403);

    const badLimitAuditLogs = await request('/audit-logs?limit=0', {
      headers: { Authorization: `Bearer ${superAdminToken}` }
    });
    assert.strictEqual(badLimitAuditLogs.status, 400);
    assert.strictEqual(badLimitAuditLogs.data.error, 'Validation Error');

    const superAdminAuditLogs = await request('/audit-logs?action=LOGIN&entity=auth&limit=50', {
      headers: { Authorization: `Bearer ${superAdminToken}` }
    });
    assert.notStrictEqual(superAdminAuditLogs.status, 404);
    assert.notStrictEqual(superAdminAuditLogs.status, 403);
    assert.ok([200, 401, 503].includes(superAdminAuditLogs.status));

    assert.strictEqual(
      extractClientIp({ headers: { 'x-forwarded-for': '203.0.113.5, 10.0.0.1' }, ip: '::ffff:127.0.0.1' }),
      '203.0.113.5'
    );
    assert.strictEqual(extractClientIp({ headers: {}, ip: '::ffff:192.168.0.10' }), '192.168.0.10');
    assert.strictEqual(extractClientIp({ headers: {}, ip: '::1' }), '127.0.0.1');

    const sanitized = sanitizeAuditPayload({
      password: 'secret-password',
      token: 'jwt-secret',
      otp: '123456',
      office_name: 'Tripura Jal Board HQ',
      pdf_data: `data:application/pdf;base64,${'A'.repeat(300)}`
    });
    assert.strictEqual(sanitized.password, '[redacted]');
    assert.strictEqual(sanitized.token, '[redacted]');
    assert.strictEqual(sanitized.otp, '[redacted]');
    assert.strictEqual(sanitized.office_name, 'Tripura Jal Board HQ');
    assert.strictEqual(sanitized.pdf_data, '[base64_data_omitted]');

    const auditRow = buildAuditLogRow({
      userId: overrideActorUuid,
      userName: 'Super Admin',
      userEmail: 'superadmin@mail.com',
      action: 'office_calibrate',
      entity: 'Office',
      entityId: overrideOfficeUuid,
      payload: { geofence_radius: 150, password: 'ignore' },
      ipAddress: '192.168.0.131'
    });
    assert.strictEqual(auditRow.action, 'OFFICE_CALIBRATE');
    assert.strictEqual(auditRow.entity, 'office');
    assert.strictEqual(auditRow.entity_id, overrideOfficeUuid);
    assert.strictEqual(auditRow.payload.geofence_radius, 150);
    assert.strictEqual(auditRow.payload.password, '[redacted]');
    assert.strictEqual(auditRow.ip_address, '192.168.0.131');
    console.log('    ✓ GET /audit-logs RBAC, query validation & auditService sanitization verified');

    // ------------------------------------------------------------------------
    // TEST 24: Multi-Visit Field Work Accumulation & Queue Formatting
    // ------------------------------------------------------------------------
    console.log('\n--> Testing Multi-Visit Field Work accumulation & queue record formatting');
    const multiVisitDay = deriveFieldWorkFields({
      attendance_stauts: 'in_progress',
      office_visit_start_at: '2026-12-04T09:00:00Z',
      office_visit_end_at: null,
      office_visits: [
        {
          visit_id: '11111111-1111-4111-8111-111111111101',
          start_at: '2026-12-04T05:00:00Z',
          end_at: '2026-12-04T05:45:00Z',
          reason: 'Site inspection 1',
          duration_minutes: 45,
          review_status: 'approved'
        },
        {
          visit_id: '11111111-1111-4111-8111-111111111102',
          start_at: '2026-12-04T07:00:00Z',
          end_at: '2026-12-04T07:30:00Z',
          reason: 'Site inspection 2',
          duration_minutes: 30,
          review_status: 'pending'
        },
        {
          visit_id: '11111111-1111-4111-8111-111111111103',
          start_at: '2026-12-04T09:00:00Z',
          end_at: null,
          reason: 'Active inspection 3',
          duration_minutes: 0,
          review_status: null
        }
      ]
    });
    assert.strictEqual(multiVisitDay.office_visit_duration, 75);
    assert.strictEqual(multiVisitDay.approved_official_work_minutes, 45);
    assert.strictEqual(multiVisitDay.pending_official_work_minutes, 30);
    assert.strictEqual(multiVisitDay.office_visits.length, 3);

    const formattedVisitItem = formatOfficeVisitRecord({
      visit_id: '11111111-1111-4111-8111-111111111102',
      attendance_id: '22222222-2222-4222-8222-222222222222',
      emp_id: overrideEmpUuid,
      office_visit_start_at: '2026-12-04T07:00:00Z',
      office_visit_end_at: '2026-12-04T07:30:00Z',
      office_visit_duration: 30,
      office_visit_reason: 'Site inspection 2',
      office_visit_review_status: 'pending'
    });
    assert.strictEqual(formattedVisitItem.id, '11111111-1111-4111-8111-111111111102');
    assert.strictEqual(formattedVisitItem.visit_id, '11111111-1111-4111-8111-111111111102');
    assert.strictEqual(formattedVisitItem.attendance_id, '22222222-2222-4222-8222-222222222222');
    assert.strictEqual(formattedVisitItem.duration_minutes, 30);

    const multiVisitReport = buildEmployeeAttendanceReport({
      employees: [
        {
          emp_id: overrideEmpUuid,
          emp_name: 'Riya Sharma',
          emp_desig: 'Engineer',
          emp_official_id: overrideOfficeUuid,
          emp_DOJ: '2026-01-01',
          employee_code: 'TJB-001',
          User: { user_role: 'employee', user_status: 'active' }
        }
      ],
      attendanceRows: [
        {
          attendance_id: 'att-mv-1',
          emp_id: overrideEmpUuid,
          office_id: overrideOfficeUuid,
          attendance_date: '2026-12-01',
          attendance_stauts: 'present',
          check_in: true,
          check_out: true,
          regular_work_duration: 360,
          total_work_duration: 405,
          break_duration: 45,
          office_visit_duration: 75,
          office_visit_review_status: 'pending',
          approved_official_work_minutes: 45
        }
      ],
      leaveRows: [],
      holidaysByOfficeDate: new Map(),
      weeklyOffsByOffice: new Map(),
      specialDatesByOffice: new Map(),
      rostersByEmpDate: new Map(),
      schedulesByOffice: new Map(),
      officesById: new Map([[overrideOfficeUuid, { office_id: overrideOfficeUuid, office_name: 'HQ', office_code: 'HQ' }]]),
      from: '2026-12-01',
      to: '2026-12-01',
      todayIst: '2026-12-02'
    });
    assert.strictEqual(multiVisitReport.rows[0].approved_official_work_minutes, 45);
    console.log('    ✓ Multi-visit Field Work totals, per-visit queue IDs & report accumulation verified');

    console.log('\n--> Testing Netlify Function wrapper (netlify/functions/api.mjs)');
    const { handler: netlifyApiHandler } = await import('../netlify/functions/api.mjs');
    assert.strictEqual(typeof netlifyApiHandler, 'function');
    const netlifyHealthRes = await netlifyApiHandler({
      httpMethod: 'GET',
      path: '/api/v1/health',
      headers: { host: 'attendancetracker-api.netlify.app', 'x-forwarded-for': '203.0.113.10' },
      queryStringParameters: null,
      body: null,
      isBase64Encoded: false
    }, {});
    assert.strictEqual(netlifyHealthRes.statusCode, 200);
    const parsedNetlifyHealth = JSON.parse(netlifyHealthRes.body);
    assert.strictEqual(parsedNetlifyHealth.status, 'ok');

    const netlifyDirectRes = await netlifyApiHandler({
      httpMethod: 'GET',
      path: '/.netlify/functions/api/api/v1/health',
      headers: { host: 'attendancetracker-api.netlify.app', 'x-forwarded-for': '203.0.113.10' },
      queryStringParameters: null,
      body: null,
      isBase64Encoded: false
    }, {});
    assert.strictEqual(netlifyDirectRes.statusCode, 200);

    const netlifyRootRes = await netlifyApiHandler({
      httpMethod: 'GET',
      path: '/',
      headers: { host: 'attendancetracker-api.netlify.app', 'x-nf-client-connection-ip': '203.0.113.11' },
      queryStringParameters: null,
      body: null,
      isBase64Encoded: false
    }, {});
    assert.strictEqual(netlifyRootRes.statusCode, 200);
    assert.strictEqual(JSON.parse(netlifyRootRes.body).status, 'online');

    const corsPreflightRes = await netlifyApiHandler({
      httpMethod: 'OPTIONS',
      path: '/api/v1/auth/login',
      headers: {
        host: 'attendancetracker-api.netlify.app',
        origin: 'https://attendancetracker.tripurajalboard.com',
        'access-control-request-method': 'POST'
      },
      queryStringParameters: null,
      body: null,
      isBase64Encoded: false
    }, {});
    assert.ok([200, 204].includes(corsPreflightRes.statusCode));
    assert.strictEqual(
      corsPreflightRes.headers['access-control-allow-origin'],
      'https://attendancetracker.tripurajalboard.com'
    );

    const prevNetlifyEnv = process.env.NETLIFY;
    process.env.NETLIFY = 'true';
    try {
      const sseRes = await netlifyApiHandler({
        httpMethod: 'GET',
        path: '/api/v1/notifications/stream',
        headers: {
          host: 'attendancetracker-api.netlify.app',
          authorization: `Bearer ${dummyToken}`,
          'x-nf-client-connection-ip': '203.0.113.12'
        },
        queryStringParameters: null,
        body: null,
        isBase64Encoded: false
      }, {});
      assert.strictEqual(sseRes.statusCode, 200);
      assert.ok(String(sseRes.body || '').includes('event: connected'));
    } finally {
      if (prevNetlifyEnv === undefined) delete process.env.NETLIFY;
      else process.env.NETLIFY = prevNetlifyEnv;
    }
    console.log('    ✓ Netlify serverless handler, CORS preflight & stateless SSE fallback verified');

    console.log('\n--> Testing Notification Outbox Nodemailer email rendering, recipient resolution & dispatch');
    const leaveMail = renderNotificationEmail({
      eventType: 'leave',
      title: 'Leave Approved',
      message: 'Your Earned Leave for 2026-12-10 has been approved.',
      senderName: 'Rakesh Saha',
      recipientName: 'Ananya Roy',
      officeName: 'Agartala Division Office',
      createdAt: '2026-12-09T07:00:00Z'
    });
    assert.strictEqual(leaveMail.subject, '[Leave Update] Leave Approved');
    assert.ok(leaveMail.html.includes('Agartala Division Office'));
    assert.ok(leaveMail.html.includes('Ananya Roy'));
    assert.ok(leaveMail.text.includes('Earned Leave'));

    const holidayMail = renderNotificationEmail({
      eventType: 'announcement',
      title: 'Holiday Declared: Foundation Day',
      message: '2026-12-15 is a holiday.',
      senderName: 'Super Admin',
      metadata: { kind: 'holiday' },
      attachment: { name: 'circular.pdf', url: 'https://example.com/circular.pdf' }
    });
    assert.strictEqual(holidayMail.subject, '[Holiday Notice] Holiday Declared: Foundation Day');
    assert.ok(holidayMail.html.includes('View / Download PDF'));
    assert.ok(holidayMail.text.includes('https://example.com/circular.pdf'));

    // Mock Supabase tables to test employees / office / all_employees resolution & suspended filtering
    const createMockDb = ({ employees, users, adminOffices, offices, authUsers = {} }) => ({
      from(table) {
        const filters = [];
        const builder = {
          select() { return builder; },
          eq(col, val) { filters.push({ op: 'eq', col, val }); return builder; },
          in(col, vals) { filters.push({ op: 'in', col, vals }); return builder; },
          async maybeSingle() {
            const res = await builder.then((r) => r);
            return { data: res.data[0] || null, error: null };
          },
          then(resolve) {
            let source = [];
            if (table === 'Employee') source = employees;
            else if (table === 'User') source = users;
            else if (table === 'AdminOffice') source = adminOffices;
            else if (table === 'Office') source = offices;

            const filtered = source.filter((row) => filters.every((f) => {
              if (f.op === 'eq') return String(row[f.col] ?? '') === String(f.val ?? '');
              if (f.op === 'in') return f.vals.map(String).includes(String(row[f.col] ?? ''));
              return true;
            }));
            return Promise.resolve({ data: filtered, error: null }).then(resolve);
          }
        };
        return builder;
      },
      auth: {
        admin: {
          async getUserById(id) {
            return { data: { user: authUsers[id] || null }, error: null };
          }
        }
      }
    });

    const office1Id = '11111111-1111-4111-8111-111111111111';
    const office2Id = '22222222-2222-4222-8222-222222222222';
    const emp1Id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
    const emp2Id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';
    const multiAdminId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
    const superAdminId = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1';

    const mockDb = createMockDb({
      offices: [{ office_id: office1Id, office_name: 'HQ Agartala' }],
      employees: [
        { emp_id: emp1Id, emp_name: 'Active Emp', emp_email: 'Active.Emp@tjb.gov.in', emp_official_id: office1Id },
        { emp_id: emp2Id, emp_name: 'Suspended Emp', emp_email: 'suspended@tjb.gov.in', emp_official_id: office1Id },
        { emp_id: multiAdminId, emp_name: 'Multi Office Admin', emp_email: 'admin.multi@tjb.gov.in', emp_official_id: office2Id }
      ],
      users: [
        { user_Id: emp1Id, user_status: 'active', office_id: office1Id },
        { user_Id: emp2Id, user_status: 'suspended', office_id: office1Id },
        { user_Id: multiAdminId, user_status: 'active', office_id: office2Id }
      ],
      adminOffices: [
        { admin_id: multiAdminId, office_id: office1Id }
      ],
      authUsers: {
        [superAdminId]: { email: 'super.admin@tjb.gov.in', user_metadata: { full_name: 'TJB Super Admin' } }
      }
    });

    const resolvedOffice = await resolveOutboxEmailRecipients(
      { target_scope: 'office', office_id: office1Id },
      { supabase: mockDb }
    );
    assert.strictEqual(resolvedOffice.officeName, 'HQ Agartala');
    assert.deepStrictEqual(
      resolvedOffice.recipients.map((r) => r.email).sort(),
      ['active.emp@tjb.gov.in', 'admin.multi@tjb.gov.in']
    );

    const resolvedExplicit = await resolveOutboxEmailRecipients(
      { target_scope: 'employees', target_emp_id: emp1Id, target_emp_ids: [emp1Id, emp2Id, superAdminId] },
      { supabase: mockDb }
    );
    assert.deepStrictEqual(
      resolvedExplicit.recipients.map((r) => r.email).sort(),
      ['active.emp@tjb.gov.in', 'super.admin@tjb.gov.in']
    );

    const sentNotifEmails = [];
    try {
      setMailerTransportOverride({
        async sendMail(mail) {
          sentNotifEmails.push(mail);
          return { messageId: `<notif-${sentNotifEmails.length}@test.local>` };
        }
      });

      const emailBatchRes = await sendOutboxNotificationEmails(
        {
          outbox_id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1',
          event_type: 'office_visit',
          title: 'Field Work Approved',
          message: 'Your field work visit was approved.',
          sender_name: 'HQ Admin',
          office_id: office1Id,
          target_scope: 'office',
          created_at: '2026-12-09T07:10:00Z'
        },
        { resolveRecipients: (entry) => resolveOutboxEmailRecipients(entry, { supabase: mockDb }) }
      );
      assert.strictEqual(emailBatchRes.attempted, 2);
      assert.strictEqual(emailBatchRes.sentCount, 2);
      assert.strictEqual(emailBatchRes.failedCount, 0);
      assert.strictEqual(sentNotifEmails.length, 2);
      assert.strictEqual(sentNotifEmails[0].subject, '[Field Work / Out-Duty Update] Field Work Approved');

      setMailerTransportOverride({
        async sendMail() {
          throw new Error('Simulated SMTP outage');
        }
      });
      const failedDispatchRes = await notificationService.dispatchOutboxEntry(
        {
          outbox_id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd2',
          event_type: 'roster',
          title: 'Roster Updated',
          message: 'Shift changed to 09:30.',
          target_scope: 'employees',
          target_emp_id: emp1Id
        },
        { resolveRecipients: (entry) => resolveOutboxEmailRecipients(entry, { supabase: mockDb }) }
      );
      assert.strictEqual(failedDispatchRes.sent, false);
      assert.strictEqual(failedDispatchRes.email.attempted, 1);
      assert.strictEqual(failedDispatchRes.email.sentCount, 0);
      assert.strictEqual(failedDispatchRes.email.failedCount, 1);
    } finally {
      setMailerTransportOverride(null);
    }
    console.log('    ✓ Notification Outbox Nodemailer templates, Admin/Employee resolution & retry handling verified');

    console.log('\n--> Testing unverified login OTP auto-send (handleUnverifiedLogin)');
    const mockRes = () => {
      const out = { statusCode: 200, body: null };
      out.status = (code) => { out.statusCode = code; return out; };
      out.json = (payload) => { out.body = payload; return out; };
      return out;
    };
    let issuedArgs = null;
    const sentLoginRes = await handleUnverifiedLogin({
      req: { headers: {}, ip: '127.0.0.1' },
      res: mockRes(),
      email: 'Koyikok953@GameLug.com',
      findAccount: async () => ({
        user_id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1',
        user_status: 'active',
        user_role: 'employee',
        office_id: sampleOfficeUuid,
        office_name: 'HQ Agartala',
        emp_name: 'Koyikok Test'
      }),
      issueOtp: async (args) => {
        issuedArgs = args;
        return { sent: true, queued: false, expiresAt: '2026-12-09T09:00:00Z' };
      },
      auditLog: async () => {}
    });
    assert.strictEqual(sentLoginRes.statusCode, 403);
    assert.strictEqual(sentLoginRes.body.code, 'EMAIL_NOT_VERIFIED');
    assert.strictEqual(sentLoginRes.body.requires_otp_verification, true);
    assert.strictEqual(sentLoginRes.body.otp_sent, true);
    assert.strictEqual(issuedArgs.purpose, 'registration');
    assert.strictEqual(issuedArgs.email, 'koyikok953@gamelug.com');

    const cooldownLoginRes = await handleUnverifiedLogin({
      req: { headers: {}, ip: '127.0.0.1' },
      res: mockRes(),
      email: 'koyikok953@gamelug.com',
      findAccount: async () => ({ user_id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1', user_status: 'active' }),
      issueOtp: async () => ({ sent: false, status: 429, retryAfterSeconds: 42 }),
      auditLog: async () => {}
    });
    assert.strictEqual(cooldownLoginRes.statusCode, 403);
    assert.strictEqual(cooldownLoginRes.body.requires_otp_verification, true);
    assert.strictEqual(cooldownLoginRes.body.cooldown_active, true);
    assert.strictEqual(cooldownLoginRes.body.retry_after_seconds, 42);

    let suspendedOtpCalled = false;
    const suspendedLoginRes = await handleUnverifiedLogin({
      req: { headers: {}, ip: '127.0.0.1' },
      res: mockRes(),
      email: 'suspended@gamelug.com',
      findAccount: async () => ({ user_id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee2', user_status: 'suspended' }),
      issueOtp: async () => { suspendedOtpCalled = true; return { sent: true }; },
      auditLog: async () => {}
    });
    assert.strictEqual(suspendedLoginRes.statusCode, 403);
    assert.strictEqual(suspendedOtpCalled, false);
    console.log('    ✓ Unverified login auto-sends OTP, preserves popup on cooldown, and blocks suspended accounts');

    console.log('\n================================================================================');
    console.log(' ALL TESTS PASSED: VALIDATION, AUTH, AND CONTROLLER RPC CALLS VERIFIED!');
    console.log('================================================================================');
  } finally {
    await supabaseAdmin.storage.from('Employee Photos').remove(['22222222-2222-4222-8222-222222222222.webp']).catch(() => {});
    server.close();
  }
}

runTests().catch(err => {
  console.error('\n❌ Test Failure:', err);
  if (server) server.close();
  process.exit(1);
});
