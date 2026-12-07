import Joi from 'joi';

/**
 * Higher-order middleware to validate incoming request data using Joi schemas
 * @param {Joi.ObjectSchema} schema - The Joi validation schema
 * @param {'body' | 'query' | 'params'} property - Request property to validate (default: 'body')
 */
export const validate = (schema, property = 'body', options = {}) => {
  return (req, res, next) => {
    const target = req[property];
    if (
      options.allowEmptyWhenFile &&
      property === 'body' &&
      req.file &&
      (!target || Object.keys(target).length === 0)
    ) {
      return next();
    }

    const { error, value } = schema.validate(target, {
      abortEarly: false,
      stripUnknown: true
    });

    if (error) {
      const details = error.details.map(d => d.message.replace(/['"]/g, '')).join('; ');
      if (process.env.NODE_ENV !== 'test') {
        console.warn(`[Validation Error] ${req.method} ${req.originalUrl}: ${details} | bodyKeys=${Object.keys(req.body || {}).join(',')}`);
      }
      return res.status(400).json({
        error: 'Validation Error',
        details
      });
    }

    req[property] = value;
    next();
  };
};

/**
 * Joi Schema for User Login
 */
export const loginSchema = Joi.object({
  email: Joi.string()
    .email()
    .max(254)
    .required()
    .messages({
      'string.email': 'Valid email address is required',
      'string.empty': 'Email is required',
      'any.required': 'Email is required'
    }),
  password: Joi.string()
    .min(6)
    .max(100)
    .required()
    .messages({
      'string.min': 'Password must be at least 6 characters',
      'string.empty': 'Password is required',
      'any.required': 'Password is required'
    })
});

/**
 * Joi Schema for User Profile Registration
 * Aligned with Supabase RPC register_user_profile(p_auth_user_id, p_emp_name, p_emp_email, p_role, p_emp_phone)
 */
export const registerSchema = Joi.object({
  emp_name: Joi.string()
    .trim()
    .min(2)
    .max(150)
    .required()
    .messages({
      'string.min': 'Employee name must be 2-150 characters',
      'string.max': 'Employee name must be 2-150 characters',
      'any.required': 'Employee name is required'
    }),
  email: Joi.string()
    .email()
    .max(254)
    .required()
    .messages({
      'string.email': 'Invalid email address',
      'any.required': 'Email address is required'
    }),
  password: Joi.string()
    .min(6)
    .max(100)
    .optional()
    .messages({
      'string.min': 'Password must be at least 6 characters'
    }),
  auth_user_id: Joi.string()
    .uuid()
    .optional()
    .messages({
      'string.guid': 'Auth user ID must be a valid UUID'
    }),
  role: Joi.string()
    .valid('employee', 'admin')
    .default('employee')
    .messages({
      'any.only': 'Role must be employee or admin'
    }),
  emp_phone: Joi.string()
    .pattern(/^\+?[0-9]{10,15}$/)
    .allow(null, '')
    .optional()
    .messages({
      'string.pattern.base': 'Phone must contain 10-15 digits, optionally prefixed by +'
    }),
  otp: Joi.string().trim().pattern(/^\d{6}$/).optional().messages({
    'string.pattern.base': 'OTP must be a 6-digit numeric code'
  }),
  verification_token: Joi.string().trim().min(16).max(256).optional(),
  otp_token: Joi.string().trim().min(16).max(256).optional()
}).or('password', 'auth_user_id').messages({
  'object.missing': 'Either password (to create auth user) or auth_user_id must be provided'
});

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const assignedOfficeIdsRule = Joi.any().custom((value, helpers) => {
  if (value === undefined || value === null || value === '') return [];
  let list = value;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith('[')) {
      try {
        list = JSON.parse(trimmed);
      } catch {
        return helpers.message('assigned_office_ids must be a valid JSON array of UUIDs');
      }
    } else {
      list = trimmed.split(',').map(s => s.trim()).filter(Boolean);
    }
  }
  if (!Array.isArray(list)) {
    return helpers.message('assigned_office_ids must be an array of office UUIDs');
  }
  const unique = [];
  for (const item of list) {
    const str = String(item || '').trim();
    if (!UUID_REGEX.test(str)) {
      return helpers.message(`Invalid office UUID in assigned_office_ids: ${str}`);
    }
    if (!unique.includes(str)) unique.push(str);
  }
  return unique;
}).optional();

const leaveEntitlementItemSchema = Joi.object({
  leave_category: Joi.string().trim().uppercase().valid('CL', 'PL', 'EL').optional(),
  category: Joi.string().trim().uppercase().valid('CL', 'PL', 'EL').optional(),
  period_type: Joi.string().trim().lowercase().valid('monthly', 'annual').default('annual'),
  period_year: Joi.number().integer().min(2000).max(2100).optional().messages({
    'number.base': 'period_year must be an integer between 2000 and 2100',
    'number.min': 'period_year must be between 2000 and 2100',
    'number.max': 'period_year must be between 2000 and 2100'
  }),
  period_month: Joi.number().integer().min(1).max(12).allow(null).optional().messages({
    'number.base': 'period_month must be an integer between 1 and 12',
    'number.min': 'period_month must be between 1 and 12',
    'number.max': 'period_month must be between 1 and 12'
  }),
  is_applicable: Joi.boolean().default(true),
  allocated_days: Joi.number().min(0).max(366).optional(),
  days: Joi.number().min(0).max(366).optional(),
  units: Joi.number().min(0).max(366).optional()
}).custom((value, helpers) => {
  const category = value.leave_category || value.category;
  if (!category) {
    return helpers.message('leave_category must be one of CL, PL, EL');
  }

  const periodType = value.period_type || 'annual';
  if (periodType === 'annual' && value.period_month !== undefined && value.period_month !== null) {
    return helpers.message('period_month is only valid when period_type is monthly');
  }

  const isApplicable = value.is_applicable !== undefined ? value.is_applicable : true;
  const rawDays = value.allocated_days ?? value.days ?? value.units;
  if (!isApplicable) {
    const allocatedDays = rawDays !== undefined ? Number(rawDays) : 0;
    if (allocatedDays !== 0) {
      return helpers.message('allocated_days must be 0 when is_applicable is false');
    }
    return {
      leave_category: category,
      period_type: periodType,
      ...(value.period_year !== undefined ? { period_year: value.period_year } : {}),
      ...(periodType === 'monthly' && value.period_month != null ? { period_month: value.period_month } : {}),
      is_applicable: false,
      allocated_days: 0
    };
  }

  if (rawDays === undefined || rawDays === null) {
    return helpers.message('allocated_days is required when is_applicable is true');
  }

  return {
    leave_category: category,
    period_type: periodType,
    ...(value.period_year !== undefined ? { period_year: value.period_year } : {}),
    ...(periodType === 'monthly' && value.period_month != null ? { period_month: value.period_month } : {}),
    is_applicable: true,
    allocated_days: Number(rawDays)
  };
});

function makeLeaveEntitlementsRule({ allowEmpty = true } = {}) {
  return Joi.any().custom((value, helpers) => {
    if (value === undefined || value === null || value === '') {
      return allowEmpty ? undefined : helpers.message('leave_entitlements must be a non-empty array');
    }

    let list = value;
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (!trimmed) {
        return allowEmpty ? undefined : helpers.message('leave_entitlements must be a non-empty array');
      }
      try {
        list = JSON.parse(trimmed);
      } catch {
        return helpers.message('leave_entitlements must be a valid JSON array');
      }
    }

    if (!Array.isArray(list)) {
      return helpers.message('leave_entitlements must be an array');
    }
    if (!allowEmpty && list.length === 0) {
      return helpers.message('At least one leave entitlement entry is required');
    }

    const normalized = [];
    for (let i = 0; i < list.length; i += 1) {
      const { error, value: item } = leaveEntitlementItemSchema.validate(list[i], {
        abortEarly: true,
        stripUnknown: true
      });
      if (error) {
        return helpers.message(`leave_entitlements[${i}]: ${error.details[0].message.replace(/['"]/g, '')}`);
      }
      normalized.push(item);
    }

    return normalized;
  });
}

