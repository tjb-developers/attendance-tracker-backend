import crypto from 'crypto';
import { supabaseAdmin, createUserClient } from '../config/supabase.js';
import { notificationService, normalizeOptionalString, normalizeValidPdfUrl } from '../services/notificationService.js';
import { nudgeOutboxWorker } from '../jobs/notificationOutboxWorker.js';
import { recordAuditLog } from '../services/auditService.js';

const ANNOUNCEMENT_PDFS_BUCKET = 'Announcement PDFs';
const MAX_PDF_BYTES = 10 * 1024 * 1024;
const PDF_DATA_URL_REGEX = /^data:application\/pdf(?:;[^;,]+)*;base64,([A-Za-z0-9+/=\s]+)$/i;

async function uploadPdfBufferToStorage(buffer, scopeKey = 'general') {
  const safeScope = String(scopeKey || 'general').replace(/[^a-zA-Z0-9_-]/g, '');
  const storagePath = `${safeScope}/${crypto.randomUUID()}.pdf`;

  let { error: uploadError } = await supabaseAdmin.storage
    .from(ANNOUNCEMENT_PDFS_BUCKET)
    .upload(storagePath, buffer, {
      contentType: 'application/pdf',
      upsert: false
    });

  if (uploadError && /not found/i.test(uploadError.message || '')) {
    await supabaseAdmin.storage.createBucket(ANNOUNCEMENT_PDFS_BUCKET, {
      public: true,
      allowedMimeTypes: ['application/pdf'],
      fileSizeLimit: MAX_PDF_BYTES
    });
    const retry = await supabaseAdmin.storage
      .from(ANNOUNCEMENT_PDFS_BUCKET)
      .upload(storagePath, buffer, {
        contentType: 'application/pdf',
        upsert: false
      });
    uploadError = retry.error;
  }

  if (uploadError) {
    return { storagePath: null, publicUrl: null, error: uploadError.message };
  }

  const { data: publicUrlData } = supabaseAdmin.storage
    .from(ANNOUNCEMENT_PDFS_BUCKET)
    .getPublicUrl(storagePath);

  return {
    storagePath,
    publicUrl: publicUrlData?.publicUrl || null,
    error: null
  };
}

/**
 * Resolves either a Multer binary upload (`req.file`) or a Base64 PDF data URL string
 * in `p_announcement.announcement_PDF` into a Supabase Storage public URL.
 */
async function resolveAndUploadPdf(file, p_announcement, scopeKey) {
  if (file) {
    return uploadPdfBufferToStorage(file.buffer, scopeKey);
  }

  const rawPdf = p_announcement?.announcement_PDF;
  if (typeof rawPdf === 'string') {
    const match = rawPdf.match(PDF_DATA_URL_REGEX);
    if (match) {
      const buffer = Buffer.from(match[1].replace(/\s+/g, ''), 'base64');
      if (buffer.length === 0) {
        return { storagePath: null, publicUrl: null, error: 'Uploaded Base64 PDF is empty' };
      }
      if (buffer.length > MAX_PDF_BYTES) {
        return { storagePath: null, publicUrl: null, error: 'PDF file size exceeds the maximum limit of 10 MB.' };
      }
      return uploadPdfBufferToStorage(buffer, scopeKey);
    }
  }

  return { storagePath: null, publicUrl: null, error: null };
}

async function rollbackAnnouncementPdf(storagePath) {
  if (!storagePath) return;
  try {
    await supabaseAdmin.storage.from(ANNOUNCEMENT_PDFS_BUCKET).remove([storagePath]);
  } catch (err) {
    console.warn(`[Announcement Storage Rollback] Failed to remove ${storagePath}:`, err.message);
  }
}

function formatAnnouncementResponse(row) {
  if (!row || typeof row !== 'object') return row;
  const announcementId = row.announcement_id ?? row.id ?? null;
  const title = row.announcement_title ?? row.title ?? null;
  const text = normalizeOptionalString(row.announcement_text ?? row.text);
  const pdf = normalizeValidPdfUrl(row.announcement_PDF ?? row.announcement_pdf ?? row.pdf_url);

  return {
    ...row,
    id: announcementId,
    announcement_id: announcementId,
    announcement_title: title,
    title,
    announcement_text: text,
    text,
    announcement_PDF: pdf,
    announcement_pdf: pdf,
    pdf_url: pdf,
    office_id: row.office_id ?? null,
    created_at: row.created_at ?? null,
    updated_at: row.updated_at ?? null
  };
}

/**
 * Maps frontend/DB aliases into the strict 4-key payload accepted by
 * create_announcement(p_announcement) and update_announcement(p_announcement_id, p_announcement):
 *   announcement_title, announcement_text, announcement_PDF, office_id
 */
