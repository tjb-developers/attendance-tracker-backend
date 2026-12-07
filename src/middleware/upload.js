import multer from 'multer';

const ALLOWED_IMAGE_MIME_TYPES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp'
]);

const ALLOWED_PDF_FIELDS = new Set([
  'pdf',
  'file',
  'announcement_PDF',
  'announcement_pdf',
  'pdf_file',
  'document',
  'attachment'
]);

const MAX_PHOTO_SIZE_BYTES = 5 * 1024 * 1024; // 5 MB
const MAX_PDF_SIZE_BYTES = 10 * 1024 * 1024; // 10 MB

const storage = multer.memoryStorage();

const photoUpload = multer({
  storage,
  limits: {
    fileSize: MAX_PHOTO_SIZE_BYTES
  },
  fileFilter: (req, file, cb) => {
    if (!ALLOWED_IMAGE_MIME_TYPES.has(file.mimetype)) {
      const err = new Error('Invalid photo format. Only JPG, PNG, and WEBP images are allowed.');
      err.status = 400;
      return cb(err);
    }
    cb(null, true);
  }
});

const pdfUpload = multer({
  storage,
  limits: {
    fileSize: MAX_PDF_SIZE_BYTES,
    files: 1
  },
  fileFilter: (req, file, cb) => {
    if (!ALLOWED_PDF_FIELDS.has(file.fieldname)) {
      const err = new Error(`Unexpected file field: ${file.fieldname}. Upload the PDF under "pdf" or "announcement_PDF".`);
      err.status = 400;
      return cb(err);
    }
    const isPdfMime = file.mimetype === 'application/pdf';
    const isFallbackPdf =
      file.mimetype === 'application/octet-stream' &&
      /\.pdf$/i.test(file.originalname || '');
    if (!isPdfMime && !isFallbackPdf) {
      const err = new Error('Invalid file format. Only PDF files (application/pdf) are allowed.');
      err.status = 400;
      return cb(err);
    }
    cb(null, true);
  }
});

function runMulterUpload(middlewareFn, { sizeErrorMessage, onSuccess }, req, res, next) {
  middlewareFn(req, res, (err) => {
    if (!err) {
      if (onSuccess) onSuccess(req);
      return next();
    }

    if (err instanceof multer.MulterError) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        return res.status(400).json({ error: sizeErrorMessage });
      }
      if (err.code === 'LIMIT_FILE_COUNT' || err.code === 'LIMIT_UNEXPECTED_FILE') {
        return res.status(400).json({ error: 'Only a single file upload is allowed per request.' });
      }
      return res.status(400).json({ error: err.message });
    }

    return res.status(err.status || 400).json({
      error: err.message || 'Invalid file upload.'
    });
  });
}

/**
 * Middleware for optional single photo upload (`photo` field) on multipart/form-data.
 * Standard application/json requests pass straight through untouched.
 */
export const uploadEmployeePhoto = (req, res, next) => {
  return runMulterUpload(
    photoUpload.single('photo'),
    { sizeErrorMessage: 'Photo size exceeds the maximum limit of 5 MB.' },
    req,
    res,
    next
  );
};

/**
 * Middleware for optional single PDF upload (`pdf`, `file`, `announcement_PDF`, etc.)
 * on multipart/form-data announcement requests. Normalizes the file onto `req.file`.
 */
export const uploadAnnouncementPdf = (req, res, next) => {
  return runMulterUpload(
    pdfUpload.any(),
    {
      sizeErrorMessage: 'PDF file size exceeds the maximum limit of 10 MB.',
      onSuccess: (r) => {
        if (Array.isArray(r.files) && r.files.length > 0 && !r.file) {
          r.file = r.files[0];
        }
      }
    },
    req,
    res,
    next
  );
};
