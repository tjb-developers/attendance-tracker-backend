import serverless from 'serverless-http';
import app from '../../src/app.js';

const baseHandler = serverless(app, {
  binary: ['application/pdf', 'image/*', 'multipart/form-data'],
  request(req) {
    if (req.url && req.url.startsWith('/.netlify/functions/api')) {
      req.url = req.url.slice('/.netlify/functions/api'.length) || '/';
    }
  }
});

export const handler = async (event, context) => {
  context.callbackWaitsForEmptyEventLoop = false;
  return baseHandler(event, context);
};
