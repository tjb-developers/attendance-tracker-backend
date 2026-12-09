import { supabaseAdmin, createUserClient } from '../config/supabase.js';
import { getFirebaseMessaging } from '../config/firebase.js';
import { config } from '../config/env.js';
import { notificationBroker } from './notificationBroker.js';
import { dispatchOtpOutboxEntry } from './otpService.js';
import { isMailerConfigured, sendNotificationEmail } from './mailerService.js';

const STALE_TOKEN_ERROR_CODES = new Set([
  'messaging/registration-token-not-registered',
  'messaging/invalid-registration-token',
  'messaging/invalid-argument',
  'registration-token-not-registered',
  'invalid-registration-token',
  'invalid-argument'
]);

export function normalizeOptionalString(raw) {
  if (raw === undefined || raw === null) return null;
  const trimmed = String(raw).trim();
  if (!trimmed || /^(undefined|null|none|nan)$/i.test(trimmed)) {
    return null;
  }
  return trimmed;
}

export function normalizeValidPdfUrl(raw) {
  const clean = normalizeOptionalString(raw);
  if (!clean) return null;
  return /^https?:\/\//i.test(clean) ? clean : null;
}

export function extractPdfFileName(url, fallbackTitle = 'circular') {
  if (!url || typeof url !== 'string') return 'circular.pdf';
  try {
    const clean = url.split('?')[0].split('#')[0];
    const lastSeg = clean.split('/').filter(Boolean).pop();
    if (lastSeg) {
      const decoded = decodeURIComponent(lastSeg);
      if (decoded.toLowerCase().endsWith('.pdf')) return decoded;
    }
  } catch {
    // Fallback below
  }
  const safeBase = String(fallbackTitle || 'circular')
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 60) || 'circular';
  return `${safeBase}.pdf`;
}

/**
 * Builds an FCM HTTP v1 message body configured with Android channel `attendance_system_channel`.
 */
export function buildFcmPayload({ title, body, data = {} }) {
  const stringData = {};
  for (const [k, v] of Object.entries(data || {})) {
    if (v !== undefined && v !== null) {
      stringData[String(k)] = typeof v === 'string' ? v : JSON.stringify(v);
    }
  }

  return {
    notification: {
      title: String(title || 'Attendance Tracker'),
      body: String(body || '')
    },
    data: stringData,
    android: {
      priority: 'high',
      notification: {
        channelId: config.firebase.androidChannelId,
        sound: 'default',
        defaultSound: true,
        notificationPriority: 'PRIORITY_HIGH',
        visibility: 'PUBLIC'
      }
    }
  };
}

export function formatAnnouncementNotification(row, { senderName, isRead, officeName } = {}) {
  if (!row || typeof row !== 'object') return row;
  const id = row.announcement_id ?? row.id ?? null;
  const title = row.announcement_title ?? row.title ?? '';
  const message = normalizeOptionalString(row.announcement_text ?? row.text) ?? '';
  const pdfUrl = normalizeValidPdfUrl(row.announcement_PDF ?? row.announcement_pdf ?? row.pdf_url);

  const formatted = {
    id,
    type: 'announcement',
    title,
    message,
    sender_name: senderName || (officeName ? `${officeName} Admin` : 'TJB Administration'),
    office_id: row.office_id ?? null,
    created_at: row.created_at ?? null,
    is_read: Boolean(isRead)
  };

  if (pdfUrl) {
    formatted.attachment = {
      name: extractPdfFileName(pdfUrl, title),
      url: pdfUrl,
      content_type: 'application/pdf'
    };
  }

  return formatted;
}

/**
 * Converts a claimed NotificationOutbox row into FCM push data + delivery parameters.
 */
export function buildOutboxDispatchPlan(entry) {
  const eventType = entry.event_type || entry.type || 'announcement';
  const title = entry.title || 'Attendance Tracker';
  const rawMessage = normalizeOptionalString(entry.message) ?? '';
  const attachmentUrl = normalizeValidPdfUrl(entry.attachment?.url);

  const pushBody = rawMessage
    ? rawMessage.slice(0, 180)
    : (attachmentUrl ? 'New PDF circular attached.' : title);

  const meta = entry.metadata && typeof entry.metadata === 'object' ? entry.metadata : {};
  const data = {
    type: eventType,
    outbox_id: entry.outbox_id || '',
    reference_id: entry.reference_id || '',
    office_id: entry.office_id || '',
    sender_name: entry.sender_name || '',
    ...(attachmentUrl
      ? {
          attachment_url: attachmentUrl,
          attachment_name: entry.attachment?.name || extractPdfFileName(attachmentUrl, title)
        }
      : {}),
    ...Object.fromEntries(
      Object.entries(meta).filter(([, v]) => v !== undefined && v !== null)
    )
  };

  const empIds = [...new Set(
    [
      entry.target_emp_id,
      ...(Array.isArray(entry.target_emp_ids) ? entry.target_emp_ids : [])
    ]
      .filter(Boolean)
      .map(String)
  )];

  return {
    eventType,
    title,
    body: pushBody,
    data,
    targetScope: entry.target_scope || 'employees',
    officeId: entry.office_id || null,
    empIds
  };
}

