import { supabaseAdmin, createUserClient } from '../config/supabase.js';
import {
  formatEmployeeResponse,
  buildProfileUpdatePayload,
  uploadPhotoToStorage
} from './employeeController.js';
import { recordAuditLog } from '../services/auditService.js';

function handleAdminRpcError(res, error, action) {
  const msg = error.message || '';
  if (
    msg.includes('Only an active super admin') ||
    msg.includes('Not authorized') ||
    error.code === '42501'
  ) {
    return res.status(403).json({
      error: `Access Denied: Only active Super Admins are authorized to ${action}.`
    });
  }
  if (msg.includes('Authentication required') || error.code === '28000') {
    return res.status(401).json({ error: 'Authentication required' });
  }
  if (msg.toLowerCase().includes('not found') || error.code === 'P0002') {
    return res.status(404).json({ error: 'Administrator not found' });
  }
  if (error.code === '23505' || msg.includes('already exists')) {
    return res.status(409).json({ error: msg || 'Email or employee code already exists' });
  }
  return res.status(400).json({ error: msg });
}

/**
 * Admin Controller (Super Admin Only)
 * Implements:
 * - GET   /api/v1/admins
 * - PUT   /api/v1/admins/:id
 * - PATCH /api/v1/admins/:id/status
 */
export const adminController = {
  /**
   * GET /api/v1/admins
   * Lists all Office Admins (excludes super_admin and employee).
   */
  async list(req, res, next) {
    try {
      const callerClient = createUserClient(req.token);

      // Primary RPC: get_admins()
      const { data, error } = await callerClient.rpc('get_admins');

      if (!error) {
        const admins = (Array.isArray(data) ? data : [])
          .filter(a => !a.role || a.role === 'admin')
          .map(a => formatEmployeeResponse(a, { role: 'admin', designation: 'Office Admin' }));
        return res.status(200).json(admins);
      }

      // Fallback if get_admins RPC has not been applied yet: filter get_all_employees()
      if (error.message?.includes('Could not find the function')) {
        const { data: allEmps, error: empError } = await callerClient.rpc('get_all_employees');
        if (!empError && Array.isArray(allEmps)) {
          const admins = allEmps
            .filter(e => e.role === 'admin' || e.user_role === 'admin')
            .map(a => formatEmployeeResponse(a, { role: 'admin', designation: 'Office Admin' }));
          return res.status(200).json(admins);
        }
      }

      return handleAdminRpcError(res, error, 'list administrators');
    } catch (err) {
      next(err);
    }
  },

  /**
   * PUT /api/v1/admins/:id
   * Updates an Office Admin's profile details, optional photo upload, and multi-office assignments.
   */
  async update(req, res, next) {
    try {
      const { payload: p_admin, error: buildError } = buildProfileUpdatePayload(req.body);
      if (buildError) {
        return res.status(400).json({ error: buildError });
      }

      if (req.file) {
        const { publicUrl, error: uploadError } = await uploadPhotoToStorage(
          req.file,
          req.params.id,
          { cacheBust: true }
        );
        if (uploadError) {
          return res.status(400).json({ error: `Photo upload failed: ${uploadError}` });
        }
        if (publicUrl) {
          p_admin.emp_photo_url = publicUrl;
        }
      }

      if (Object.keys(p_admin).length === 0) {
        return res.status(400).json({ error: 'At least one admin field or photo must be provided for update' });
      }

      const callerClient = createUserClient(req.token);
      const { data, error } = await callerClient.rpc('update_admin', {
        p_admin_id: req.params.id,
        p_admin
      });

      if (error) {
        return handleAdminRpcError(res, error, 'update administrators');
      }

      // Sync email in Supabase Auth if email was updated
      if (p_admin.emp_email) {
        const { error: authUpdateErr } = await supabaseAdmin.auth.admin.updateUserById(req.params.id, {
          email: p_admin.emp_email,
          email_confirm: true
        });
        if (authUpdateErr) {
          console.warn(`[Admin Update] Auth email sync warning for ${req.params.id}:`, authUpdateErr.message);
        }
      }

      const updatedAdmin = formatEmployeeResponse(data?.admin || data, {
        emp_id: req.params.id,
        role: 'admin',
        designation: 'Office Admin'
      });

      await recordAuditLog({
        req,
        action: 'ADMIN_UPDATE',
        entity: 'admin',
        entityId: req.params.id,
        payload: {
          updated_fields: p_admin,
          assigned_office_ids: updatedAdmin.assigned_office_ids
        }
      });

      return res.status(200).json({
        success: true,
        admin: updatedAdmin
      });
    } catch (err) {
      next(err);
    }
  },

  /**
   * PATCH /api/v1/admins/:id/status
   * Activates or suspends an Office Admin account.
   */
  async updateStatus(req, res, next) {
    try {
      const { status } = req.body;
      const callerClient = createUserClient(req.token);
      const { data, error } = await callerClient.rpc('update_admin_status', {
        p_admin_id: req.params.id,
        p_status: status
      });

      if (error) {
        return handleAdminRpcError(res, error, 'update administrator status');
      }

      const finalStatus = data?.status || status;
      await recordAuditLog({
        req,
        action: finalStatus === 'active' ? 'ADMIN_ACTIVATE' : 'ADMIN_DEACTIVATE',
        entity: 'admin',
        entityId: req.params.id,
        payload: { status: finalStatus }
      });

      return res.status(200).json({
        success: true,
        status: finalStatus
      });
    } catch (err) {
      next(err);
    }
  }
};