const employeeProfileRules = {
  full_name: Joi.string().trim().min(2).max(150).allow('').optional(),
  emp_name: Joi.string().trim().min(2).max(150).allow('').optional(),
  email: Joi.string().trim().email().max(254).allow('').optional().messages({
    'string.email': 'Invalid email address'
  }),
  emp_email: Joi.string().trim().email().max(254).allow('').optional().messages({
    'string.email': 'Invalid email address'
  }),
  office_id: Joi.string().trim().uuid().allow(null, '').optional().messages({
    'string.guid': 'office_id must be a valid UUID'
  }),
  emp_official_id: Joi.string().trim().uuid().allow(null, '').optional().messages({
    'string.guid': 'emp_official_id must be a valid UUID'
  }),
  assigned_office_ids: assignedOfficeIdsRule,
  emp_desig: Joi.string().trim().max(150).allow(null, '').optional().messages({
    'string.max': 'Employee designation must not exceed 150 characters'
  }),
  designation: Joi.string().trim().max(150).allow(null, '').optional().messages({
    'string.max': 'Employee designation must not exceed 150 characters'
  }),
  emp_designation: Joi.string().trim().max(150).allow(null, '').optional().messages({
    'string.max': 'Employee designation must not exceed 150 characters'
  }),
  mobile_number: Joi.string().trim().pattern(/^(?:\+[0-9]{1,3}[\s\-]?)?(?:[0-9][\s\-]?){10}$/).allow(null, '').optional().messages({
    'string.pattern.base': 'Phone must be a valid 10-digit number'
  }),
  emp_phone: Joi.string().trim().pattern(/^(?:\+[0-9]{1,3}[\s\-]?)?(?:[0-9][\s\-]?){10}$/).allow(null, '').optional().messages({
    'string.pattern.base': 'Phone must be a valid 10-digit number'
  }),
  emp_locality: Joi.string().trim().max(255).allow(null, '').optional(),
  emp_city: Joi.string().trim().max(100).allow(null, '').optional(),
  emp_state: Joi.string().trim().max(100).allow(null, '').optional(),
  emp_pin: Joi.alternatives()
    .try(
      Joi.number().integer().min(100000).max(999999),
      Joi.string().trim().pattern(/^[1-9][0-9]{5}$/)
    )
    .allow(null, '')
    .optional()
    .messages({
      'number.min': 'Area PIN must be a valid 6-digit number (100000-999999)',
      'number.max': 'Area PIN must be a valid 6-digit number (100000-999999)',
      'string.pattern.base': 'Area PIN must be a valid 6-digit number (100000-999999)'
    }),
  emp_DOB: Joi.string().trim().pattern(/^\d{4}-\d{2}-\d{2}$/).allow(null, '').optional().messages({
    'string.pattern.base': 'Date of birth (emp_DOB) must be in YYYY-MM-DD format'
  }),
  date_of_birth: Joi.string().trim().pattern(/^\d{4}-\d{2}-\d{2}$/).allow(null, '').optional().messages({
    'string.pattern.base': 'Date of birth must be in YYYY-MM-DD format'
  }),
  emp_DOJ: Joi.string().trim().pattern(/^\d{4}-\d{2}-\d{2}$/).allow(null, '').optional().messages({
    'string.pattern.base': 'Date of joining (emp_DOJ) must be in YYYY-MM-DD format'
  }),
  emp_photo_url: Joi.string().trim().max(2048).allow(null, '').optional(),
  residential_address: Joi.string().trim().max(500).allow(null, '').optional()
};

/**
 * Joi Schema for Employee / Admin Enrollment (Matches Frontend POST /api/v1/employees)
 * Accepts both frontend spec naming (full_name, email, mobile_number, office_id, initial_password, date_of_birth)
 * and public."Employee" DB naming (emp_name, emp_email, emp_phone, emp_official_id, emp_DOB, emp_DOJ, etc.)
 */
export const enrollEmployeeSchema = Joi.object({
  ...employeeProfileRules,
  role: Joi.string().valid('employee', 'admin').default('employee').messages({
    'any.only': 'Role must be employee or admin'
  }),
  employee_code: Joi.string().trim().min(1).max(100).required().messages({
    'string.empty': 'Employee code is required',
    'any.required': 'Employee code is required',
    'string.max': 'Employee code must be 1-100 characters'
  }),
  password: Joi.string().min(6).max(100).allow('').optional().messages({
    'string.min': 'Password must be at least 6 characters'
  }),
  initial_password: Joi.string().min(6).max(100).allow('').optional().messages({
    'string.min': 'Password must be at least 6 characters'
  }),
  auth_user_id: Joi.string().trim().uuid().allow(null, '').optional(),
  otp: Joi.string().trim().pattern(/^\d{6}$/).allow('').optional().messages({
    'string.pattern.base': 'OTP must be a 6-digit numeric code'
  }),
  verification_token: Joi.string().trim().min(16).max(256).allow('').optional(),
  otp_token: Joi.string().trim().min(16).max(256).allow('').optional(),
  leave_entitlements: makeLeaveEntitlementsRule({ allowEmpty: true }).optional()
}).custom((value, helpers) => {
  const name = value.emp_name || value.full_name;
  if (!name || name.length < 2) {
    return helpers.message('Employee name (emp_name or full_name) is required (min 2 characters)');
  }
  const email = value.emp_email || value.email;
  if (!email) {
    return helpers.message('Email address (emp_email or email) is required');
  }
  const officeId = value.emp_official_id || value.office_id || (value.assigned_office_ids && value.assigned_office_ids[0]);
  if (!officeId) {
    return helpers.message('Assigned office ID (emp_official_id, office_id, or assigned_office_ids) is required');
  }
  const password = value.password || value.initial_password;
  if (!password && !value.auth_user_id) {
    return helpers.message('Password (min 6 characters) is required');
  }
  return value;
});

/**
 * Joi Schema for Updating an Employee / Own Admin Profile (PUT /api/v1/employees/:id)
 */
export const updateEmployeeSchema = Joi.object({
  ...employeeProfileRules,
  employee_code: Joi.string().trim().min(1).max(100).optional(),
  user_status: Joi.string().trim().lowercase().valid('active', 'inactive').optional().messages({
    'any.only': 'Status must be active or inactive'
  }),
  status: Joi.string().trim().lowercase().valid('active', 'inactive').optional().messages({
    'any.only': 'Status must be active or inactive'
  })
})
  .min(1)
  .messages({
    'object.min': 'At least one profile field or photo must be provided for update'
  });

/**
 * Joi Schema for Self Profile Update (PUT/PATCH /api/v1/auth/profile and /api/v1/auth/me)
 * Restricts edits to personal profile fields only (role, office, code, designation, status, email are excluded).
 */
export const selfUpdateProfileSchema = Joi.object({
  full_name: employeeProfileRules.full_name,
  emp_name: employeeProfileRules.emp_name,
  mobile_number: employeeProfileRules.mobile_number,
  emp_phone: employeeProfileRules.emp_phone,
  emp_locality: employeeProfileRules.emp_locality,
  emp_city: employeeProfileRules.emp_city,
  emp_state: employeeProfileRules.emp_state,
  emp_pin: employeeProfileRules.emp_pin,
  emp_DOB: employeeProfileRules.emp_DOB,
  date_of_birth: employeeProfileRules.date_of_birth,
  emp_photo_url: employeeProfileRules.emp_photo_url,
  residential_address: employeeProfileRules.residential_address
})
  .min(1)
  .messages({
    'object.min': 'At least one profile field or photo must be provided for update'
  });

/**
 * Joi Schema for Updating an Office Admin (PUT /api/v1/admins/:id)
 */
export const updateAdminSchema = Joi.object({
  ...employeeProfileRules,
  employee_code: Joi.string().trim().min(1).max(100).optional(),
  role: Joi.string().valid('admin').optional()
})
  .min(1)
  .messages({
    'object.min': 'At least one admin field or photo must be provided for update'
  });

/**
 * Joi Schema for Activating / Suspending an Admin or Employee
 * (PATCH /api/v1/admins/:id/status, PATCH /api/v1/employees/:id/status)
 * Status enum in public.attendance_user_status: 'active' | 'inactive'
 */
export const updateStatusSchema = Joi.object({
  status: Joi.string().trim().lowercase().valid('active', 'inactive').optional().messages({
    'any.only': 'Status must be active or inactive'
  }),
  user_status: Joi.string().trim().lowercase().valid('active', 'inactive').optional().messages({
    'any.only': 'Status must be active or inactive'
  })
})
  .or('status', 'user_status')
  .messages({
    'object.missing': 'Status is required'
  });

export const updateAdminStatusSchema = updateStatusSchema;

function parseTimeToMinutes(timeStr) {
  if (typeof timeStr !== 'string') return null;
  const match = timeStr.trim().match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?$/i);
  if (!match) return null;
  let hours = parseInt(match[1], 10);
  const minutes = parseInt(match[2], 10);
  const modifier = match[4] ? match[4].toUpperCase() : null;
  if (modifier) {
    if (hours < 1 || hours > 12 || minutes > 59) return null;
    if (modifier === 'PM' && hours < 12) hours += 12;
    if (modifier === 'AM' && hours === 12) hours = 0;
  } else if (hours > 23 || minutes > 59) {
    return null;
  }
  return hours * 60 + minutes;
}

