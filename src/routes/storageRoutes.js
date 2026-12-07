import { Router } from 'express';
import { supabaseAdmin } from '../config/supabase.js';

const router = Router();

const ALLOWED_PUBLIC_BUCKETS = new Set([
  'Announcement PDFs',
  'Employee Photos'
]);

const EXT_CONTENT_TYPE = {
  '.pdf': 'application/pdf',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp'
};

function inferContentType(objectPath, fallbackType) {
  const lower = String(objectPath || '').toLowerCase();
  for (const [ext, mime] of Object.entries(EXT_CONTENT_TYPE)) {
    if (lower.endsWith(ext)) return mime;
  }
  return fallbackType || 'application/octet-stream';
}

/**
 * GET /api/v1/storage/public/:bucket/*
 * Proxies public files from allow-listed Supabase Storage buckets through the backend
 * (using the DNS sinkhole-resilient fetch) so clients on NIC Wi-Fi/Ethernet can still
 * load PDFs and employee photos even if client DNS sinkholes *.supabase.co.
 */
router.get('/public/:bucket/*', async (req, res, next) => {
  try {
    const bucket = decodeURIComponent(String(req.params.bucket || '')).trim();
    if (!ALLOWED_PUBLIC_BUCKETS.has(bucket)) {
      return res.status(403).json({ error: 'Bucket access not allowed' });
    }

    const objectPath = decodeURIComponent(String(req.params[0] || '')).replace(/^\/+/, '').trim();
    if (!objectPath || objectPath.includes('..')) {
      return res.status(400).json({ error: 'Valid storage object path required' });
    }

    const { data, error } = await supabaseAdmin.storage
      .from(bucket)
      .download(objectPath);

    if (error || !data) {
      const msg = error?.message || 'Storage object not found';
      const status = /not found|404/i.test(msg) ? 404 : 400;
      return res.status(status).json({ error: msg });
    }

    const arrayBuffer = await data.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);
    const contentType = inferContentType(objectPath, data.type);

    res.setHeader('Content-Type', contentType);
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('Content-Length', String(buffer.length));
    return res.status(200).send(buffer);
  } catch (err) {
    next(err);
  }
});

export default router;