function buildAnnouncementPayload(body) {
  const payload = {};

  if (body.announcement_title !== undefined || body.title !== undefined) {
    const titleVal = body.announcement_title ?? body.title;
    payload.announcement_title = titleVal === null ? null : String(titleVal).trim();
  }

  const hasText =
    body.announcement_text !== undefined ||
    body.announcement_message !== undefined ||
    body.text !== undefined ||
    body.description !== undefined ||
    body.content !== undefined ||
    body.message !== undefined;
  if (hasText) {
    const rawText =
      body.announcement_text ??
      body.announcement_message ??
      body.text ??
      body.description ??
      body.content ??
      body.message;
    payload.announcement_text = normalizeOptionalString(rawText);
  }

  const hasPdf =
    body.announcement_PDF !== undefined ||
    body.announcement_pdf !== undefined ||
    body.pdf_url !== undefined ||
    body.attachment_url !== undefined ||
    body.pdf !== undefined ||
    body.pdf_base64 !== undefined;
  if (hasPdf) {
    const rawPdf =
      body.announcement_PDF ??
      body.announcement_pdf ??
      body.pdf_url ??
      body.attachment_url ??
      body.pdf ??
      body.pdf_base64;
    payload.announcement_PDF = normalizeOptionalString(rawPdf);
  }

  if (body.office_id !== undefined) {
    payload.office_id = body.office_id === null ? null : String(body.office_id).trim();
  }

  return payload;
}

function handleAnnouncementRpcError(res, error, action) {
  const msg = error.message || '';
  if (msg.includes('Authentication required') || error.code === '28000') {
    return res.status(401).json({ error: 'Authentication required' });
  }
  if (
    error.code === '42501' ||
    msg.includes('Role access denied') ||
    msg.includes('Office access denied') ||
    msg.includes('Write access denied') ||
    msg.includes('Active authenticated account required') ||
    msg.includes('Active account required') ||
    msg.includes('Not authorized')
  ) {
    return res.status(403).json({
      error: msg || `Access Denied: Not authorized to ${action}.`
    });
  }
  if (
    msg.includes('Announcement unavailable') ||
    msg.includes('Office not found') ||
    error.code === 'P0002' ||
    error.code === '23503'
  ) {
    return res.status(404).json({ error: msg || 'Announcement or office not found' });
  }
  if (error.code === '23505') {
    return res.status(409).json({ error: msg || 'Announcement conflict' });
  }
  return res.status(400).json({ error: msg || `Failed to ${action}` });
}

/**
 * Announcement Controller
 * Invokes PostgreSQL RPC functions directly:
 * 1. get_announcements(p_office_id uuid)
 * 2. create_announcement(p_announcement jsonb)
 * 3. update_announcement(p_announcement_id uuid, p_announcement jsonb)
 * 4. delete_announcement(p_announcement_id uuid)
 */