const shiftTimeRule = Joi.string().trim().custom((value, helpers) => {
  if (parseTimeToMinutes(value) === null) {
    return helpers.message('Times must be valid HH:MM (24h or AM/PM) strings');
  }
  return value;
});

const breakTimeRule = shiftTimeRule;

const officeFieldRules = {
  office_name: Joi.string().trim().min(2).max(255).optional(),
  name: Joi.string().trim().min(2).max(255).optional(),
  office_code: Joi.string().trim().min(1).max(100).optional(),
  code: Joi.string().trim().min(1).max(100).optional(),
  address: Joi.string().trim().max(500).allow(null, '').optional(),
  office_locality: Joi.string().trim().max(255).allow(null, '').optional(),
  office_city: Joi.string().trim().max(100).allow(null, '').optional(),
  office_state: Joi.string().trim().max(100).allow(null, '').optional(),
  office_pin: Joi.alternatives()
    .try(
      Joi.number().integer().min(100000).max(999999),
      Joi.string().pattern(/^[1-9][0-9]{5}$/)
    )
    .allow(null, '')
    .optional()
    .messages({
      'number.min': 'Office PIN must be a valid 6-digit code (100000-999999)',
      'number.max': 'Office PIN must be a valid 6-digit code (100000-999999)',
      'string.pattern.base': 'Office PIN must be a valid 6-digit code (100000-999999)'
    }),
  latitude: Joi.number().min(-90).max(90).allow(null).optional(),
  office_lat: Joi.number().min(-90).max(90).allow(null).optional(),
  longitude: Joi.number().min(-180).max(180).allow(null).optional(),
  office_long: Joi.number().min(-180).max(180).allow(null).optional(),
  radius_meters: Joi.number().min(1).max(50000).allow(null).optional(),
  geofence_radius: Joi.number().integer().min(1).max(50000).allow(null).optional(),
  shift_start_time: Joi.string().allow(null, '').optional(),
  office_start_time: Joi.string().allow(null, '').optional(),
  shift_end_time: Joi.string().allow(null, '').optional(),
  office_end_time: Joi.string().allow(null, '').optional(),
  break_start_time: breakTimeRule.optional(),
  break_end_time: breakTimeRule.optional(),
  standard_break_allowance_minutes: Joi.number().integer().valid(60).allow(null).optional().messages({
    'any.only': 'break_allowence must be 60 minutes'
  }),
  break_allowence: Joi.number().integer().valid(60).allow(null).optional().messages({
    'any.only': 'break_allowence must be 60 minutes'
  }),
  break_grace_period_minutes: Joi.number().integer().min(0).max(120).allow(null).optional(),
  office_grace_period: Joi.number().integer().min(0).max(120).allow(null).optional()
};

function validateSixtyMinuteBreakWindow(startStr, endStr, helpers) {
  const startMin = parseTimeToMinutes(startStr);
  const endMin = parseTimeToMinutes(endStr);
  if (startMin === null || endMin === null || endMin - startMin !== 60) {
    return helpers.message('Break window must be exactly 60 minutes');
  }
  return null;
}

/**
 * Joi Schema for Office Registration
 * Super Admin only. Aligned with PostgreSQL RPC register_office(p_office jsonb)
 */
export const createOfficeSchema = Joi.object(officeFieldRules).custom((value, helpers) => {
  if (!value.office_name && !value.name) {
    return helpers.message('Office name (office_name or name) is required');
  }
  const shiftStart = String(value.office_start_time ?? value.shift_start_time ?? '').trim();
  const shiftEnd = String(value.office_end_time ?? value.shift_end_time ?? '').trim();
  if (!shiftStart || !shiftEnd) {
    return helpers.message('office_start_time and office_end_time are required');
  }
  if (!value.break_start_time || !value.break_end_time) {
    return helpers.message('break_start_time and break_end_time are required in HH:MM format');
  }
  const breakErr = validateSixtyMinuteBreakWindow(value.break_start_time, value.break_end_time, helpers);
  if (breakErr) return breakErr;
  return value;
});

/**
 * Joi Schema for Office Edit & Geofence Calibration (PUT /offices/:id, PUT /offices/:id/calibration)
 * Allows partial updates, requiring paired break_start_time & break_end_time if either is supplied.
 */
export const updateOfficeSchema = Joi.object(officeFieldRules)
  .min(1)
  .custom((value, helpers) => {
    const hasStart = value.break_start_time !== undefined;
    const hasEnd = value.break_end_time !== undefined;
    if (hasStart !== hasEnd) {
      return helpers.message('Both break_start_time and break_end_time must be provided together');
    }
    if (hasStart && hasEnd) {
      const breakErr = validateSixtyMinuteBreakWindow(value.break_start_time, value.break_end_time, helpers);
      if (breakErr) return breakErr;
    }
    return value;
  })
  .messages({
    'object.min': 'At least one office field must be provided for update'
  });

/**
 * Joi Schema for GET /api/v1/offices/:id/break-schedule query params
 */
export const breakScheduleQuerySchema = Joi.object({
  on_date: makeCalendarDateRule('on_date').optional(),
  date: makeCalendarDateRule('date').optional()
});

const PG_UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Joi Schema for :id route parameter (UUID)
 */
export const uuidParamSchema = Joi.object({
  id: Joi.string().trim().pattern(PG_UUID_REGEX).required().messages({
    'string.pattern.base': 'Invalid ID format (UUID required)',
    'any.required': 'ID is required'
  })
});

function isValidCalendarDate(dateStr) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return false;
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

const holidayOfficeIdsRule = Joi.any().custom((value, helpers) => {
  if (value === undefined || value === null || value === '') return undefined;
  let list = value;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith('[')) {
      try {
        list = JSON.parse(trimmed);
      } catch {
        return helpers.message('office_ids must be a valid JSON array of UUID strings');
      }
    } else {
      list = trimmed.split(',').map(s => s.trim()).filter(Boolean);
    }
  }
  if (!Array.isArray(list)) {
    return helpers.message('office_ids must be a nonempty array of UUID strings');
  }
  const unique = [];
  for (const item of list) {
    if (typeof item !== 'string' && typeof item !== 'number') {
      return helpers.message('Each office_ids entry must be a UUID string');
    }
    const str = String(item).trim();
    if (!PG_UUID_REGEX.test(str)) {
      return helpers.message(`Each office_ids entry must be a UUID string: ${str}`);
    }
    const lower = str.toLowerCase();
    if (!unique.includes(lower)) unique.push(lower);
  }
  return unique;
});

function makeCalendarDateRule(fieldName) {
  return Joi.string().trim().custom((value, helpers) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
      return helpers.message(`${fieldName} must be in YYYY-MM-DD format`);
    }
    if (!isValidCalendarDate(value)) {
      return helpers.message(`Invalid ${fieldName}`);
    }
    return value;
  });
}

const dateRule = makeCalendarDateRule('holiday_date');

const HOLIDAY_MONTH_NAMES = new Set([
  'january', 'february', 'march', 'april', 'may', 'june',
  'july', 'august', 'september', 'october', 'november', 'december'
]);

const holidayReasonRule = Joi.string().trim().min(1).max(300).messages({
  'string.empty': 'holiday_reason must be 1-300 characters',
  'string.max': 'holiday_reason must be 1-300 characters'
});

const holidayBaseFieldRules = {
  holiday_date: dateRule.optional(),
  date: dateRule.optional(),
  holiday_reason: holidayReasonRule.optional(),
  reason: holidayReasonRule.optional(),
  title: Joi.string().trim().min(1).max(300).optional(),
  name: Joi.string().trim().min(1).max(300).optional(),
  office_ids: holidayOfficeIdsRule.optional(),
  office_id: Joi.string().trim().pattern(PG_UUID_REGEX).optional().messages({
    'string.pattern.base': 'office_id must be a valid UUID string'
  })
};

/**
 * Joi Schema for Creating a Holiday (POST /api/v1/holidays)
 * Aligned with PostgreSQL RPC create_holiday(p_holiday jsonb).
 */
export const createHolidaySchema = Joi.object(holidayBaseFieldRules).custom((value, helpers) => {
  if (!value.holiday_date && !value.date) {
    return helpers.message('holiday_date must be in YYYY-MM-DD format');
  }
  const reason = value.holiday_reason || value.reason || value.title || value.name;
  if (!reason) {
    return helpers.message('holiday_reason is required');
  }
  const officeIds = Array.isArray(value.office_ids) && value.office_ids.length > 0
    ? value.office_ids
    : (value.office_id ? [value.office_id.toLowerCase()] : []);
  if (officeIds.length === 0) {
    return helpers.message('office_ids must be a nonempty array of UUID strings');
  }
  return {
    ...value,
    office_ids: officeIds
  };
});

