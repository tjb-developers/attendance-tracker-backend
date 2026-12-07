/**
 * Central Error Handler Middleware
 */
export const errorHandler = (err, req, res, next) => {
  console.error('[API Error]:', err.message || err);

  const message = err.message || 'An unexpected server error occurred';

  // Map known Postgres & Supabase error messages and codes
  if (err.code === '28000' || message.includes('Authentication required')) {
    return res.status(401).json({ error: 'Authentication required' });
  }

  if (err.code === '42501' || message.includes('Not authorized') || message.includes('Only super_admin') || message.includes('Only an active super admin') || message.includes('inactive or not provisioned')) {
    return res.status(403).json({ error: message });
  }

  if (err.code === '22023' || message.includes('Invalid parameter') || message.includes('does not match')) {
    return res.status(400).json({ error: message });
  }

  if (err.code === '23505' || message.includes('already exists')) {
    return res.status(409).json({ error: message });
  }

  if (message.includes('Invalid login credentials') || message.includes('invalid_grant')) {
    return res.status(401).json({ error: 'Invalid email or password' });
  }

  return res.status(err.status || 500).json({
    error: message
  });
};