async function resolveActorDisplayName(actorId, officeId) {
  if (actorId) {
    try {
      const { data: emp } = await supabaseAdmin
        .from('Employee')
        .select('emp_name')
        .eq('emp_id', actorId)
        .maybeSingle();
      if (emp?.emp_name) return emp.emp_name;

      const { data: usr } = await supabaseAdmin
        .from('User')
        .select('user_role')
        .eq('user_Id', actorId)
        .maybeSingle();
      if (usr?.user_role === 'super_admin') return 'Super Admin';
    } catch {
      // Ignore lookup failure
    }
  }

  if (officeId) {
    try {
      const { data: off } = await supabaseAdmin
        .from('Office')
        .select('office_name')
        .eq('office_id', officeId)
        .maybeSingle();
      if (off?.office_name) return `${off.office_name} Admin`;
    } catch {
      // Ignore lookup failure
    }
  }

  return 'TJB Administration';
}

const VALID_EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const EMAIL_BATCH_SIZE = 5;

function normalizeRecipientEmail(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase();
  return VALID_EMAIL_REGEX.test(trimmed) ? trimmed : null;
}

/**
 * Resolves active recipient names & email addresses (from `public."Employee"`, `public."User"`,
 * `public."AdminOffice"`, and Auth fallback) for a NotificationOutbox row.
 */