/**
 * Joi Schema for Editing a Holiday (PUT /api/v1/holidays/:id, PATCH /api/v1/holidays/:id)
 * Aligned with PostgreSQL RPC edit_holiday(p_holiday_id uuid, p_holiday jsonb).
 */
export const updateHolidaySchema = Joi.object({
  ...holidayBaseFieldRules,
  holiday_year: Joi.alternatives()
    .try(
      Joi.number().integer().min(1000).max(9999),
      Joi.string().trim().pattern(/^\d{4}$/)
    )
    .optional()
    .messages({
      'number.min': 'holiday_year must be a four-digit year',
      'number.max': 'holiday_year must be a four-digit year',
      'string.pattern.base': 'holiday_year must be a four-digit year'
    }),
  holiday_month: Joi.alternatives()
    .try(
      Joi.number().integer().min(1).max(12),
      Joi.string().trim().custom((val, helpers) => {
        if (/^(0?[1-9]|1[0-2])$/.test(val) || HOLIDAY_MONTH_NAMES.has(val.toLowerCase())) {
          return val;
        }
        return helpers.message('holiday_month must be January-December or 1-12');
      })
    )
    .optional(),
  holiday_day: Joi.alternatives()
    .try(
      Joi.number().integer().min(1).max(31),
      Joi.string().trim().pattern(/^(0?[1-9]|[12][0-9]|3[01])$/)
    )
    .optional()
    .messages({
      'number.min': 'holiday_day must be a calendar day 1-31',
      'number.max': 'holiday_day must be a calendar day 1-31',
      'string.pattern.base': 'holiday_day must be a calendar day 1-31'
    })
})
  .min(1)
  .custom((value, helpers) => {
    if (value.office_ids !== undefined && (!Array.isArray(value.office_ids) || value.office_ids.length === 0)) {
      return helpers.message('office_ids must be a nonempty array');
    }
    return value;
  })
  .messages({
    'object.min': 'At least one holiday field must be provided for update'
  });

/**
 * Joi Schema for GET /api/v1/holidays query filters
 */
export const holidayQuerySchema = Joi.object({
  office_id: Joi.string().trim().pattern(PG_UUID_REGEX).allow('').optional().messages({
    'string.pattern.base': 'office_id filter must be a valid UUID'
  }),
  p_office_id: Joi.string().trim().pattern(PG_UUID_REGEX).allow('').optional().messages({
    'string.pattern.base': 'p_office_id filter must be a valid UUID'
  }),
  year: Joi.number().integer().min(2000).max(2100).optional(),
  month: Joi.string().trim().max(30).allow('').optional()
});

const calendarDateRule = (field) => makeCalendarDateRule(field);

const attendanceEventValidRule = Joi.string().trim().lowercase().valid(
  'break_start', 'break_end', 'office_visit_start', 'office_visit_end'
).messages({
  'any.only': 'Invalid attendance event'
});

const attendanceReasonFieldRules = {
  reason: Joi.string().trim().max(1000).allow(null, '').optional().messages({
    'string.max': 'Reason required (1-1000 characters)'
  }),
  p_reason: Joi.string().trim().max(1000).allow(null, '').optional().messages({
    'string.max': 'Reason required (1-1000 characters)'
  }),
  overtime_reason: Joi.string().trim().max(1000).allow(null, '').optional().messages({
    'string.max': 'Reason required (1-1000 characters)'
  })
};

/**
 * Joi Schema for POST /api/v1/attendance/check-in & /check-out
 * Aligned with attendance_check_in(p_reason) and attendance_check_out(p_reason).
 * Reason is optional during regular shift and enforced by RPC whenever overtime/holiday/weekly_off applies.
 */
export const attendanceCheckInOutSchema = Joi.object(attendanceReasonFieldRules).default({});

/**
 * Joi Schema for POST /api/v1/attendance/event
 * Aligned with attendance_mark_event(p_event text, p_reason text).
 * DB enforces reason (1-1000 chars) only on office_visit_start.
 */
export const attendanceEventSchema = Joi.object({
  event: attendanceEventValidRule.optional(),
  p_event: attendanceEventValidRule.optional(),
  event_type: attendanceEventValidRule.optional(),
  ...attendanceReasonFieldRules
})
  .or('event', 'p_event', 'event_type')
  .custom((value, helpers) => {
    const event = (value.event || value.p_event || value.event_type || '').toLowerCase();
    const reason = (value.reason || value.p_reason || value.overtime_reason || '').trim();
    if (event === 'office_visit_start' && !reason) {
      return helpers.message('Reason required (1-1000 characters) when starting an office visit');
    }
    if (event !== 'office_visit_start' && reason) {
      return helpers.message('Reason is accepted only when starting an office visit');
    }
    return value;
  })
  .messages({
    'object.missing': 'Attendance event (break_start, break_end, office_visit_start, office_visit_end) is required'
  });

/**
 * Joi Schema for GET /api/v1/attendance/calendar query parameters
 * Aligned with get_attendance_calendar(p_emp_id uuid, p_from date, p_to date)
 */
export const attendanceCalendarQuerySchema = Joi.object({
  emp_id: Joi.string().trim().pattern(PG_UUID_REGEX).optional().messages({
    'string.pattern.base': 'emp_id must be a valid UUID'
  }),
  employee_id: Joi.string().trim().pattern(PG_UUID_REGEX).optional().messages({
    'string.pattern.base': 'employee_id must be a valid UUID'
  }),
  p_emp_id: Joi.string().trim().pattern(PG_UUID_REGEX).optional().messages({
    'string.pattern.base': 'p_emp_id must be a valid UUID'
  }),
  from: calendarDateRule('from date').optional(),
  p_from: calendarDateRule('from date').optional(),
  start_date: calendarDateRule('start_date').optional(),
  to: calendarDateRule('to date').optional(),
  p_to: calendarDateRule('to date').optional(),
  end_date: calendarDateRule('end_date').optional()
}).custom((value, helpers) => {
  const fromStr = value.from || value.p_from || value.start_date;
  const toStr = value.to || value.p_to || value.end_date;

  if (!fromStr || !toStr) {
    return helpers.message('Valid employee and date range (from and to in YYYY-MM-DD, max 367 days inclusive) required');
  }

  const fromMs = Date.parse(`${fromStr}T00:00:00Z`);
  const toMs = Date.parse(`${toStr}T00:00:00Z`);
  const diffDays = Math.round((toMs - fromMs) / 86400000);

  if (diffDays < 0 || diffDays > 366) {
    return helpers.message('Valid date range (to >= from, max 367 days inclusive) required');
  }

  return value;
});

/**
 * Joi Schema for GET /api/v1/attendance/overtime query parameters
 * Aligned with get_overtime_queue(p_office_id uuid, p_status text)
 */
export const overtimeQueueQuerySchema = Joi.object({
  office_id: Joi.string().trim().pattern(PG_UUID_REGEX).allow('').optional().messages({
    'string.pattern.base': 'office_id must be a valid UUID'
  }),
  p_office_id: Joi.string().trim().pattern(PG_UUID_REGEX).allow('').optional().messages({
    'string.pattern.base': 'p_office_id must be a valid UUID'
  }),
  status: Joi.string().trim().lowercase().valid('pending', 'approved', 'rejected', 'all').optional().messages({
    'any.only': 'Invalid overtime status'
  }),
  p_status: Joi.string().trim().lowercase().valid('pending', 'approved', 'rejected', 'all').optional().messages({
    'any.only': 'Invalid overtime status'
  })
});

/**
 * Joi Schema for PATCH / POST /api/v1/attendance/overtime/:id/review
 * Aligned with attendance_review_overtime(p_overtime_id uuid, p_decision text, p_reason text)
 */
export const reviewOvertimeSchema = Joi.object({
  decision: Joi.string().trim().lowercase().valid('approved', 'rejected').optional().messages({
    'any.only': 'Decision must be approved or rejected'
  }),
  p_decision: Joi.string().trim().lowercase().valid('approved', 'rejected').optional().messages({
    'any.only': 'Decision must be approved or rejected'
  }),
  status: Joi.string().trim().lowercase().valid('approved', 'rejected').optional().messages({
    'any.only': 'Decision must be approved or rejected'
  }),
  reason: Joi.string().trim().max(500).allow(null, '').optional(),
  p_reason: Joi.string().trim().max(500).allow(null, '').optional(),
  rejection_reason: Joi.string().trim().max(500).allow(null, '').optional()
})
  .or('decision', 'p_decision', 'status')
  .custom((value, helpers) => {
    const decision = (value.decision || value.p_decision || value.status || '').toLowerCase();
    const reason = (value.reason || value.p_reason || value.rejection_reason || '').trim();
    if (decision === 'rejected' && !reason) {
      return helpers.message('Rejection reason required');
    }
    return value;
  })
  .messages({
    'object.missing': 'Decision (approved or rejected) is required'
  });

