import fs from 'fs';
import path from 'path';
import { initializeApp, getApps, getApp, cert } from 'firebase-admin/app';
import { getMessaging } from 'firebase-admin/messaging';
import { config } from './env.js';

let messagingInstance = null;
let initializedAttempted = false;
let warnedMissingCredentials = false;
let lastInitError = null;

function parseServiceAccountJson(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  try {
    return JSON.parse(trimmed);
  } catch {
    // Support base64-encoded service account JSON strings
    try {
      const decoded = Buffer.from(trimmed, 'base64').toString('utf8');
      return JSON.parse(decoded);
    } catch {
      return null;
    }
  }
}

function loadServiceAccount() {
  if (config.firebase.serviceAccountJson) {
    const parsed = parseServiceAccountJson(config.firebase.serviceAccountJson);
    if (!parsed) {
      lastInitError = 'Invalid FIREBASE_SERVICE_ACCOUNT_JSON format';
      return null;
    }
    return parsed;
  }

  const candidatePaths = [
    config.firebase.serviceAccountPath,
    './firebase-service-account.json',
    './config/firebase-service-account.json'
  ].filter(Boolean);

  for (const relOrAbs of candidatePaths) {
    const resolved = path.isAbsolute(relOrAbs)
      ? relOrAbs
      : path.resolve(process.cwd(), relOrAbs);

    if (fs.existsSync(resolved)) {
      try {
        const content = fs.readFileSync(resolved, 'utf8');
        const parsed = JSON.parse(content);
        if (parsed && parsed.client_email && parsed.private_key) {
          return parsed;
        }
      } catch (err) {
        lastInitError = `Failed to read Firebase service account at ${resolved}: ${err.message}`;
        return null;
      }
    }
  }

  return null;
}

/**
 * Lazily initializes Firebase Admin SDK (FCM HTTP v1) using service account credentials.
 * Returns null cleanly if credentials are not configured yet (e.g., local test mode).
 */
export function getFirebaseMessaging() {
  if (messagingInstance) return messagingInstance;

  const existingApps = getApps();
  if (existingApps.length > 0) {
    messagingInstance = getMessaging(getApp());
    return messagingInstance;
  }

  if (initializedAttempted) return null;
  initializedAttempted = true;

  const serviceAccount = loadServiceAccount();
  if (!serviceAccount || !serviceAccount.client_email || !serviceAccount.private_key) {
    if (!warnedMissingCredentials && config.nodeEnv !== 'test') {
      warnedMissingCredentials = true;
      console.warn(
        lastInitError ||
        '[Firebase] Service account credentials not found. Set FIREBASE_SERVICE_ACCOUNT_PATH or FIREBASE_SERVICE_ACCOUNT_JSON to enable FCM HTTP v1 push notifications.'
      );
    }
    return null;
  }

  const normalized = {
    ...serviceAccount,
    private_key: String(serviceAccount.private_key).replace(/\\n/g, '\n')
  };

  try {
    const projectId = config.firebase.projectId || normalized.project_id || 'attendance-tracker-514e9';
    const app = initializeApp({
      credential: cert(normalized),
      projectId
    });
    messagingInstance = getMessaging(app);
    lastInitError = null;
    console.log(`[Firebase] Initialized FCM HTTP v1 for project=${projectId} channel=${config.firebase.androidChannelId}`);
    return messagingInstance;
  } catch (err) {
    lastInitError = err.message;
    console.error('[Firebase] Failed to initialize Firebase Admin SDK:', err.message);
    return null;
  }
}

export function getFirebaseStatus() {
  const configured = Boolean(getFirebaseMessaging());
  return {
    configured,
    projectId: config.firebase.projectId,
    channelId: config.firebase.androidChannelId,
    ...(lastInitError ? { error: lastInitError } : {})
  };
}