export async function resolveOutboxEmailRecipients(entry, deps = {}) {
  const db = deps.supabase || supabaseAdmin;
  const officeId = entry?.office_id ? String(entry.office_id).trim() : null;
  const scope = String(entry?.target_scope || 'employees').trim().toLowerCase();
  const explicitIds = [...new Set(
    [
      entry?.target_emp_id,
      ...(Array.isArray(entry?.target_emp_ids) ? entry.target_emp_ids : [])
    ]
      .filter(Boolean)
      .map(String)
  )];

  let officeName = '';
  if (officeId) {
    try {
      const { data: off } = await db
        .from('Office')
        .select('office_name')
        .eq('office_id', officeId)
        .maybeSingle();
      officeName = off?.office_name ? String(off.office_name).trim() : '';
    } catch {
      officeName = '';
    }
  }

  const recipientMap = new Map(); // normalizedEmail -> { emp_id, name, email }
  const addCandidate = ({ emp_id = null, name = '', email = '' }) => {
    const cleanEmail = normalizeRecipientEmail(email);
    if (!cleanEmail) return;
    if (!recipientMap.has(cleanEmail)) {
      recipientMap.set(cleanEmail, {
        emp_id: emp_id ? String(emp_id) : null,
        name: normalizeOptionalString(name) || '',
        email: cleanEmail
      });
    }
  };

  const fetchUserStatusMap = async (ids) => {
    const statusMap = new Map();
    if (!Array.isArray(ids) || ids.length === 0) return statusMap;
    try {
      const { data: users } = await db
        .from('User')
        .select('"user_Id", user_status')
        .in('user_Id', ids);
      if (Array.isArray(users)) {
        for (const u of users) {
          if (u?.user_Id) {
            statusMap.set(String(u.user_Id), String(u.user_status || 'active').toLowerCase());
          }
        }
      }
    } catch {
      // Ignore user lookup failure
    }
    return statusMap;
  };

  const isActiveStatus = (statusMap, id) => {
    const status = statusMap.get(String(id));
    return !status || status === 'active';
  };

  try {
    if (scope === 'employees' || explicitIds.length > 0) {
      if (explicitIds.length === 0) {
        return { officeName, recipients: [] };
      }

      const [{ data: empRows }, statusMap] = await Promise.all([
        db
          .from('Employee')
          .select('emp_id, emp_name, emp_email')
          .in('emp_id', explicitIds),
        fetchUserStatusMap(explicitIds)
      ]);

      const foundIds = new Set();
      for (const emp of Array.isArray(empRows) ? empRows : []) {
        const id = emp?.emp_id ? String(emp.emp_id) : null;
        if (!id) continue;
        foundIds.add(id);
        if (isActiveStatus(statusMap, id)) {
          addCandidate({ emp_id: id, name: emp.emp_name, email: emp.emp_email });
        }
      }

      const missingIds = explicitIds.filter((id) => !foundIds.has(id) && isActiveStatus(statusMap, id));
      for (const missingId of missingIds) {
        try {
          const { data: authData } = await db.auth.admin.getUserById(missingId);
          if (authData?.user?.email) {
            addCandidate({
              emp_id: missingId,
              name: authData.user.user_metadata?.full_name || authData.user.user_metadata?.emp_name || '',
              email: authData.user.email
            });
          }
        } catch {
          // Ignore individual auth lookup failure
        }
      }

      return { officeName, recipients: [...recipientMap.values()] };
    }

    if (scope === 'office' && officeId) {
      const [
        { data: primaryEmpRows },
        { data: officeUserRows },
        { data: adminOfficeRows }
      ] = await Promise.all([
        db
          .from('Employee')
          .select('emp_id, emp_name, emp_email')
          .eq('emp_official_id', officeId),
        db
          .from('User')
          .select('"user_Id", user_status')
          .eq('office_id', officeId),
        db
          .from('AdminOffice')
          .select('admin_id')
          .eq('office_id', officeId)
      ]);

      const statusMap = new Map();
      const allIds = new Set();
      for (const u of Array.isArray(officeUserRows) ? officeUserRows : []) {
        if (u?.user_Id) {
          const id = String(u.user_Id);
          allIds.add(id);
          statusMap.set(id, String(u.user_status || 'active').toLowerCase());
        }
      }

      const empById = new Map();
      for (const emp of Array.isArray(primaryEmpRows) ? primaryEmpRows : []) {
        if (emp?.emp_id) {
          const id = String(emp.emp_id);
          allIds.add(id);
          empById.set(id, emp);
        }
      }
      for (const ao of Array.isArray(adminOfficeRows) ? adminOfficeRows : []) {
        if (ao?.admin_id) {
          allIds.add(String(ao.admin_id));
        }
      }

      const idsMissingStatus = [...allIds].filter((id) => !statusMap.has(id));
      if (idsMissingStatus.length > 0) {
        const extraStatuses = await fetchUserStatusMap(idsMissingStatus);
        for (const [k, v] of extraStatuses.entries()) {
          statusMap.set(k, v);
        }
      }

      const activeMissingEmpIds = [...allIds].filter((id) => !empById.has(id) && isActiveStatus(statusMap, id));
      if (activeMissingEmpIds.length > 0) {
        try {
          const { data: extraEmpRows } = await db
            .from('Employee')
            .select('emp_id, emp_name, emp_email')
            .in('emp_id', activeMissingEmpIds);
          for (const emp of Array.isArray(extraEmpRows) ? extraEmpRows : []) {
            if (emp?.emp_id) empById.set(String(emp.emp_id), emp);
          }
        } catch {
          // Ignore lookup failure
        }
      }

      for (const [id, emp] of empById.entries()) {
        if (isActiveStatus(statusMap, id)) {
          addCandidate({ emp_id: id, name: emp.emp_name, email: emp.emp_email });
        }
      }

      return { officeName, recipients: [...recipientMap.values()] };
    }

    // all_employees or fallback
    const [{ data: empRows }, { data: userRows }] = await Promise.all([
      db.from('Employee').select('emp_id, emp_name, emp_email'),
      db.from('User').select('"user_Id", user_status')
    ]);

    const statusMap = new Map();
    for (const u of Array.isArray(userRows) ? userRows : []) {
      if (u?.user_Id) {
        statusMap.set(String(u.user_Id), String(u.user_status || 'active').toLowerCase());
      }
    }

    for (const emp of Array.isArray(empRows) ? empRows : []) {
      const id = emp?.emp_id ? String(emp.emp_id) : null;
      if (id && isActiveStatus(statusMap, id)) {
        addCandidate({ emp_id: id, name: emp.emp_name, email: emp.emp_email });
      }
    }

    return { officeName, recipients: [...recipientMap.values()] };
  } catch (err) {
    console.warn('[Outbox Mailer] Failed resolving recipient emails:', err?.message || err);
    return { officeName, recipients: [...recipientMap.values()] };
  }
}

/**
 * Sends Nodemailer notification emails to every resolved Employee / Office Admin email
 * associated with a NotificationOutbox entry.
 */