/**
 * Joi Schema for GET /api/v1/attendance/sessions query parameters
 */
export const attendanceSessionsQuerySchema = Joi.object({
  office_id: Joi.string().trim().pattern(PG_UUID_REGEX).allow('').optional().messages({
    'string.pattern.base': 'office_id must be a valid UUID'
  }),
  emp_id: Joi.string().trim().pattern(PG_UUID_REGEX).allow('').optional().messages({
    'string.pattern.base': 'emp_id must be a valid UUID'
  }),
  employee_id: Joi.string().trim().pattern(PG_UUID_REGEX).allow('').optional().messages({
    'string.pattern.base': 'employee_id must be a valid UUID'
  }),
  date: calendarDateRule('date').allow('').optional(),
  from: calendarDateRule('from date').allow('').optional(),
  start_date: calendarDateRule('start_date').allow('').optional(),
  to: calendarDateRule('to date').allow('').optional(),
  end_date: calendarDateRule('end_date').allow('').optional(),
  status: Joi.string().trim().lowercase().allow('').optional()
});

const OVERRIDE_STATUSES = [
  'working',
  'on_break',
  'on_official_work',
  'checked_out',
  'on_leave',
  'absent',
  'present'
];

/**
 * Joi Schema for POST / PUT /api/v1/attendance/override (Super Admin Global Attendance Override)
 */
export const attendanceOverrideSchema = Joi.object({
  employee_id: Joi.string().trim().pattern(PG_UUID_REGEX).optional().messages({
    'string.pattern.base': 'employee_id must be a valid UUID'
  }),
  emp_id: Joi.string().trim().pattern(PG_UUID_REGEX).optional().messages({
    'string.pattern.base': 'emp_id must be a valid UUID'
  }),
  office_id: Joi.string().trim().pattern(PG_UUID_REGEX).allow(null, '').optional().messages({
    'string.pattern.base': 'office_id must be a valid UUID'
  }),
  attendance_date: calendarDateRule('attendance_date').required().messages({
    'any.required': 'attendance_date (YYYY-MM-DD) is required'
  }),
  status: Joi.string().trim().lowercase().valid(...OVERRIDE_STATUSES).optional().messages({
    'any.only': `status must be one of: ${OVERRIDE_STATUSES.join(', ')}`
  }),
  active_status: Joi.string().trim().lowercase().valid(...OVERRIDE_STATUSES).optional().messages({
    'any.only': `active_status must be one of: ${OVERRIDE_STATUSES.join(', ')}`
  }),
  check_in_time: Joi.string().trim().isoDate().allow(null, '').optional().messages({
    'string.isoDate': 'check_in_time must be a valid ISO-8601 timestamp or null'
  }),
  check_out_time: Joi.string().trim().isoDate().allow(null, '').optional().messages({
    'string.isoDate': 'check_out_time must be a valid ISO-8601 timestamp or null'
  }),
  office_working_minutes: Joi.number().min(0).max(1440).optional(),
  approved_official_work_minutes: Joi.number().min(0).max(1440).optional(),
  actual_break_minutes: Joi.number().min(0).max(1440).optional(),
  confirmed_working_minutes: Joi.number().min(0).max(1440).optional(),
  leave_type: Joi.string().trim().max(100).allow(null, '').optional(),
  leave_reason: Joi.string().trim().max(500).allow(null, '').optional(),
  admin_remarks: Joi.string().trim().max(500).optional(),
  remarks: Joi.string().trim().max(500).optional(),
  reason: Joi.string().trim().max(500).optional()
})
  .or('employee_id', 'emp_id')
  .or('status', 'active_status')
  .or('admin_remarks', 'remarks', 'reason')
  .custom((value, helpers) => {
    const remarks = String(value.admin_remarks ?? value.remarks ?? value.reason ?? '').trim();
    if (!remarks) {
      return helpers.message('admin_remarks is required for attendance overrides');
    }
    const status = String(value.status ?? value.active_status ?? '').trim().toLowerCase();
    if (status === 'on_leave' && !String(value.leave_reason ?? '').trim()) {
      return helpers.message('leave_reason is required when overriding status to on_leave');
    }
    if (
      status !== 'absent' &&
      status !== 'on_leave' &&
      value.check_in_time &&
      value.check_out_time
    ) {
      const inMs = Date.parse(value.check_in_time);
      const outMs = Date.parse(value.check_out_time);
      if (Number.isFinite(inMs) && Number.isFinite(outMs) && outMs <= inMs) {
        return helpers.message('check_out_time must be strictly after check_in_time');
      }
    }
    return value;
  })
  .messages({
    'object.missing': 'employee_id, status, attendance_date, and admin_remarks are required'
  });

/**
 * Joi Schema for GET /api/v1/reports/attendance query parameters
 */
export const attendanceReportQuerySchema = Joi.object({
  office_id: Joi.alternatives()
    .try(
      Joi.string().trim().lowercase().valid('all'),
      Joi.string().trim().pattern(PG_UUID_REGEX)
    )
    .allow('')
    .optional()
    .messages({
      'string.pattern.base': 'office_id must be a valid UUID or "all"'
    }),
  timeframe: Joi.string().trim().lowercase().valid('week', 'month', 'year').optional().messages({
    'any.only': 'timeframe must be week, month, or year'
  }),
  from: calendarDateRule('from date').allow('').optional(),
  start_date: calendarDateRule('start_date').allow('').optional(),
  to: calendarDateRule('to date').allow('').optional(),
  end_date: calendarDateRule('end_date').allow('').optional()
}).custom((value, helpers) => {
  const fromStr = value.from || value.start_date;
  const toStr = value.to || value.end_date;
  if (fromStr && toStr) {
    const fromMs = Date.parse(`${fromStr}T00:00:00Z`);
    const toMs = Date.parse(`${toStr}T00:00:00Z`);
    const diffDays = Math.round((toMs - fromMs) / 86400000);
    if (diffDays < 0 || diffDays > 366) {
      return helpers.message('Valid date range (to >= from, max 367 days inclusive) required');
    }
  }
  return value;
});

/**
 * Joi Schema for GET /api/v1/audit-logs query parameters
 */
export const auditLogsQuerySchema = Joi.object({
  action: Joi.string().trim().max(120).allow('').optional(),
  entity: Joi.string().trim().max(120).allow('').optional(),
  limit: Joi.number().integer().min(1).max(1000).default(200).optional()
});

const pdfPayloadRule = Joi.string().trim().max(15 * 1024 * 1024).allow(null, '').optional();

const announcementBaseFieldRules = {
  announcement_title: Joi.string().trim().min(1).max(500).optional().messages({
    'string.empty': 'Title required'
  }),
  title: Joi.string().trim().min(1).max(500).optional().messages({
    'string.empty': 'Title required'
  }),
  announcement_text: Joi.string().max(10000).allow(null, '').optional(),
  announcement_message: Joi.string().max(10000).allow(null, '').optional(),
  text: Joi.string().max(10000).allow(null, '').optional(),
  description: Joi.string().max(10000).allow(null, '').optional(),
  content: Joi.string().max(10000).allow(null, '').optional(),
  message: Joi.string().max(10000).allow(null, '').optional(),
  announcement_PDF: pdfPayloadRule,
  announcement_pdf: pdfPayloadRule,
  pdf_url: pdfPayloadRule,
  attachment_url: pdfPayloadRule,
  pdf: pdfPayloadRule,
  pdf_base64: pdfPayloadRule,
  office_id: Joi.string().trim().pattern(PG_UUID_REGEX).optional().messages({
    'string.pattern.base': 'office_id must be a valid UUID'
  }),
  target_scope: Joi.string().trim().lowercase().valid('office', 'all_employees', 'employees').optional(),
  audience: Joi.string().trim().lowercase().valid('office', 'all_employees', 'employees').optional(),
  target_emp_ids: assignedOfficeIdsRule,
  emp_ids: assignedOfficeIdsRule
};

/**
 * Joi Schema for GET /api/v1/announcements query parameters
 * Aligned with get_announcements(p_office_id uuid)
 */
export const announcementQuerySchema = Joi.object({
  office_id: Joi.string().trim().pattern(PG_UUID_REGEX).allow('').optional().messages({
    'string.pattern.base': 'office_id filter must be a valid UUID'
  }),
  p_office_id: Joi.string().trim().pattern(PG_UUID_REGEX).allow('').optional().messages({
    'string.pattern.base': 'p_office_id filter must be a valid UUID'
  })
});

