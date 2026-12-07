import { runAbsentSweep } from '../../src/jobs/absentScheduler.js';

export const handler = async () => {
  const result = await runAbsentSweep({ source: 'netlify-cron' });
  return {
    statusCode: 200,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ success: true, result })
  };
};
