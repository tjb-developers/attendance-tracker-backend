import serverless from 'serverless-http';
import app from '../../src/app.js';
import { flushOutboxWorker } from '../../src/jobs/notificationOutboxWorker.js';

const baseHandler = serverless(app, {
  binary: ['application/pdf', 'image/*', 'multipart/form-data'],
  request(req, event) {
    if (req.url && req.url.startsWith('/.netlify/functions/api')) {
      req.url = req.url.slice('/.netlify/functions/api'.length) || '/';
    }
    const clientIp =
      event?.headers?.['x-nf-client-connection-ip'] ||
      event?.headers?.['X-Nf-Client-Connection-Ip'];
    if (clientIp && !req.headers['x-forwarded-for']) {
      req.headers['x-forwarded-for'] = clientIp;
    }
  }
});

export const handler = async (event, context) => {
  context.callbackWaitsForEmptyEventLoop = false;
  const response = await baseHandler(event, context);
  await flushOutboxWorker(3500);
  return response;
};