/**
 * Joi Schema for POST /api/v1/announcements
 * Aligned with create_announcement(p_announcement jsonb)
 */
export const createAnnouncementSchema = Joi.object(announcementBaseFieldRules).custom((value, helpers) => {
  const title = String(value.announcement_title ?? value.title ?? '').trim();
  if (!title) {
    return helpers.message('Title required');
  }
  if (!value.office_id) {
    return helpers.message('Office ID required');
  }
  return value;
});

/**
 * Joi Schema for PUT / PATCH /api/v1/announcements/:id
 * Aligned with update_announcement(p_announcement_id uuid, p_announcement jsonb)
 */
export const updateAnnouncementSchema = Joi.object(announcementBaseFieldRules)
  .min(1)
  .custom((value, helpers) => {
    if (value.announcement_title !== undefined && String(value.announcement_title).trim() === '') {
      return helpers.message('Title required');
    }
    if (value.title !== undefined && String(value.title).trim() === '') {
      return helpers.message('Title required');
    }
    return value;
  })
  .messages({
    'object.min': 'At least one announcement field must be provided for update'
  });

/**
 * Joi Schema for POST / PUT /api/v1/attendance/rosters
 * Aligned with set_employee_roster(p_roster jsonb)
 */
export const setRosterSchema = Joi.object({
  emp_id: Joi.string().trim().pattern(PG_UUID_REGEX).optional().messages({
    'string.pattern.base': 'emp_id must be a valid UUID'
  }),
  employee_id: Joi.string().trim().pattern(PG_UUID_REGEX).optional().messages({
    'string.pattern.base': 'employee_id must be a valid UUID'
  }),
  office_id: Joi.string().trim().pattern(PG_UUID_REGEX).allow(null, '').optional().messages({
    'string.pattern.base': 'office_id must be a valid UUID'
  }),
  duty_date: calendarDateRule('duty_date').optional(),
  date: calendarDateRule('duty_date').optional(),
  start_time: shiftTimeRule.required().messages({
    'any.required': 'start_time is required'
  }),
  end_time: shiftTimeRule.required().messages({
    'any.required': 'end_time is required'
  }),
  grace_minutes: Joi.number().integer().min(0).max(240).optional(),
  break_start_time: breakTimeRule.allow(null, '').optional(),
  break_end_time: breakTimeRule.allow(null, '').optional(),
  day_type: Joi.string().trim().lowercase().valid('working_day', 'official_holiday', 'weekly_off').optional(),
  notes: Joi.string().trim().max(500).allow(null, '').optional()
}).custom((value, helpers) => {
  if (!value.emp_id && !value.employee_id) {
    return helpers.message('emp_id is required');
  }
  if (!value.duty_date && !value.date) {
    return helpers.message('duty_date must be in YYYY-MM-DD format');
  }

  const startMin = parseTimeToMinutes(value.start_time);
  const endMin = parseTimeToMinutes(value.end_time);
  if (startMin === null || endMin === null || endMin <= startMin) {
    return helpers.message('end_time must be after start_time');
  }

  const bStart = value.break_start_time ? String(value.break_start_time).trim() : '';
  const bEnd = value.break_end_time ? String(value.break_end_time).trim() : '';
  if (Boolean(bStart) !== Boolean(bEnd)) {
    return helpers.message('Both break_start_time and break_end_time must be provided together');
  }
  if (bStart && bEnd) {
    const breakErr = validateSixtyMinuteBreakWindow(bStart, bEnd, helpers);
    if (breakErr) return breakErr;
    const bStartMin = parseTimeToMinutes(bStart);
    const bEndMin = parseTimeToMinutes(bEnd);
    if (bStartMin < startMin || bEndMin > endMin) {
      return helpers.message('Roster break must fall within the roster shift hours');
    }
  }

  return value;
});

/**
 * Joi Schema for GET /api/v1/attendance/rosters query parameters
 * Aligned with get_employee_rosters(p_emp_id, p_office_id, p_from, p_to)
 */
export const rosterQuerySchema = Joi.object({
  emp_id: Joi.string().trim().pattern(PG_UUID_REGEX).allow('').optional().messages({
    'string.pattern.base': 'emp_id must be a valid UUID'
  }),
  employee_id: Joi.string().trim().pattern(PG_UUID_REGEX).allow('').optional().messages({
    'string.pattern.base': 'employee_id must be a valid UUID'
  }),
  p_emp_id: Joi.string().trim().pattern(PG_UUID_REGEX).allow('').optional().messages({
    'string.pattern.base': 'p_emp_id must be a valid UUID'
  }),
  office_id: Joi.string().trim().pattern(PG_UUID_REGEX).allow('').optional().messages({
    'string.pattern.base': 'office_id must be a valid UUID'
  }),
  p_office_id: Joi.string().trim().pattern(PG_UUID_REGEX).allow('').optional().messages({
    'string.pattern.base': 'p_office_id must be a valid UUID'
  }),
  from: calendarDateRule('from date').allow('').optional(),
  p_from: calendarDateRule('from date').allow('').optional(),
  to: calendarDateRule('to date').allow('').optional(),
  p_to: calendarDateRule('to date').allow('').optional()
}).custom((value, helpers) => {
  const fromStr = value.from || value.p_from;
  const toStr = value.to || value.p_to;
  if (fromStr && toStr && toStr < fromStr) {
    return helpers.message('to date must be on or after from date');
  }
  return value;
});

/**
 * Joi Schema for POST / PUT /api/v1/attendance/special-dates
 * Aligned with set_special_attendance_date(p_special jsonb)
 */
export const setSpecialDateSchema = Joi.object({
  office_id: Joi.string().trim().pattern(PG_UUID_REGEX).required().messages({
    'string.pattern.base': 'office_id must be a valid UUID',
    'any.required': 'office_id is required'
  }),
  event_date: calendarDateRule('event_date').optional(),
  date: calendarDateRule('event_date').optional(),
  event_name: Joi.string().trim().min(1).max(300).optional(),
  name: Joi.string().trim().min(1).max(300).optional(),
  title: Joi.string().trim().min(1).max(300).optional(),
  overtime_enabled: Joi.boolean().optional(),
  notes: Joi.string().trim().max(500).allow(null, '').optional()
}).custom((value, helpers) => {
  if (!value.event_date && !value.date) {
    return helpers.message('event_date must be in YYYY-MM-DD format');
  }
  const eventName = String(value.event_name ?? value.name ?? value.title ?? '').trim();
  if (!eventName) {
    return helpers.message('event_name (1-300 chars) is required');
  }
  return value;
});

/**
 * Joi Schema for GET /api/v1/attendance/special-dates query parameters
 * Aligned with get_special_attendance_dates(p_office_id, p_from, p_to)
 */
export const specialDateQuerySchema = Joi.object({
  office_id: Joi.string().trim().pattern(PG_UUID_REGEX).allow('').optional().messages({
    'string.pattern.base': 'office_id must be a valid UUID'
  }),
  p_office_id: Joi.string().trim().pattern(PG_UUID_REGEX).allow('').optional().messages({
    'string.pattern.base': 'p_office_id must be a valid UUID'
  }),
  from: calendarDateRule('from date').allow('').optional(),
  p_from: calendarDateRule('from date').allow('').optional(),
  to: calendarDateRule('to date').allow('').optional(),
  p_to: calendarDateRule('to date').allow('').optional()
}).custom((value, helpers) => {
  const fromStr = value.from || value.p_from;
  const toStr = value.to || value.p_to;
  if (fromStr && toStr && toStr < fromStr) {
    return helpers.message('to date must be on or after from date');
  }
  return value;
});

/**
 * Joi Schema for PUT /api/v1/employees/:id/leave-entitlements (SOP Section 5.1)
 * Aligned with set_employee_leave_entitlements(p_emp_id, p_entitlements)
 */
export const setLeaveEntitlementsSchema = Joi.object({
  leave_entitlements: makeLeaveEntitlementsRule({ allowEmpty: false }).optional(),
  entitlements: makeLeaveEntitlementsRule({ allowEmpty: false }).optional()
})
  .or('leave_entitlements', 'entitlements')
  .messages({
    'object.missing': 'leave_entitlements (or entitlements) array is required'
  });

/**
 * Joi Schema for GET /api/v1/employees/:id/leave-entitlements query parameters
 * Aligned with get_employee_leave_entitlements(p_emp_id, p_year, p_month)
 */
