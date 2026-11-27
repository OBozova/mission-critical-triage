// End-to-end smoke test against the running Docker Compose stack (the README walkthrough, automated).
// Usage: docker compose up -d --build --wait && npm run smoke
// No dependencies: Node >= 22 (global fetch).
import { randomUUID } from 'node:crypto';

const API = process.env.API_URL ?? 'http://localhost:3000';
const WEBHOOK = process.env.WEBHOOK_URL ?? 'http://localhost:4002';
const API_KEY = process.env.API_KEY ?? 'local-dev-api-key-change-me';
const headers = { 'content-type': 'application/json', 'x-api-key': API_KEY };

let failures = 0;
function check(condition, label, detail) {
  console.log(`${condition ? 'PASS' : 'FAIL'}  ${label}`);
  if (!condition) {
    failures++;
    if (detail !== undefined) console.log('      ', JSON.stringify(detail));
  }
}

async function call(method, path, body, extraHeaders = {}) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { ...headers, ...extraHeaders },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : undefined };
}

async function eventually(read, done, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  let value;
  while (Date.now() < deadline) {
    value = await read();
    if (done(value)) return value;
    await new Promise((r) => setTimeout(r, 250));
  }
  return value;
}

const incident = (description) => ({
  reporter: { id: 'EMP-10423', name: 'Sanne de Vries', role: 'NURSE' },
  department: 'Intensive Care',
  location: 'Bed 4',
  title: 'Ward incident report', // neutral title: the mock classifier treats words like "smoke" as urgent
  description,
});

// 0. Ready?
const ready = await eventually(
  () => fetch(`${API}/health/ready`).then((r) => r.status).catch(() => 0),
  (status) => status === 200,
  60_000,
);
check(ready === 200, 'API is ready (database reachable)', ready);

// 1. Urgent incident: fast 201, escalated in the background.
const started = Date.now();
const urgent = await call('POST', '/incidents', incident('Oxygen supply alarm, pressure dropping.'), {
  'Idempotency-Key': `smoke-${randomUUID()}`,
});
const latency = Date.now() - started;
check(urgent.status === 201, `urgent incident accepted with 201 (${latency} ms)`, urgent);
check(urgent.body?.urgency === 'URGENT', 'classified URGENT by the external classifier', urgent.body);

const escalated = await eventually(
  () => call('GET', `/incidents/${urgent.body?.id}`),
  (r) => r.body?.escalationStatus === 'SENT',
);
check(escalated.body?.escalationStatus === 'SENT', 'escalation delivered by the worker', escalated.body);

const deliveries = await fetch(`${WEBHOOK}/received`).then((r) => r.json());
const delivery = deliveries.find((d) => d.body?.incident?.incidentId === urgent.body?.id);
check(Boolean(delivery), 'webhook received the escalation');
check(
  delivery && !JSON.stringify(delivery).includes('Oxygen supply') && !JSON.stringify(delivery).includes('Sanne'),
  'escalation contains no description or reporter name',
  delivery,
);

// 2. Normal incident: no escalation.
const normal = await call('POST', '/incidents', incident('Medication cart drawer is stuck.'));
check(
  normal.status === 201 && normal.body?.escalationStatus === 'NOT_REQUIRED',
  'normal incident is not escalated',
  normal.body,
);

// 3. Validation and auth.
const invalid = await call('POST', '/incidents', { title: 'x' });
check(invalid.status === 400 && Array.isArray(invalid.body?.details), 'invalid input -> 400 with details', invalid);
const unauthorized = await fetch(`${API}/incidents`);
check(unauthorized.status === 401, 'missing API key -> 401', unauthorized.status);

// 4. Overview shows both.
const list = await call('GET', '/incidents?pageSize=100');
const ids = new Set(list.body?.data?.map((i) => i.id));
check(ids.has(urgent.body?.id) && ids.has(normal.body?.id), 'overview lists the new incidents', list.body?.meta);

console.log(failures ? `\n${failures} check(s) failed` : '\nAll smoke checks passed');
process.exit(failures ? 1 : 0);
