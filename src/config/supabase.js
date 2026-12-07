import { createClient } from '@supabase/supabase-js';
import { config } from './env.js';
import { createResilientFetch } from '../utils/resilientDnsFetch.js';

const serviceKey = config.supabase.serviceRoleKey || config.supabase.key;

const resilientFetch = createResilientFetch({
  dnsServers: config.supabase.dnsServers,
  fallbackIps: config.supabase.fallbackIps
});

/**
 * Dedicated server-side Admin client (service_role).
 * NEVER call auth.signInWithPassword / auth.signUp on this instance so its
 * in-memory session cannot override the service_role Authorization header.
 */
export const supabaseAdmin = createClient(config.supabase.url, serviceKey, {
  auth: {
    persistSession: false,
    autoRefreshToken: false
  },
  global: {
    fetch: resilientFetch,
    headers: {
      Authorization: `Bearer ${serviceKey}`
    }
  }
});

// Backwards-compatible alias
export const supabase = supabaseAdmin;

/**
 * Creates a fresh, isolated Supabase client for user login / signup calls
 * so GoTrue's in-memory session state never mutates the shared admin client.
 */
export const createAuthClient = () => {
  return createClient(config.supabase.url, serviceKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false
    },
    global: {
      fetch: resilientFetch
    }
  });
};

/**
 * Creates a Supabase client scoped to an authenticated user's JWT access token.
 * This ensures PostgreSQL functions using `auth.uid()` resolve the correct caller.
 * @param {string} token - The user's Bearer JWT access token
 */
export const createUserClient = (token) => {
  return createClient(config.supabase.url, serviceKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false
    },
    global: {
      fetch: resilientFetch,
      headers: {
        Authorization: `Bearer ${token}`
      }
    }
  });
};