export const leaveEntitlementQuerySchema = Joi.object({
  year: Joi.number().integer().min(2000).max(2100).optional(),
  p_year: Joi.number().integer().min(2000).max(2100).optional(),
  month: Joi.number().integer().min(1).max(12).optional(),
  p_month: Joi.number().integer().min(1).max(12).optional()
});

/**
 * Joi Schema for DELETE /api/v1/employees/:id/leave-entitlements/:entitlementId
 */
export const employeeLeaveEntitlementParamsSchema = Joi.object({
  id: Joi.string().trim().pattern(PG_UUID_REGEX).required().messages({
    'string.pattern.base': 'Employee ID must be a valid UUID',
    'any.required': 'Employee ID is required'
  }),
  entitlementId: Joi.string().trim().pattern(PG_UUID_REGEX).required().messages({
    'string.pattern.base': 'Entitlement ID must be a valid UUID',
    'any.required': 'Entitlement ID is required'
  })
});

/**
 * Joi Schema for POST /api/v1/leaves (Leave Application)
 * Aligned with apply_leave(p_leave jsonb) on public."Leave"
 */
export const applyLeaveSchema = Joi.object({
  leave_type: Joi.string().trim().uppercase().valid('CL', 'PL', 'EL').optional(),
  leave_category: Joi.string().trim().uppercase().valid('CL', 'PL', 'EL').optional(),
  category: Joi.string().trim().uppercase().valid('CL', 'PL', 'EL').optional(),
  leave_start_from: calendarDateRule('leave_start_from').optional(),
  start_date: calendarDateRule('leave_start_from').optional(),
  from_date: calendarDateRule('leave_start_from').optional(),
  leave_end_on: calendarDateRule('leave_end_on').optional(),
  end_date: calendarDateRule('leave_end_on').optional(),
  to_date: calendarDateRule('leave_end_on').optional(),
  no_of_leave: Joi.number().positive().max(366).optional(),
  'no._of_leave': Joi.number().positive().max(366).optional(),
  days: Joi.number().positive().max(366).optional(),
  leave_dates: Joi.array().items(calendarDateRule('leave_dates item')).min(1).max(366).optional(),
  selected_dates: Joi.array().items(calendarDateRule('selected_dates item')).min(1).max(366).optional(),
  leave_reason: Joi.string().trim().min(1).max(1000).optional(),
  reason: Joi.string().trim().min(1).max(1000).optional()
}).custom((value, helpers) => {
  const leaveType = value.leave_type || value.leave_category || value.category;
  if (!leaveType) {
    return helpers.message('leave_type must be one of CL, PL, EL');
  }

  const rawDates = Array.isArray(value.leave_dates)
    ? value.leave_dates
    : (Array.isArray(value.selected_dates) ? value.selected_dates : null);
  const normalizedDates = rawDates ? [...new Set(rawDates)].sort() : null;

  const startDate = value.leave_start_from || value.start_date || value.from_date || (normalizedDates?.[0] ?? null);
  const endDate = value.leave_end_on || value.end_date || value.to_date || (normalizedDates?.[normalizedDates.length - 1] ?? null);
  if (!startDate || !endDate) {
    return helpers.message('leave_start_from and leave_end_on are required (YYYY-MM-DD)');
  }

  const startMs = Date.parse(`${startDate}T00:00:00Z`);
  const endMs = Date.parse(`${endDate}T00:00:00Z`);
  const spanDays = Math.round((endMs - startMs) / 86400000) + 1;
  if (spanDays < 1) {
    return helpers.message('leave_end_on cannot be earlier than leave_start_from');
  }

  if (normalizedDates) {
    for (const d of normalizedDates) {
      if (d < startDate || d > endDate) {
        return helpers.message('All leave_dates must fall within leave_start_from and leave_end_on');
      }
      const dow = new Date(`${d}T00:00:00Z`).getUTCDay();
      if (dow === 0 || dow === 6) {
        return helpers.message('Saturdays and Sundays cannot be selected for leave applications');
      }
    }
  } else {
    const startDow = new Date(`${startDate}T00:00:00Z`).getUTCDay();
    const endDow = new Date(`${endDate}T00:00:00Z`).getUTCDay();
    let hasWorkingDay = false;
    for (let t = startMs; t <= endMs; t += 86400000) {
      const dow = new Date(t).getUTCDay();
      if (dow !== 0 && dow !== 6) {
        hasWorkingDay = true;
        break;
      }
    }
    if (!hasWorkingDay || startDow === 0 || startDow === 6 || endDow === 0 || endDow === 6) {
      return helpers.message('Saturdays and Sundays cannot be selected for leave applications');
    }
  }

  const reason = (value.leave_reason || value.reason || '').trim();
  if (!reason) {
    return helpers.message('leave_reason (1-1000 characters) is required');
  }

  const maxAllowedDays = normalizedDates ? normalizedDates.length : spanDays;
  const rawDays = value.no_of_leave ?? value['no._of_leave'] ?? value.days;
  const days = rawDays !== undefined ? Number(rawDays) : maxAllowedDays;
  if (!(days > 0) || days > maxAllowedDays) {
    return helpers.message(`no_of_leave must be > 0 and <= ${maxAllowedDays} day(s) in selection`);
  }

  return {
    leave_type: leaveType,
    leave_start_from: startDate,
    leave_end_on: endDate,
    no_of_leave: days,
    ...(normalizedDates ? { leave_dates: normalizedDates } : {}),
    leave_reason: reason
  };
});

/**
 * Joi Schema for GET /api/v1/leaves query parameters
 * Aligned with get_leaves(p_office_id, p_emp_id, p_status, p_from, p_to)
 */
export const leaveQuerySchema = Joi.object({
  office_id: Joi.string().trim().pattern(PG_UUID_REGEX).allow('').optional().messages({
    'string.pattern.base': 'office_id must be a valid UUID'
  }),
  p_office_id: Joi.string().trim().pattern(PG_UUID_REGEX).allow('').optional().messages({
    'string.pattern.base': 'p_office_id must be a valid UUID'
  }),
  emp_id: Joi.string().trim().pattern(PG_UUID_REGEX).allow('').optional().messages({
    'string.pattern.base': 'emp_id must be a valid UUID'
  }),
  employee_id: Joi.string().trim().pattern(PG_UUID_REGEX).allow('').optional().messages({
    'string.pattern.base': 'employee_id must be a valid UUID'
  }),
  p_emp_id: Joi.string().trim().pattern(PG_UUID_REGEX).allow('').optional().messages({
    'string.pattern.base': 'p_emp_id must be a valid UUID'
  }),
  status: Joi.string().trim().lowercase().valid('pending', 'approved', 'rejected', 'cancelled').allow('').optional().messages({
    'any.only': 'status must be pending, approved, rejected, or cancelled'
  }),
  p_status: Joi.string().trim().lowercase().valid('pending', 'approved', 'rejected', 'cancelled').allow('').optional().messages({
    'any.only': 'status must be pending, approved, rejected, or cancelled'
  }),
  from: calendarDateRule('from date').allow('').optional(),
  p_from: calendarDateRule('from date').allow('').optional(),
  to: calendarDateRule('to date').allow('').optional(),
  p_to: calendarDateRule('to date').allow('').optional()
}).custom((value, helpers) => {
  const fromStr = value.from || value.p_from;
  const toStr = value.to || value.p_to;
  if (fromStr && toStr && toStr < fromStr) {
    return helpers.message('to date must be on or after from date');
  }
  return value;
});

/**
 * Joi Schema for PATCH /api/v1/leaves/:id/review
 * Aligned with review_leave(p_leave_id uuid, p_decision text, p_reason text)
 */
export const reviewLeaveSchema = Joi.object({
  decision: Joi.string().trim().lowercase().valid('approved', 'rejected').optional().messages({
    'any.only': 'Decision must be approved or rejected'
  }),
  p_decision: Joi.string().trim().lowercase().valid('approved', 'rejected').optional().messages({
    'any.only': 'Decision must be approved or rejected'
  }),
  status: Joi.string().trim().lowercase().valid('approved', 'rejected').optional().messages({
    'any.only': 'Decision must be approved or rejected'
  }),
  reason: Joi.string().trim().max(1000).allow(null, '').optional(),
  p_reason: Joi.string().trim().max(1000).allow(null, '').optional(),
  rejection_reason: Joi.string().trim().max(1000).allow(null, '').optional(),
  review_reason: Joi.string().trim().max(1000).allow(null, '').optional()
})
  .or('decision', 'p_decision', 'status')
  .custom((value, helpers) => {
    const decision = (value.decision || value.p_decision || value.status || '').toLowerCase();
    const reason = (value.reason || value.p_reason || value.rejection_reason || value.review_reason || '').trim();
    if (decision === 'rejected' && !reason) {
      return helpers.message('Reason required (1-1000 characters) when rejecting leave');
    }
    if (decision === 'approved' && reason) {
      return helpers.message('Approval does not accept a reason');
    }
    return {
      decision,
      reason: reason || null
    };
  })
  .messages({
    'object.missing': 'Decision (approved or rejected) is required'
  });