export async function sendOutboxNotificationEmails(entry, options = {}) {
  if (!config.outbox.emailEnabled) {
    return {
      attempted: 0,
      sentCount: 0,
      failedCount: 0,
      skipped: true,
      reason: 'outbox_email_disabled'
    };
  }

  if (!isMailerConfigured()) {
    return {
      attempted: 0,
      sentCount: 0,
      failedCount: 0,
      skipped: true,
      reason: 'smtp_not_configured'
    };
  }

  const resolveFn = options.resolveRecipients || resolveOutboxEmailRecipients;
  const sendEmailFn = options.sendEmail || sendNotificationEmail;
  const { officeName, recipients } = await resolveFn(entry);

  if (!Array.isArray(recipients) || recipients.length === 0) {
    return {
      attempted: 0,
      sentCount: 0,
      failedCount: 0,
      skipped: true,
      reason: 'no_recipient_emails'
    };
  }

  const eventType = entry?.event_type || entry?.type || 'announcement';
  const title = entry?.title || 'New Notification';
  const message = normalizeOptionalString(entry?.message) ?? '';
  const senderName = entry?.sender_name || (officeName ? `${officeName} Admin` : 'TJB Administration');
  const attachment = entry?.attachment || null;
  const metadata = entry?.metadata || null;
  const createdAt = entry?.created_at || null;

  let sentCount = 0;
  let failedCount = 0;
  const deliveredRecipients = [];
  const errors = [];

  for (let i = 0; i < recipients.length; i += EMAIL_BATCH_SIZE) {
    const chunk = recipients.slice(i, i + EMAIL_BATCH_SIZE);
    const results = await Promise.all(
      chunk.map(async (recipient) => {
        const res = await sendEmailFn({
          to: recipient.email,
          eventType,
          title,
          message,
          senderName,
          recipientName: recipient.name,
          officeName,
          attachment,
          metadata,
          createdAt
        });
        return { recipient, res };
      })
    );

    for (const { recipient, res } of results) {
      if (res?.sent) {
        sentCount += 1;
        deliveredRecipients.push(recipient.email);
      } else {
        failedCount += 1;
        if (res?.error) {
          errors.push(`${recipient.email}: ${res.error}`);
        }
      }
    }
  }

  if (sentCount > 0 || failedCount > 0) {
    console.log(
      `[Outbox Mailer] type=${eventType} attempted=${recipients.length} sent=${sentCount} failed=${failedCount}`
    );
  }

  return {
    attempted: recipients.length,
    sentCount,
    failedCount,
    skipped: false,
    deliveredRecipients: deliveredRecipients.slice(0, 20),
    ...(errors.length > 0 ? { error: errors[0], errors: errors.slice(0, 5) } : {})
  };
}

async function deleteStaleTokens(tokens) {
  if (!Array.isArray(tokens) || tokens.length === 0) return;
  try {
    await supabaseAdmin
      .from('DeviceNotificationToken')
      .delete()
      .in('fcm_token', tokens);
  } catch (err) {
    console.warn('[FCM Outbox] Failed to clean up stale tokens:', err.message);
  }
}

async function sendToTopic(topic, payload) {
  const messaging = getFirebaseMessaging();
  if (!messaging) {
    return { sent: false, topic, error: 'Firebase Admin SDK is not initialized' };
  }
  if (!topic) {
    return { sent: false, error: 'Missing FCM topic' };
  }
  try {
    const messageId = await messaging.send({ ...payload, topic });
    return { sent: true, topic, messageId };
  } catch (err) {
    return { sent: false, topic, error: err.message };
  }
}

