// Mock escalation destination (Slack/Teams/control room), no dependencies.
// POST /webhook   -> records the delivery (or fails with FAILURE_RATE to exercise retries)
// GET  /received  -> lists recorded deliveries (newest first)
// DELETE /received -> clears them
const http = require('node:http');

const PORT = Number(process.env.PORT ?? 4002);
const FAILURE_RATE = Number(process.env.FAILURE_RATE ?? 0);
const received = [];

function send(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body, null, 2));
}

http
  .createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/received') return send(res, 200, received);
    if (req.method === 'DELETE' && req.url === '/received') {
      received.length = 0;
      res.writeHead(204);
      return res.end();
    }
    if (req.method !== 'POST' || req.url !== '/webhook') return send(res, 404, { error: 'Not found' });

    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      if (Math.random() < FAILURE_RATE) {
        console.log('webhook -> 503 (simulated outage)');
        return send(res, 503, { error: 'Service unavailable' });
      }
      let body;
      try {
        body = JSON.parse(raw);
      } catch {
        return send(res, 400, { error: 'Invalid JSON' });
      }
      received.unshift({
        receivedAt: new Date().toISOString(),
        idempotencyKey: req.headers['idempotency-key'] ?? null,
        body,
      });
      received.length = Math.min(received.length, 100);
      console.log(`webhook <- ${body.text}`);
      send(res, 200, { ok: true });
    });
  })
  .listen(PORT, () => console.log(`mock-webhook listening on :${PORT}`));