/**
 * Joi Schema for PATCH /api/v1/leaves/:id/cancel
 * Aligned with cancel_leave(p_leave_id uuid, p_reason text)
 */
export const cancelLeaveSchema = Joi.object({
  reason: Joi.string().trim().max(1000).allow(null, '').optional(),
  p_reason: Joi.string().trim().max(1000).allow(null, '').optional()
}).default({});

/**
 * Joi Schema for POST /api/v1/attendance/mark-absent
 * Aligned with mark_daily_absent_employees(p_target_date date, p_office_id uuid)
 */
export const markAbsentSchema = Joi.object({
  target_date: calendarDateRule('target_date').allow(null, '').optional(),
  p_target_date: calendarDateRule('target_date').allow(null, '').optional(),
  date: calendarDateRule('date').allow(null, '').optional(),
  office_id: Joi.string().trim().pattern(PG_UUID_REGEX).allow(null, '').optional().messages({
    'string.pattern.base': 'office_id must be a valid UUID'
  }),
  p_office_id: Joi.string().trim().pattern(PG_UUID_REGEX).allow(null, '').optional().messages({
    'string.pattern.base': 'p_office_id must be a valid UUID'
  })
}).default({});

/**
 * Joi Schema for GET /api/v1/attendance/office-visits & GET /api/v1/official-duties
 * Aligned with get_office_visit_queue(p_office_id uuid, p_status text)
 */
export const officeVisitQueueQuerySchema = overtimeQueueQuerySchema;

/**
 * Joi Schema for PATCH / POST /api/v1/attendance/office-visits/:id/review
 * Aligned with attendance_review_office_visit(p_attendance_id uuid, p_decision text, p_reason text)
 */
export const reviewOfficeVisitSchema = Joi.object({
  decision: Joi.string().trim().lowercase().valid('approved', 'rejected').optional().messages({
    'any.only': 'Decision must be approved or rejected'
  }),
  p_decision: Joi.string().trim().lowercase().valid('approved', 'rejected').optional().messages({
    'any.only': 'Decision must be approved or rejected'
  }),
  status: Joi.string().trim().lowercase().valid('approved', 'rejected').optional().messages({
    'any.only': 'Decision must be approved or rejected'
  }),
  reason: Joi.string().trim().max(1000).allow(null, '').optional(),
  p_reason: Joi.string().trim().max(1000).allow(null, '').optional(),
  rejection_reason: Joi.string().trim().max(1000).allow(null, '').optional()
})
  .or('decision', 'p_decision', 'status')
  .custom((value, helpers) => {
    const decision = (value.decision || value.p_decision || value.status || '').toLowerCase();
    const reason = (value.reason || value.p_reason || value.rejection_reason || '').trim();
    if (decision === 'rejected' && !reason) {
      return helpers.message('Reason required (1-1000 characters) when rejecting office visit');
    }
    if (decision === 'approved' && reason) {
      return helpers.message('Approval does not accept a reason');
    }
    return {
      decision,
      reason: reason || null
    };
  })
  .messages({
    'object.missing': 'Decision (approved or rejected) is required'
  });

/**
 * Joi Schemas for legacy/frontend POST /api/v1/official-duties/:id/approve & /reject aliases
 */
export const approveOfficialDutySchema = Joi.object({
  remarks: Joi.string().trim().max(1000).allow(null, '').optional(),
  reason: Joi.string().trim().max(1000).allow(null, '').optional()
}).default({});

export const rejectOfficialDutySchema = Joi.object({
  rejection_reason: Joi.string().trim().min(1).max(1000).optional(),
  reason: Joi.string().trim().min(1).max(1000).optional(),
  p_reason: Joi.string().trim().min(1).max(1000).optional()
})
  .or('rejection_reason', 'reason', 'p_reason')
  .messages({
    'object.missing': 'Rejection reason (1-1000 characters) is required'
  });

/**
 * Joi Schema for POST /api/v1/notifications/register-token
 */
export const registerNotificationTokenSchema = Joi.object({
  fcm_token: Joi.string().trim().min(10).max(4096).optional().messages({
    'string.empty': 'fcm_token must be a valid FCM token',
    'string.min': 'fcm_token length must be at least 10 characters long'
  }),
  token: Joi.string().trim().min(10).max(4096).optional().messages({
    'string.empty': 'token must be a valid FCM token',
    'string.min': 'token length must be at least 10 characters long'
  }),
  platform: Joi.string().trim().lowercase().valid('android', 'ios', 'web').default('android'),
  emp_id: Joi.string().trim().pattern(PG_UUID_REGEX).optional().messages({
    'string.pattern.base': 'emp_id must be a valid UUID'
  }),
  employee_id: Joi.string().trim().pattern(PG_UUID_REGEX).optional().messages({
    'string.pattern.base': 'employee_id must be a valid UUID'
  }),
  office_id: Joi.string().trim().pattern(PG_UUID_REGEX).allow(null, '').optional().messages({
    'string.pattern.base': 'office_id must be a valid UUID'
  })
})
  .or('fcm_token', 'token')
  .messages({
    'object.missing': 'fcm_token is required'
  });

/**
 * Joi Schema for GET /api/v1/notifications
 */
export const listNotificationsQuerySchema = Joi.object({
  type: Joi.string().trim().lowercase().valid('announcement', 'roster', 'leave', 'office_visit', 'overtime', 'all').optional(),
  office_id: Joi.string().trim().pattern(PG_UUID_REGEX).allow('').optional().messages({
    'string.pattern.base': 'office_id must be a valid UUID'
  }),
  unread_only: Joi.boolean().optional(),
  limit: Joi.number().integer().min(1).max(200).default(50)
});

/**
 * Joi Schema for GET /api/v1/notifications/outbox
 */
export const listOutboxQuerySchema = Joi.object({
  status: Joi.string().trim().lowercase().valid('pending', 'processing', 'sent', 'failed', 'all').optional(),
  type: Joi.string().trim().lowercase().valid('announcement', 'roster', 'leave', 'office_visit', 'overtime', 'email_otp', 'all').optional(),
  limit: Joi.number().integer().min(1).max(200).default(50)
});

const otpEmailRule = Joi.string().trim().email().max(254).required().messages({
  'string.email': 'Valid email address is required',
  'string.empty': 'Email is required',
  'any.required': 'Email is required'
});

const otpCodeRule = Joi.string().trim().pattern(/^\d{6}$/).required().messages({
  'string.pattern.base': 'OTP must be a 6-digit numeric code',
  'string.empty': 'OTP is required',
  'any.required': 'OTP is required'
});

export const sendRegistrationOtpSchema = Joi.object({
  email: otpEmailRule,
  emp_name: Joi.string().trim().min(2).max(150).allow('').optional(),
  full_name: Joi.string().trim().min(2).max(150).allow('').optional(),
  role: Joi.string().trim().lowercase().valid('admin', 'employee').default('employee'),
  office_id: Joi.string().trim().pattern(PG_UUID_REGEX).allow(null, '').optional(),
  office_name: Joi.string().trim().max(200).allow(null, '').optional()
});

export const resendRegistrationOtpSchema = Joi.object({
  email: otpEmailRule
});

export const verifyRegistrationOtpSchema = Joi.object({
  email: otpEmailRule,
  otp: otpCodeRule
});

export const forgotPasswordRequestSchema = Joi.object({
  email: otpEmailRule
});

export const verifyForgotPasswordOtpSchema = Joi.object({
  email: otpEmailRule,
  otp: otpCodeRule
});

export const verifyOtpSchema = Joi.object({
  email: otpEmailRule,
  otp: otpCodeRule,
  purpose: Joi.string().trim().lowercase().valid('registration', 'forgot_password').default('registration')
});

export const resetPasswordSchema = Joi.object({
  email: otpEmailRule,
  otp: Joi.string().trim().pattern(/^\d{6}$/).optional().messages({
    'string.pattern.base': 'OTP must be a 6-digit numeric code'
  }),
  reset_token: Joi.string().trim().min(16).max(256).optional(),
  new_password: Joi.string().min(6).max(100).optional().messages({
    'string.min': 'New password must be at least 6 characters'
  }),
  password: Joi.string().min(6).max(100).optional().messages({
    'string.min': 'New password must be at least 6 characters'
  })
})
  .or('otp', 'reset_token')
  .or('new_password', 'password')
  .messages({
    'object.missing': 'Both new_password and either otp or reset_token are required'
  });
