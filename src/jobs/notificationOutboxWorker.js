import { notificationService } from '../services/notificationService.js';
import { config } from '../config/env.js';

let pollTimer = null;
let workerActive = false;
let isSweeping = false;
let resweepQueued = false;
let activeNudgePromise = null;

function isServerlessRuntime() {
  return Boolean(process.env.NETLIFY || process.env.AWS_LAMBDA_FUNCTION_NAME);
}

/**
 * Runs one non-overlapping outbox dispatch sweep. If nudged while busy,
 * schedules an immediate follow-up pass once the current pass finishes.
 */
export async function runOutboxSweep({ source = 'poll', batchSize = config.outbox.batchSize } = {}) {
  if (isSweeping) {
    resweepQueued = true;
    return { skipped: true, reason: 'already_sweeping' };
  }

  isSweeping = true;
  try {
    const result = await notificationService.processOutboxBatch({ batchSize });
    if (result.claimed > 0) {
      console.log(
        `[Outbox Worker:${source}] claimed=${result.claimed} sent=${result.sent} failed=${result.failed}`
      );
    }
    return result;
  } catch (err) {
    console.warn(`[Outbox Worker:${source}] Unexpected sweep error:`, err?.message || err);
    return { claimed: 0, sent: 0, failed: 0, error: err?.message || 'Unexpected error' };
  } finally {
    isSweeping = false;
    if (resweepQueued && (workerActive || isServerlessRuntime())) {
      resweepQueued = false;
      const queuedPromise = runOutboxSweep({ source: 'queued', batchSize });
      activeNudgePromise = queuedPromise.finally(() => {
        if (activeNudgePromise === queuedPromise) {
          activeNudgePromise = null;
        }
      });
    }
  }
}

/**
 * Wakes up the outbox dispatcher immediately after an HTTP mutation succeeds,
 * without blocking or failing the HTTP response.
 */
export function nudgeOutboxWorker() {
  if (!config.outbox.enabled || config.nodeEnv === 'test') return;
  if (isServerlessRuntime()) {
    const p = runOutboxSweep({ source: 'nudge' });
    activeNudgePromise = p.finally(() => {
      if (activeNudgePromise === p) {
        activeNudgePromise = null;
      }
    });
    return;
  }
  setImmediate(() => {
    void runOutboxSweep({ source: 'nudge' });
  });
}

/**
 * Waits briefly for any in-flight serverless outbox nudge sweep to settle
 * before the Lambda/Netlify Function freezes after sending its HTTP response.
 */
export async function flushOutboxWorker(timeoutMs = 3500) {
  const pending = activeNudgePromise;
  if (!pending) return { flushed: false };
  await Promise.race([
    pending.catch(() => null),
    new Promise((resolve) => {
      const timer = setTimeout(resolve, timeoutMs);
      timer.unref?.();
    })
  ]);
  return { flushed: true };
}

/**
 * Starts the Supabase NotificationOutbox poller.
 */
export function startOutboxWorker(options = {}) {
  const enabled = options.enabled ?? (config.outbox.enabled && config.nodeEnv !== 'test');
  if (!enabled) {
    return { started: false, reason: 'disabled' };
  }

  stopOutboxWorker();
  workerActive = true;

  const pollIntervalMs = Math.max(1000, Number(options.pollIntervalMs ?? config.outbox.pollIntervalMs));
  const batchSize = options.batchSize ?? config.outbox.batchSize;

  void runOutboxSweep({ source: 'startup', batchSize });

  pollTimer = setInterval(() => {
    if (!workerActive) return;
    void runOutboxSweep({ source: 'poll', batchSize });
  }, pollIntervalMs);
  pollTimer.unref?.();

  console.log(`[Outbox Worker] Polling public."NotificationOutbox" every ${pollIntervalMs}ms (batch=${batchSize})`);
  return { started: true, pollIntervalMs, batchSize };
}

/**
 * Stops the outbox poller cleanly during shutdown or tests.
 */
export function stopOutboxWorker() {
  workerActive = false;
  resweepQueued = false;
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}
