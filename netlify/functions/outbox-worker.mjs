import { runOutboxSweep } from '../../src/jobs/notificationOutboxWorker.js';

export const handler = async () => {
  const result = await runOutboxSweep({ source: 'netlify-cron' });
  return {
    statusCode: 200,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ success: true, result })
  };
};