export const announcementController = {
  /**
   * GET /api/v1/announcements
   * Lists announcements scoped to caller's role & office visibility.
   */
  async list(req, res, next) {
    try {
      const rawOfficeId = req.query.office_id ?? req.query.p_office_id;
      const p_office_id = rawOfficeId ? String(rawOfficeId).trim() : null;

      const callerClient = createUserClient(req.token);
      const { data, error } = await callerClient.rpc('get_announcements', {
        p_office_id
      });

      if (error) {
        return handleAnnouncementRpcError(res, error, 'list announcements');
      }

      const announcements = (Array.isArray(data) ? data : []).map(formatAnnouncementResponse);
      return res.status(200).json(announcements);
    } catch (err) {
      next(err);
    }
  },

  /**
   * GET /api/v1/announcements/:id
   * Returns a single announcement if visible to the caller.
   */
  async getById(req, res, next) {
    try {
      const callerClient = createUserClient(req.token);
      const { data, error } = await callerClient.rpc('get_announcements', {
        p_office_id: null
      });

      if (error) {
        return handleAnnouncementRpcError(res, error, 'view announcement details');
      }

      const match = (Array.isArray(data) ? data : []).find(
        row => row.announcement_id === req.params.id || row.id === req.params.id
      );
      if (!match) {
        return res.status(404).json({ error: 'Announcement unavailable' });
      }

      return res.status(200).json(formatAnnouncementResponse(match));
    } catch (err) {
      next(err);
    }
  },

  /**
   * POST /api/v1/announcements
   * Creates an announcement for a specific office (Admin for assigned office / Super Admin for any).
   * Supports multipart/form-data file upload, Base64 data URL PDF, or public URL string.
   */
  async create(req, res, next) {
    let uploadedPdfPath = null;
    try {
      const p_announcement = buildAnnouncementPayload(req.body);

      const { storagePath, publicUrl, error: uploadError } = await resolveAndUploadPdf(
        req.file,
        p_announcement,
        p_announcement.office_id
      );
      if (uploadError) {
        return res.status(400).json({ error: `PDF upload failed: ${uploadError}` });
      }
      if (storagePath) {
        uploadedPdfPath = storagePath;
        p_announcement.announcement_PDF = publicUrl;
      }

      const callerClient = createUserClient(req.token);
      const { data, error } = await callerClient.rpc('create_announcement', {
        p_announcement
      });

      if (error) {
        await rollbackAnnouncementPdf(uploadedPdfPath);
        return handleAnnouncementRpcError(res, error, 'create announcements');
      }

      const targetScope = String(req.body.target_scope ?? req.body.audience ?? 'office').trim().toLowerCase();
      const targetEmpIds = Array.isArray(req.body.target_emp_ids)
        ? req.body.target_emp_ids
        : (Array.isArray(req.body.emp_ids) ? req.body.emp_ids : []);

      await notificationService.updateAnnouncementOutboxTarget({
        announcement: data,
        senderId: req.user?.sub || null,
        targetScope,
        targetEmpIds
      }).catch(() => {});

      nudgeOutboxWorker();

      const formattedAnnouncement = formatAnnouncementResponse(data);
      await recordAuditLog({
        req,
        action: 'ANNOUNCEMENT_CREATE',
        entity: 'announcement',
        entityId: formattedAnnouncement?.announcement_id ?? null,
        payload: {
          announcement_title: formattedAnnouncement?.announcement_title ?? p_announcement.announcement_title,
          office_id: formattedAnnouncement?.office_id ?? p_announcement.office_id ?? null,
          target_scope: targetScope,
          has_pdf: Boolean(formattedAnnouncement?.announcement_PDF)
        }
      });

      return res.status(201).json(formattedAnnouncement);
    } catch (err) {
      await rollbackAnnouncementPdf(uploadedPdfPath);
      next(err);
    }
  },

  /**
   * PUT / PATCH /api/v1/announcements/:id
   * Updates an announcement's title, text, PDF (URL, Base64, or uploaded file), or office.
   */
  async update(req, res, next) {
    let uploadedPdfPath = null;
    try {
      const p_announcement = buildAnnouncementPayload(req.body);

      const { storagePath, publicUrl, error: uploadError } = await resolveAndUploadPdf(
        req.file,
        p_announcement,
        req.params.id
      );
      if (uploadError) {
        return res.status(400).json({ error: `PDF upload failed: ${uploadError}` });
      }
      if (storagePath) {
        uploadedPdfPath = storagePath;
        p_announcement.announcement_PDF = publicUrl;
      }

      if (Object.keys(p_announcement).length === 0) {
        return res.status(400).json({ error: 'At least one announcement field or PDF must be provided for update' });
      }

      const callerClient = createUserClient(req.token);
      const { data, error } = await callerClient.rpc('update_announcement', {
        p_announcement_id: req.params.id,
        p_announcement
      });

      if (error) {
        await rollbackAnnouncementPdf(uploadedPdfPath);
        return handleAnnouncementRpcError(res, error, 'update announcements');
      }

      const updatedAnnouncement = formatAnnouncementResponse(data);
      await recordAuditLog({
        req,
        action: 'ANNOUNCEMENT_UPDATE',
        entity: 'announcement',
        entityId: req.params.id,
        payload: p_announcement
      });

      return res.status(200).json(updatedAnnouncement);
    } catch (err) {
      await rollbackAnnouncementPdf(uploadedPdfPath);
      next(err);
    }
  },

  /**
   * DELETE /api/v1/announcements/:id
   * Deletes an announcement (Admin for assigned office / Super Admin for any).
   */
  async remove(req, res, next) {
    try {
      const callerClient = createUserClient(req.token);
      const { data, error } = await callerClient.rpc('delete_announcement', {
        p_announcement_id: req.params.id
      });

      if (error) {
        return handleAnnouncementRpcError(res, error, 'delete announcements');
      }

      await recordAuditLog({
        req,
        action: 'ANNOUNCEMENT_DELETE',
        entity: 'announcement',
        entityId: data?.announcement_id ?? req.params.id,
        payload: {
          announcement_id: data?.announcement_id ?? req.params.id
        }
      });

      return res.status(200).json({
        success: data?.success ?? true,
        announcement_id: data?.announcement_id ?? req.params.id
      });
    } catch (err) {
      next(err);
    }
  }
};
