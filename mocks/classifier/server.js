// Mock of the external urgency classification API (no dependencies).
// POST /classify { text } -> 200 { urgency: "Urgent" | "Normal" | "Low" } or an HTTP error.
// Deterministic keyword rules make demos predictable; FAILURE_RATE / "[force-error]" simulate outages.
const http = require('node:http');

const PORT = Number(process.env.PORT ?? 4001);
const LATENCY_MS = Number(process.env.LATENCY_MS ?? 150);
const FAILURE_RATE = Number(process.env.FAILURE_RATE ?? 0);

const URGENT = [/cardiac arrest/i, /not breathing/i, /unresponsive/i, /bleeding/i, /stroke/i, /code blue/i,
  /anaphyla/i, /fire/i, /smoke/i, /power (outage|failure)/i, /oxygen/i, /ventilator/i, /overdose/i];
const LOW = [/typo/i, /cosmetic/i, /suggestion/i, /feedback/i, /low priority/i, /printer/i];

function classify(text) {
  if (URGENT.some((re) => re.test(text))) return 'Urgent';
  if (LOW.some((re) => re.test(text))) return 'Low';
  return 'Normal';
}

function send(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

http
  .createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/health') return send(res, 200, { status: 'ok' });
    if (req.method !== 'POST' || req.url !== '/classify') return send(res, 404, { error: 'Not found' });

    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      setTimeout(() => {
        let text;
        try {
          text = JSON.parse(raw).text;
        } catch {
          return send(res, 400, { error: 'Invalid JSON' });
        }
        if (typeof text !== 'string') return send(res, 400, { error: '"text" is required' });
        if (text.includes('[force-error]') || Math.random() < FAILURE_RATE) {
          console.log('classify -> 503 (simulated outage)');
          return send(res, 503, { error: 'Service unavailable' });
        }
        const urgency = classify(text);
        console.log(`classify -> ${urgency}`);
        send(res, 200, { urgency });
      }, LATENCY_MS);
    });
  })
  .listen(PORT, () => console.log(`mock-classifier listening on :${PORT}`));