async function sendToEmployees({ empIds, title, body, data }) {
  const uniqueEmpIds = [...new Set((empIds || []).filter(Boolean).map(String))];
  if (uniqueEmpIds.length === 0) return { sent: false, error: 'No recipient emp_ids specified' };

  const messaging = getFirebaseMessaging();
  if (!messaging) {
    return { sent: false, error: 'Firebase Admin SDK is not initialized' };
  }

  const payload = buildFcmPayload({ title, body, data });
  let tokenRows = [];
  try {
    const { data: rows } = await supabaseAdmin
      .from('DeviceNotificationToken')
      .select('emp_id, fcm_token')
      .in('emp_id', uniqueEmpIds);
    tokenRows = Array.isArray(rows) ? rows : [];
  } catch {
    tokenRows = [];
  }

  const tokensByEmp = new Map();
  for (const row of tokenRows) {
    if (!row?.emp_id || !row?.fcm_token) continue;
    const list = tokensByEmp.get(row.emp_id) || [];
    list.push(row.fcm_token);
    tokensByEmp.set(row.emp_id, list);
  }

  const directTokenEntries = [];
  for (const empId of uniqueEmpIds) {
    const list = tokensByEmp.get(empId) || [];
    for (const token of list) {
      directTokenEntries.push({ empId, token });
    }
  }

  let deliveredCount = 0;
  const deliveredEmpIds = new Set();
  const staleTokens = [];
  const errors = [];

  if (directTokenEntries.length > 0) {
    try {
      const batchResp = await messaging.sendEachForMulticast({
        ...payload,
        tokens: directTokenEntries.map((entry) => entry.token)
      });
      deliveredCount += batchResp.successCount || 0;
      (batchResp.responses || []).forEach((resp, idx) => {
        const entry = directTokenEntries[idx];
        if (resp.success) {
          if (entry?.empId) deliveredEmpIds.add(entry.empId);
        } else {
          const code = resp?.error?.code;
          if (code && STALE_TOKEN_ERROR_CODES.has(code)) {
            staleTokens.push(entry.token);
          } else if (resp?.error?.message) {
            errors.push(resp.error.message);
          }
        }
      });
    } catch (err) {
      errors.push(err.message);
    }
  }

  if (staleTokens.length > 0) {
    await deleteStaleTokens(staleTokens);
  }

  // Always fall back to per-employee topic for anyone who had no successful direct-token delivery
  const topicFallbackEmpIds = uniqueEmpIds.filter((empId) => !deliveredEmpIds.has(empId));
  for (const empId of topicFallbackEmpIds) {
    const res = await sendToTopic(`employee_${empId}`, payload);
    if (res.sent) {
      deliveredCount += 1;
    } else if (res.error) {
      errors.push(res.error);
    }
  }

  return {
    sent: deliveredCount > 0,
    deliveredCount,
    staleCleaned: staleTokens.length,
    topicFallbacks: topicFallbackEmpIds.length,
    ...(errors.length > 0 && deliveredCount === 0 ? { error: errors[0] } : {})
  };
}

