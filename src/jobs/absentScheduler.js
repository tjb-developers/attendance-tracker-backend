import { supabaseAdmin } from '../config/supabase.js';
import { config } from '../config/env.js';
import { recordAuditLog } from '../services/auditService.js';

const IST_OFFSET_MS = 330 * 60 * 1000; // Asia/Kolkata (UTC+05:30, no DST)

/**
 * Parses a "HH:MM" schedule string into { hour, minute }, defaulting to 23:59 IST.
 */
export function parseScheduleTime(rawTime = '23:59') {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(rawTime || '').trim());
  if (!match) return { hour: 23, minute: 59 };
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) {
    return { hour: 23, minute: 59 };
  }
  return { hour, minute };
}

/**
 * Returns calendar date & clock fields in Asia/Kolkata (IST) for any UTC instant.
 */
export function getIstDateParts(date = new Date()) {
  const ist = new Date(date.getTime() + IST_OFFSET_MS);
  const year = ist.getUTCFullYear();
  const month = ist.getUTCMonth() + 1;
  const day = ist.getUTCDate();
  const hour = ist.getUTCHours();
  const minute = ist.getUTCMinutes();
  const second = ist.getUTCSeconds();

  const pad = (n) => String(n).padStart(2, '0');
  const dateStr = `${year}-${pad(month)}-${pad(day)}`;

  const yesterday = new Date(Date.UTC(year, month - 1, day - 1));
  const yesterdayStr = `${yesterday.getUTCFullYear()}-${pad(yesterday.getUTCMonth() + 1)}-${pad(yesterday.getUTCDate())}`;

  return { year, month, day, hour, minute, second, dateStr, yesterdayStr };
}

/**
 * Computes milliseconds until the next target HH:MM:00 in Asia/Kolkata (IST).
 */
export function computeNextTriggerDelayMs({ now = new Date(), targetHour = 23, targetMinute = 59 } = {}) {
  const { year, month, day } = getIstDateParts(now);
  const todayTargetUtcMs = Date.UTC(year, month - 1, day, targetHour, targetMinute, 0, 0) - IST_OFFSET_MS;
  const diffToday = todayTargetUtcMs - now.getTime();
  if (diffToday >= 1000) {
    return diffToday;
  }
  const tomorrowTargetUtcMs = Date.UTC(year, month - 1, day + 1, targetHour, targetMinute, 0, 0) - IST_OFFSET_MS;
  return Math.max(tomorrowTargetUtcMs - now.getTime(), 1000);
}

/**
 * Invokes PostgreSQL RPC `mark_daily_absent_employees` using service_role `supabaseAdmin`.
 * Never throws; logs failures cleanly so background scheduling remains resilient.
 */
export async function runAbsentSweep({ targetDate = null, officeId = null, source = 'scheduler' } = {}) {
  const resolvedDate = targetDate || getIstDateParts().dateStr;
  try {
    const { data, error } = await supabaseAdmin.rpc('mark_daily_absent_employees', {
      p_target_date: resolvedDate,
      p_office_id: officeId
    });

    if (error) {
      console.warn(`[Absent Scheduler:${source}] RPC error for ${resolvedDate}: ${error.message}`);
      return { success: false, targetDate: resolvedDate, error: error.message };
    }

    const markedCount = data?.marked_absent_count ?? 0;
    console.log(`[Absent Scheduler:${source}] Date=${resolvedDate} marked_absent=${markedCount}`);
    if (markedCount > 0) {
      await recordAuditLog({
        actor: { id: null, name: 'System Scheduler', email: null },
        action: 'ATTENDANCE_MARK_ABSENT_SWEEP',
        entity: 'attendance',
        entityId: officeId || resolvedDate,
        ipAddress: '127.0.0.1',
        payload: {
          source,
          target_date: resolvedDate,
          office_id: officeId,
          marked_absent_count: markedCount
        }
      });
    }
    return { success: true, targetDate: resolvedDate, data };
  } catch (err) {
    console.warn(`[Absent Scheduler:${source}] Unexpected error for ${resolvedDate}:`, err?.message || err);
    return { success: false, targetDate: resolvedDate, error: err?.message || 'Unexpected error' };
  }
}

let activeTimer = null;
let schedulerRunning = false;

/**
 * Starts the daily 23:59 IST absent-marking job (plus optional startup catch-up for yesterday).
 */
export function startAbsentScheduler(options = {}) {
  const enabled = options.enabled ?? (config.absentJob.enabled && config.nodeEnv !== 'test');
  if (!enabled) {
    return { started: false, reason: 'disabled' };
  }

  stopAbsentScheduler();
  schedulerRunning = true;

  const { hour, minute } = parseScheduleTime(options.time ?? config.absentJob.time);
  const catchupYesterday = options.catchupYesterday ?? config.absentJob.catchupYesterday;

  if (catchupYesterday) {
    const { yesterdayStr } = getIstDateParts();
    void runAbsentSweep({ targetDate: yesterdayStr, source: 'startup-catchup' });
  }

  const scheduleNext = () => {
    if (!schedulerRunning) return;
    const delayMs = computeNextTriggerDelayMs({ targetHour: hour, targetMinute: minute });
    activeTimer = setTimeout(async () => {
      try {
        await runAbsentSweep({ source: 'daily-cron' });
      } finally {
        scheduleNext();
      }
    }, delayMs);
    activeTimer.unref?.();
  };

  scheduleNext();

  const pad = (n) => String(n).padStart(2, '0');
  const nextDelayMs = computeNextTriggerDelayMs({ targetHour: hour, targetMinute: minute });
  console.log(`[Absent Scheduler] Armed daily absent sweep at ${pad(hour)}:${pad(minute)} IST (next run in ${Math.round(nextDelayMs / 60000)} min)`);
  return { started: true, hour, minute, nextDelayMs };
}

/**
 * Clears the pending absent-marking timer on graceful shutdown or in tests.
 */
export function stopAbsentScheduler() {
  schedulerRunning = false;
  if (activeTimer) {
    clearTimeout(activeTimer);
    activeTimer = null;
  }
}
