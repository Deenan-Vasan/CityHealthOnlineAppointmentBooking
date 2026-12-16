'use strict';

const http = require('node:http');

const route = '/webhooks/whatsapp';
const bodyLimit = 64 * 1024;

function createWebhookProxy(upstreamPort) {
  if (!Number.isInteger(upstreamPort) || upstreamPort < 1 || upstreamPort > 65535) throw new Error('Invalid upstream port');
  return http.createServer({ requestTimeout: 15000, headersTimeout: 10000 }, (req, res) => {
    const finish = status => {
      res.writeHead(status, { 'Cache-Control': 'no-store' });
      res.end();
    };
    if (req.url !== route) return finish(404);
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST');
      return finish(405);
    }
    if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '') ||
        (req.headers['content-encoding'] && req.headers['content-encoding'] !== 'identity')) return finish(415);
    const signature = req.headers['x-webhook-signature'];
    if (typeof signature !== 'string' || !/^[a-f0-9]{64}$/i.test(signature)) return finish(401);
    if (Number(req.headers['content-length']) > bodyLimit) return finish(413);

    const chunks = [];
    let length = 0;
    req.on('data', chunk => {
      if (res.headersSent) return;
      length += chunk.length;
      if (length > bodyLimit) return finish(413);
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (res.headersSent) return;
      const event = req.headers['x-webhook-event'];
      const upstream = http.request({
        hostname: '127.0.0.1', port: upstreamPort, path: route, method: 'POST', timeout: 5000,
        headers: {
          'Content-Type': 'application/json', 'Content-Length': length, 'X-Webhook-Signature': signature,
          ...(typeof event === 'string' && { 'X-Webhook-Event': event }),
        },
      }, response => {
        response.resume();
        finish(response.statusCode);
      });
      upstream.on('timeout', () => upstream.destroy());
      upstream.on('error', () => { if (!res.headersSent) finish(502); });
      res.on('close', () => upstream.destroy());
      upstream.end(Buffer.concat(chunks, length));
    });
  });
}

if (require.main === module) {
  const [port = '3001', upstream = '3002', extra] = process.argv.slice(2);
  if (extra || !/^\d+$/.test(port) || !/^\d+$/.test(upstream) || Number(port) < 1 || Number(port) > 65535 ||
      Number(port) === Number(upstream)) throw new Error('Use separate proxy and application ports');
  createWebhookProxy(Number(upstream)).listen(Number(port), '127.0.0.1', () => {
    console.info('WhatsApp webhook proxy listening on loopback.');
  });
}

module.exports = { createWebhookProxy };