export const notificationService = {
  /**
   * Registers or refreshes an Android/iOS/Web FCM token for an employee.
   */
  async registerDeviceToken({ fcm_token, platform = 'android', emp_id, office_id = null }) {
    let resolvedOfficeId = office_id || null;
    if (!resolvedOfficeId && emp_id) {
      try {
        const { data: usr } = await supabaseAdmin
          .from('User')
          .select('office_id')
          .eq('user_Id', emp_id)
          .maybeSingle();
        resolvedOfficeId = usr?.office_id || null;
      } catch {
        // Ignore lookup errors
      }
    }

    const nowIso = new Date().toISOString();
    const { data, error } = await supabaseAdmin
      .from('DeviceNotificationToken')
      .upsert(
        {
          fcm_token,
          platform,
          emp_id,
          office_id: resolvedOfficeId,
          last_seen_at: nowIso,
          updated_at: nowIso
        },
        { onConflict: 'fcm_token' }
      )
      .select('token_id, emp_id, office_id, platform, fcm_token, last_seen_at, updated_at')
      .maybeSingle();

    if (error) {
      return { data: null, error };
    }
    return { data, error: null };
  },

  /**
   * Updates the DB-triggered Announcement outbox row when custom audience targeting
   * (`all_employees` or explicit `target_emp_ids`) or sender_name is provided via Express.
   */
  async updateAnnouncementOutboxTarget({ announcement, senderId, targetScope = 'office', targetEmpIds = [] }) {
    if (!announcement) return null;
    const announcementId = announcement.announcement_id ?? announcement.id;
    if (!announcementId) return null;

    const cleanEmpIds = [...new Set((targetEmpIds || []).filter(Boolean).map(String))];
    const resolvedScope = cleanEmpIds.length > 0
      ? 'employees'
      : (targetScope === 'all_employees' ? 'all_employees' : 'office');
    const officeId = announcement.office_id ?? null;
    const senderName = await resolveActorDisplayName(senderId, officeId);
    const pdfUrl = normalizeValidPdfUrl(announcement.announcement_PDF ?? announcement.pdf_url);
    const title = announcement.announcement_title ?? announcement.title ?? 'New Announcement';
    const text = normalizeOptionalString(announcement.announcement_text ?? announcement.text) ?? '';
    const attachment = pdfUrl
      ? {
          name: extractPdfFileName(pdfUrl, title),
          url: pdfUrl,
          content_type: 'application/pdf'
        }
      : null;

    try {
      const { data, error } = await supabaseAdmin.rpc('enqueue_notification_outbox', {
        p_dedup_key: `announcement:${announcementId}`,
        p_event_type: 'announcement',
        p_title: title,
        p_message: text,
        p_sender_id: senderId || null,
        p_sender_name: senderName,
        p_office_id: officeId,
        p_target_scope: resolvedScope,
        p_target_emp_id: cleanEmpIds.length === 1 ? cleanEmpIds[0] : null,
        p_target_emp_ids: cleanEmpIds.length > 0 ? cleanEmpIds : null,
        p_reference_id: String(announcementId),
        p_attachment: attachment,
        p_metadata: { announcement_id: String(announcementId) }
      });

      if (error && !/Could not find the function|relation|does not exist/i.test(error.message || '')) {
        console.warn('[Outbox] enqueue_notification_outbox warning:', error.message);
      }
      return data || null;
    } catch {
      return null;
    }
  },

  /**
   * Delivers one claimed NotificationOutbox entry:
   * - `email_otp`: retries encrypted Nodemailer OTP delivery
   * - All other types: broadcasts via SSE (on initial attempt), sends Nodemailer notification
   *   emails to targeted Employee / Admin emails, and optionally dispatches FCM push messages.
   */
  async dispatchOutboxEntry(entry, options = {}) {
    if (entry?.event_type === 'email_otp') {
      return dispatchOtpOutboxEntry(entry);
    }

    const isRetryAttempt = Number(entry?.attempts || 0) > 0;
    const sseDelivered = isRetryAttempt ? 0 : notificationBroker.publishOutboxEntry(entry);
    const plan = buildOutboxDispatchPlan(entry);

    if (config.outbox.deliveryMode !== 'fcm') {
      const emailRes = await sendOutboxNotificationEmails(entry, options);
      const emailHardFailure = Boolean(
        emailRes && !emailRes.skipped && emailRes.attempted > 0 && emailRes.sentCount === 0
      );

      return {
        sent: !emailHardFailure,
        provider: 'supabase',
        mode: config.outbox.deliveryMode,
        targetScope: plan.targetScope,
        sseDelivered,
        email: emailRes,
        ...(emailHardFailure ? { error: emailRes.error || 'Notification email delivery failed' } : {}),
        deliveredAt: new Date().toISOString()
      };
    }

    const fcmPayload = buildFcmPayload({
      title: plan.title,
      body: plan.body,
      data: plan.data
    });

    const fcmPromise = (() => {
      if (plan.targetScope === 'all_employees') {
        return sendToTopic('all_employees', fcmPayload);
      }
      if (plan.targetScope === 'employees' || plan.empIds.length > 0) {
        return sendToEmployees({
          empIds: plan.empIds,
          title: plan.title,
          body: plan.body,
          data: plan.data
        });
      }
      if (plan.officeId) {
        return sendToTopic(`office_${plan.officeId}`, fcmPayload);
      }
      return sendToTopic('all_employees', fcmPayload);
    })();

    const [fcmRes, emailRes] = await Promise.all([
      fcmPromise,
      sendOutboxNotificationEmails(entry, options)
    ]);

    return {
      ...fcmRes,
      sent: Boolean(fcmRes?.sent || (emailRes && !emailRes.skipped && emailRes.sentCount > 0)),
      sseDelivered,
      email: emailRes
    };
  },

  /**
   * Claims and delivers pending Supabase NotificationOutbox rows atomically.
   */
  async processOutboxBatch({ batchSize = config.outbox.batchSize } = {}) {
    const { data: claimed, error: claimError } = await supabaseAdmin.rpc('claim_notification_outbox', {
      p_batch_size: batchSize
    });

    if (claimError) {
      if (!/Could not find the function|relation|does not exist/i.test(claimError.message || '')) {
        console.warn('[Outbox Worker] Claim failed:', claimError.message);
      }
      return { claimed: 0, sent: 0, failed: 0, error: claimError.message };
    }

    const rows = Array.isArray(claimed) ? claimed : [];
    if (rows.length === 0) {
      return { claimed: 0, sent: 0, failed: 0 };
    }

    let sent = 0;
    let failed = 0;

    for (const row of rows) {
      const delivery = await this.dispatchOutboxEntry(row);
      const isSuccess = Boolean(delivery?.sent);
      if (isSuccess) {
        sent += 1;
      } else {
        failed += 1;
      }

      const { error: completeErr } = await supabaseAdmin.rpc('complete_notification_outbox', {
        p_outbox_id: row.outbox_id,
        p_sent: isSuccess,
        p_error: isSuccess ? null : (delivery?.error || 'FCM delivery failed'),
        p_fcm_response: delivery || {}
      });

      if (completeErr) {
        console.warn(`[Outbox Worker] complete_notification_outbox failed for ${row.outbox_id}:`, completeErr.message);
      }
    }

    return { claimed: rows.length, sent, failed };
  },

  /**
   * Admin / Super Admin inspection of NotificationOutbox rows.
   */
  async listOutboxEntries({ status = null, type = null, limit = 50 } = {}) {
    let query = supabaseAdmin
      .from('NotificationOutbox')
      .select('*')
      .order('created_at', { ascending: false })
      .limit(limit);

    if (status && status !== 'all') {
      query = query.eq('status', status);
    }
    if (type && type !== 'all') {
      query = query.eq('event_type', type);
    }

    const { data, error } = await query;
    if (error) return { data: null, error };
    const sanitized = (Array.isArray(data) ? data : []).map((row) => {
      if (!row?.metadata || typeof row.metadata !== 'object' || !('delivery_secret' in row.metadata)) {
        return row;
      }
      const { delivery_secret: _hidden, ...safeMeta } = row.metadata;
      return { ...row, metadata: safeMeta };
    });
    return { data: sanitized, error: null };
  },

  /**
   * Resets failed NotificationOutbox entries back to `pending` so they can be dispatched again.
   */
  async retryFailedOutbox() {
    const nowIso = new Date().toISOString();
    const { data, error } = await supabaseAdmin
      .from('NotificationOutbox')
      .update({
        status: 'pending',
        attempts: 0,
        next_retry_at: nowIso,
        locked_at: null,
        processed_at: null,
        last_error: null,
        updated_at: nowIso
      })
      .eq('status', 'failed')
      .select('outbox_id');

    if (error) {
      return { resetCount: 0, error };
    }
    return { resetCount: Array.isArray(data) ? data.length : 0, error: null };
  },

  /**
   * Lists notifications for the authenticated caller.
   * For `type=announcement`, queries caller-scoped `get_announcements` RPC and enriches each item
   * with `sender_name`, `is_read`, and optional `attachment: { name, url, content_type }`.
   */
  async listNotifications({ callerToken, userId, role, type = null, officeId = null, unreadOnly = false, limit = 50 }) {
    const normalizedType = type ? String(type).trim().toLowerCase() : null;
    const callerClient = createUserClient(callerToken);

    let readKeys = new Set();
    if (userId) {
      try {
        const { data: reads } = await supabaseAdmin
          .from('NotificationRead')
          .select('notification_key')
          .eq('user_id', userId);
        if (Array.isArray(reads)) {
          readKeys = new Set(reads.map((r) => String(r.notification_key)));
        }
      } catch {
        // Table may not be migrated yet
      }
    }

    const items = [];

    if (!normalizedType || normalizedType === 'all' || normalizedType === 'announcement') {
      const { data: announcements, error: annError } = await callerClient.rpc('get_announcements', {
        p_office_id: officeId || null
      });

      if (annError) {
        return { data: null, error: annError };
      }

      const annRows = Array.isArray(announcements) ? announcements : [];
      const annIds = annRows.map((a) => String(a.announcement_id)).filter(Boolean);
      const officeIds = [...new Set(annRows.map((a) => a.office_id).filter(Boolean))];

      const metaByRefId = new Map();
      if (annIds.length > 0) {
        try {
          const { data: logs } = await supabaseAdmin
            .from('Notification')
            .select('reference_id, sender_name, target_scope, target_emp_ids')
            .eq('type', 'announcement')
            .in('reference_id', annIds);
          if (Array.isArray(logs)) {
            for (const l of logs) {
              if (l.reference_id && !metaByRefId.has(String(l.reference_id))) {
                metaByRefId.set(String(l.reference_id), l);
              }
            }
          }
        } catch {
          // Ignore if Notification table not created yet
        }

        // Fallback to NotificationOutbox metadata for not-yet-sent or recently updated announcements
        try {
          const { data: outboxMeta } = await supabaseAdmin
            .from('NotificationOutbox')
            .select('reference_id, sender_name, target_scope, target_emp_ids')
            .eq('event_type', 'announcement')
            .in('reference_id', annIds);
          if (Array.isArray(outboxMeta)) {
            for (const o of outboxMeta) {
              if (o.reference_id && !metaByRefId.has(String(o.reference_id))) {
                metaByRefId.set(String(o.reference_id), o);
              }
            }
          }
        } catch {
          // Ignore if NotificationOutbox table not created yet
        }
      }

      const officeNameById = new Map();
      if (officeIds.length > 0) {
        try {
          const { data: offices } = await supabaseAdmin
            .from('Office')
            .select('office_id, office_name')
            .in('office_id', officeIds);
          if (Array.isArray(offices)) {
            for (const o of offices) {
              officeNameById.set(String(o.office_id), o.office_name);
            }
          }
        } catch {
          // Ignore office lookup errors
        }
      }

      for (const a of annRows) {
        const refId = String(a.announcement_id);
        const meta = metaByRefId.get(refId);
        if (
          role === 'employee' &&
          meta?.target_scope === 'employees' &&
          Array.isArray(meta.target_emp_ids) &&
          !meta.target_emp_ids.map(String).includes(String(userId))
        ) {
          continue;
        }

        items.push(
          formatAnnouncementNotification(a, {
            senderName: meta?.sender_name || null,
            officeName: officeNameById.get(String(a.office_id)) || null,
            isRead: readKeys.has(refId)
          })
        );
      }
    }

    if (normalizedType !== 'announcement') {
      try {
        let query = supabaseAdmin
          .from('Notification')
          .select('*')
          .neq('type', 'announcement')
          .order('created_at', { ascending: false })
          .limit(limit);

        if (normalizedType && normalizedType !== 'all') {
          query = query.eq('type', normalizedType);
        }
        if (role === 'employee' && userId) {
          query = query.or(`target_emp_id.eq.${userId},target_emp_ids.cs.{${userId}},target_scope.eq.all_employees`);
        } else if (officeId) {
          query = query.eq('office_id', officeId);
        }

        const { data: logRows } = await query;
        const seenLogKeys = new Set();
        if (Array.isArray(logRows)) {
          for (const n of logRows) {
            const key = String(n.notification_id);
            const dedupKey = `${n.type}:${n.reference_id || key}:${n.target_emp_id || ''}`;
            seenLogKeys.add(dedupKey);
            items.push({
              id: key,
              type: n.type,
              title: n.title || 'Notification',
              message: n.message ?? '',
              sender_name: n.sender_name || 'TJB Administration',
              office_id: n.office_id ?? null,
              created_at: n.created_at,
              is_read: readKeys.has(key),
              ...(n.attachment ? { attachment: n.attachment } : {}),
              ...(n.metadata ? { metadata: n.metadata } : {})
            });
          }
        }

        // Fallback: include recent NotificationOutbox rows not yet mirrored to Notification
        // so employees still see leave/roster/overtime/field-work alerts if FCM is retrying.
        let outboxQuery = supabaseAdmin
          .from('NotificationOutbox')
          .select('outbox_id, event_type, title, message, sender_name, office_id, target_scope, target_emp_id, reference_id, attachment, metadata, created_at')
          .neq('event_type', 'announcement')
          .neq('event_type', 'email_otp')
          .order('created_at', { ascending: false })
          .limit(limit);

        if (normalizedType && normalizedType !== 'all') {
          outboxQuery = outboxQuery.eq('event_type', normalizedType);
        }
        if (role === 'employee' && userId) {
          outboxQuery = outboxQuery.or(`target_emp_id.eq.${userId},target_emp_ids.cs.{${userId}},target_scope.eq.all_employees`);
        } else if (officeId) {
          outboxQuery = outboxQuery.eq('office_id', officeId);
        }

        const { data: outboxRows } = await outboxQuery;
        if (Array.isArray(outboxRows)) {
          for (const o of outboxRows) {
            const key = String(o.outbox_id);
            const dedupKey = `${o.event_type}:${o.reference_id || key}:${o.target_emp_id || ''}`;
            if (seenLogKeys.has(dedupKey)) continue;
            seenLogKeys.add(dedupKey);
            items.push({
              id: key,
              type: o.event_type,
              title: o.title || 'Notification',
              message: o.message ?? '',
              sender_name: o.sender_name || 'TJB Administration',
              office_id: o.office_id ?? null,
              created_at: o.created_at,
              is_read: readKeys.has(key),
              ...(o.attachment ? { attachment: o.attachment } : {}),
              ...(o.metadata ? { metadata: o.metadata } : {})
            });
          }
        }
      } catch {
        // Ignore if Notification table not created yet
      }
    }

    let sorted = items
      .sort((a, b) => new Date(b.created_at || 0).getTime() - new Date(a.created_at || 0).getTime());

    if (unreadOnly) {
      sorted = sorted.filter((item) => !item.is_read);
    }

    return {
      data: sorted.slice(0, limit),
      error: null
    };
  },

  async markRead({ userId, notificationIds }) {
    const keys = [...new Set((notificationIds || []).filter(Boolean).map(String))];
    if (!userId || keys.length === 0) return { data: [], error: null };

    const nowIso = new Date().toISOString();
    const rows = keys.map((key) => ({
      notification_key: key,
      user_id: userId,
      read_at: nowIso
    }));

    const { error } = await supabaseAdmin
      .from('NotificationRead')
      .upsert(rows, { onConflict: 'notification_key,user_id' });

    if (error) return { data: null, error };
    return { data: rows, error: null };
  }
};
