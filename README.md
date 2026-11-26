# Mission-Critical Triage & Incident API

A backend service where healthcare professionals submit incidents. Each incident is validated and stored. Its urgency (`URGENT` / `NORMAL` / `LOW`) comes from an external classification service, and urgent incidents are escalated to an external webhook (Slack, Teams or a control room) **without blocking or delaying the response** to the user.

Built with **TypeScript, NestJS 11, PostgreSQL (Prisma), Redis (BullMQ), Zod and Jest**. It runs as two independently scalable processes, an HTTP **API** and a queue **worker**, built from one image.

---

## Contents

1. [Quick start (Docker)](#quick-start-docker)
2. [API](#api)
3. [How it works](#how-it-works)
4. [Testing](#testing)
5. [Local development without Docker](#local-development-without-docker)
6. [Project structure](#project-structure)
7. [Configuration](#configuration)
8. [Framework choice: why NestJS and not plain Fastify](#framework-choice-why-nestjs-and-not-plain-fastify)
9. [Architecture & System Decisions](#architecture--system-decisions)
10. [Known limitations & next steps](#known-limitations--next-steps)
11. [AI-assisted development](#ai-assisted-development)

---

## Quick start (Docker)

Requirements: Docker with Compose v2.

```bash
docker compose up --build --wait
npm run smoke        # optional: runs the walkthrough below automatically (needs Node 22)
```

| Service           | Port | Purpose                                                                     |
| ----------------- | ---- | --------------------------------------------------------------------------- |
| `api`             | 3000 | HTTP API (`PROCESS_ROLE=api`); applies DB migrations on start               |
| `worker`          | –    | Queue workers + reconciler (`PROCESS_ROLE=worker`); scale with `--scale worker=3` |
| `postgres`        | 5432 | Durable incident storage (source of truth)                                  |
| `redis`           | 6379 | Job queue for escalations and classification retries (AOF persistence)     |
| `mock-classifier` | 4001 | Stand-in for the external urgency classifier (keyword rules)                |
| `mock-webhook`    | 4002 | Stand-in for Slack/Teams; inspect deliveries at `GET /received`             |

**Interactive API docs:** <http://localhost:3000/docs> (OpenAPI JSON at `/docs-json`).

Try it (the demo API key is `local-dev-api-key-change-me`):

```bash
# 1. Submit an urgent incident. The mock classifier treats "unresponsive", "bleeding", "oxygen", ... as Urgent.
curl -i -X POST http://localhost:3000/incidents \
  -H "content-type: application/json" \
  -H "x-api-key: local-dev-api-key-change-me" \
  -H "Idempotency-Key: demo-submission-0001" \
  -d '{
    "reporter":   { "id": "EMP-10423", "name": "Sanne de Vries", "role": "NURSE" },
    "department": "Intensive Care",
    "location":   "Bed 4",
    "title":      "Oxygen supply alarm",
    "description":"Central oxygen supply alarm triggered on the ICU wing; pressure dropping.",
    "occurredAt": "2026-01-15T08:30:00Z"
  }'
# -> 201 Created in ~0.2s, "urgency": "URGENT", "escalationStatus": "PENDING"

# 2. The escalation the worker delivered (contains no health data, see "Privacy")
curl http://localhost:4002/received

# 3. Overview, filterable by status / urgency / department, and the dashboard summary
curl -H "x-api-key: local-dev-api-key-change-me" "http://localhost:3000/incidents?urgency=URGENT"
curl -H "x-api-key: local-dev-api-key-change-me" "http://localhost:3000/incidents/summary"
# -> "escalationStatus": "SENT"
```

**See the failure handling.** Set `FAILURE_RATE` on `mock-classifier` or `mock-webhook` in [docker-compose.yml](docker-compose.yml) (e.g. `0.5`) and watch `docker compose logs -f worker`. A description containing `[force-error]` makes the classifier always fail for that incident: it is accepted, retried six times in the background and then escalated for **manual triage** (about a minute).

> **Windows / PowerShell:** use `curl.exe` instead of `curl`, or run the commands in Git Bash.

---

## API

All endpoints except `/health*` and `/docs*` need the `x-api-key` header. The full contract is at `/docs`.

| Endpoint | Purpose |
| --- | --- |
| `POST /incidents` | Submit an incident |
| `GET /incidents` | Overview: paginated, filterable list |
| `GET /incidents/summary` | Dashboard: counts per state and what needs attention |
| `GET /incidents/:id` | Full detail of one incident |
| `POST /incidents/:id/escalation/retry` | Operator action: re-send a `FAILED` escalation once the destination is fixed (`202`; `409` if not `FAILED`, so it can never cause a duplicate alert) |
| `GET /health`, `GET /health/ready` | Liveness; readiness (database reachable) |

### `POST /incidents`

| Field           | Type   | Rules                                                    |
| --------------- | ------ | -------------------------------------------------------- |
| `reporter.id`   | string | Staff ID, 2–64 chars `[A-Za-z0-9._-]`                    |
| `reporter.name` | string | 2–120 chars                                              |
| `reporter.role` | enum   | `NURSE`, `PHYSICIAN`, `PARAMEDIC`, `OPERATOR`, `OTHER`   |
| `department`    | string | 2–100 chars                                              |
| `location`      | string | optional, 1–200 chars                                    |
| `title`         | string | 5–200 chars                                              |
| `description`   | string | 10–5000 chars                                            |
| `occurredAt`    | string | optional, ISO-8601 with offset, not in the future        |

Strings are trimmed. **Unknown fields are rejected** instead of being silently dropped, so a client can't send data (such as a patient ID) that we never meant to store.

Optional header `Idempotency-Key` (8–128 chars `[A-Za-z0-9_-]`): a client that retries after a network error gets the original incident back instead of creating a duplicate. This also holds for concurrent retries, which are enforced by a unique constraint.

| Status | When |
| ------ | ---- |
| `201`  | Incident created; `Location` header points to it. Status `CLASSIFIED`, or `PENDING_CLASSIFICATION` if the classifier was unavailable (classified in the background). |
| `200`  | Replay of an earlier request with the same `Idempotency-Key`. |
| `400`  | Validation failed (`details[]` lists every invalid field), or malformed JSON. |
| `401`  | Missing or invalid API key. |
| `413`  | Body larger than 32 KB. |
| `415`  | `Content-Type` is not `application/json`. |
| `429`  | Rate limit exceeded (default 120/min per client); see `Retry-After`. |

**Every error has the same shape**, and unexpected errors never leak internals:

```json
{
  "statusCode": 400,
  "error": "Bad Request",
  "message": "Validation failed",
  "details": [
    { "field": "reporter.role", "message": "Invalid enum value. Expected 'NURSE' | ... , received 'JANITOR'", "code": "invalid_enum_value" },
    { "field": "description", "message": "String must contain at least 10 character(s)", "code": "too_small" }
  ]
}
```

Every response carries an `X-Request-Id` (a well-formed incoming id from a gateway is kept), which also appears in the access log.

### `GET /incidents` and `GET /incidents/summary`

The list takes `status`, `urgency`, `department`, `page` (default 1) and `pageSize` (default 20, max 100), and returns newest first. Each row shows status, classification and escalation status. **Rows leave out the free-text description and the reporter's name**; the detail endpoint returns those.

The summary returns zero-filled counts per status, urgency (including `UNCLASSIFIED`) and escalation status, plus an `attention` block: failed escalations, escalations `PENDING` for more than 60 s (worker down, webhook failing), the oldest pending escalation, and failed classifications.

### External classifier contract

`POST {CLASSIFIER_URL}/classify` with `{ "text": "<title>\n\n<description>" }` (never the reporter's identity). The answer may be `{"urgency":"Urgent"}`, `"Urgent"` or plain `Urgent`, case-insensitive. Any other label, any other JSON shape, an HTML page, a timeout or an HTTP error counts as a failure and is retried. We don't guess, because a wrong urgency is worse than a retry.

---

## How it works

```
 API process (PROCESS_ROLE=api)
 ┌─────────────────────────────────────── request path ───────────────────────────────────────┐
 POST /incidents ─► validate ─► INSERT (PENDING_CLASSIFICATION, escalation AWAITING_CLASSIFICATION)
                                   │
                                   ▼
                          classify via HTTP (≤3s timeout)
                 success ┌─────────┴─────────┐ failure
                         ▼                   ▼
   UPDATE → CLASSIFIED (escalation       hand "classify-<id>" job to Redis   ┐ fire-and-forget:
   PENDING if URGENT, else NOT_REQUIRED)                                     │ the response never
   if URGENT: hand "escalate-<id>" job to Redis ─────────────────────────────┘ waits for Redis
                         │
                         ▼
                   201 Created  ◄── sent here; no webhook call has happened, not even a Redis round trip
 └─────────────────────────────────────────────────────────────────────────────────────────────┘

 Worker process (PROCESS_ROLE=worker, scale horizontally)
   escalation queue      ─► POST webhook ─► escalation SENT        (8 attempts, exponential backoff ─► FAILED)
   classification queue  ─► classify again ─► CLASSIFIED (+ escalate if URGENT)
                                         └─ 6 attempts failed ─► CLASSIFICATION_FAILED + escalate for manual triage
   reconciler (every 30s) ─► re-enqueue incidents whose job was lost (Redis down, crash, finished job)
```

### State model

| `status` | `escalationStatus` | Meaning |
| --- | --- | --- |
| `PENDING_CLASSIFICATION` | `AWAITING_CLASSIFICATION` | Stored; classifier unavailable, retrying. Escalation need **unknown**, never reported as "not required". |
| `CLASSIFIED` | `NOT_REQUIRED` | `NORMAL` or `LOW`. |
| `CLASSIFIED` | `PENDING` → `SENT` / `FAILED` | `URGENT`; the worker delivers the webhook. |
| `CLASSIFICATION_FAILED` | `PENDING` → `SENT` / `FAILED` | Classifier down for good. **Fail-safe:** escalated with reason `MANUAL_TRIAGE_REQUIRED`. |

Every transition is a conditional `UPDATE … WHERE <expected state>`, so racing workers, redelivered jobs or a late "failed" event can't apply a transition twice or move a state backwards.

### Main design decisions

- **Persist first, then enrich.** The incident is stored before any external call, so a report is never lost because the classifier, Redis or the webhook is down.
- **Classification is inline but bounded.** The user normally gets the urgency immediately. The classifier has a 3-second timeout; on failure the incident is still accepted and classified in the background.
- **Escalation never touches the request path.** The database row is written first and acts as the outbox (`escalationStatus = PENDING`). The job is then handed to Redis *fire-and-forget*: the response doesn't even wait for the Redis write. A test proves that a stalled Redis doesn't delay the response. If the hand-off fails or the process dies, the reconciler re-enqueues from the database.
- **Fail safe, not fail silent.** If we can't classify an incident, we can't know it isn't urgent, so it goes to a human.
- **Idempotency at every step.** Client `Idempotency-Key` with a unique constraint; deterministic job ids (`escalate-<incidentId>`) that are *replaced* once finished, so a stuck incident can always be re-enqueued (BullMQ would otherwise silently ignore it); conditional state transitions; and an `Idempotency-Key` header on the webhook. Delivery to the receiver is at-least-once.
- **Separate, scalable processes.** The API and the workers share one codebase and image but run as separate roles, so a webhook backlog never competes with request handling. Verified with `--scale worker=3`: 20 concurrent urgent incidents gave exactly 20 deliveries.
- **Ports and adapters.** `Classifier`, `Notifier`, `IncidentRepository` and `IncidentJobs` are abstract classes that also act as Nest DI tokens. Production uses HTTP/Prisma/BullMQ adapters, and tests use in-memory fakes. Replacing Slack with Teams, or the classifier with a batch classifier, means writing one adapter.

---

## Testing

```bash
npm ci
npx prisma generate        # typed DB client (needed for type-checking)
npm test                   # 97 unit + API tests, ~6 s, no Docker needed
npm run test:integration   # 21 tests against real PostgreSQL + Redis (Testcontainers, needs Docker), ~15 s
npm run smoke              # 10 end-to-end checks against the running `docker compose` stack
npm run test:cov           # unit + API tests with coverage
```

CI ([.github/workflows/ci.yml](.github/workflows/ci.yml)) runs all three layers on every push: typecheck, format check, unit/API tests with coverage, build; integration tests; and `docker compose up --build --wait` followed by the smoke test.

| Layer | What it shows | Files |
| ----- | ------------- | ----- |
| **API tests** | Real Nest HTTP pipeline (the same `configureHttp()` as production) with real service logic; DB, classifier and queue replaced by fakes at their ports. 201/200/400/404/413/415/500, 9 invalid-payload cases, idempotent replay, classifier outage → 201 + retry, **stalled Redis → response still < 500 ms**, URGENT → escalation handed off but not performed, list filters/pagination, summary counts, request ids, privacy of list rows. | [test/incidents.api.e2e-spec.ts](test/incidents.api.e2e-spec.ts) |
| **Contract** | Real responses are validated against the strict response schemas behind the OpenAPI document, so the docs can't drift. | [test/openapi.e2e-spec.ts](test/openapi.e2e-spec.ts) |
| **Rate limiting** | 429 shape + `Retry-After`, health exempt, disable switch. | [test/rate-limit.e2e-spec.ts](test/rate-limit.e2e-spec.ts) |
| **Adapters** | Classifier: label formats, HTTP errors, bad payloads, HTML pages, timeout. Webhook: payload, idempotency header, retryable errors. | [http-classifier.spec.ts](src/classification/http-classifier.spec.ts), [webhook-notifier.spec.ts](src/escalation/webhook-notifier.spec.ts) |
| **Workers** | Privacy-minimal escalation, no double send, retry vs. permanent FAILED; classification retry, fail-safe; reconciler. | [src/incidents/](src/incidents/) `*.spec.ts` |
| **Integration: PostgreSQL** | Real migrations; unique idempotency key; **two workers racing to classify → exactly one transition**; SENT never overwritten by a late FAILED; filters/ordering/pagination; summary counts. | [test/integration/prisma-incident.repository.int-spec.ts](test/integration/prisma-incident.repository.int-spec.ts) |
| **Integration: Redis** | Job dedup, delayed retries, replacement of finished jobs (mutation-checked: fails with a plain `queue.add()`). | [test/integration/bullmq-incident-jobs.int-spec.ts](test/integration/bullmq-incident-jobs.int-spec.ts) |
| **Integration: full app** | Whole application with real PG + Redis + workers: urgent → webhook delivered without health data, webhook retry with backoff, classifier outage recovery, **3 concurrent submissions with one Idempotency-Key → 1 incident**, API-only process doesn't deliver and a separate worker does. | [test/integration/](test/integration/) |
| **Smoke** | The README walkthrough against the real containers. | [scripts/smoke.mjs](scripts/smoke.mjs) |

---

## Local development without Docker

```bash
docker compose up -d postgres redis mock-classifier mock-webhook   # dependencies only
cp .env.example .env
npm ci && npx prisma generate && npx prisma migrate deploy
npm run start:dev          # PROCESS_ROLE defaults to "all": API and workers in one process
```

---

## Project structure

```
src/
├── main.ts                       # bootstrap per PROCESS_ROLE (HTTP app or worker context), JSON logs in prod
├── app.module.ts                 # composition per role: config, DB, BullMQ, rate limit, guards
├── app.setup.ts                  # HTTP pipeline shared with tests: body limit, 415, errors, request ids, /docs
├── config/                       # env validated with Zod at boot (fail fast)
├── auth/                         # ApiKeyGuard + @Public()
├── rate-limit/                   # per-client throttling
├── common/                       # validation pipe, error filter, request logging, withTimeout
├── openapi/                      # OpenAPI document generated from the Zod schemas
├── persistence/                  # PrismaService
├── classification/               # Classifier port + HTTP adapter
├── escalation/                   # Notifier port + webhook adapter, privacy-minimal message
├── health/
└── incidents/
    ├── domain/                   # Incident model, state enums, repository port
    ├── http/                     # controller, request/response schemas, presenters (summary vs detail)
    ├── infrastructure/           # Prisma repository
    ├── jobs/                     # queues, escalation + classification workers, reconciler
    └── incidents.service.ts      # use cases: submit, classify, fail-safe, summary
prisma/                           # schema + SQL migrations
mocks/                            # dependency-free mock classifier and webhook
scripts/smoke.mjs                 # end-to-end smoke test
test/                             # API/contract tests, fakes, integration tests (Testcontainers)
```

---

## Configuration

| Variable | Default | Description |
| --- | --- | --- |
| `PROCESS_ROLE` | `all` | `api` (HTTP only), `worker` (queues + reconciler, no HTTP) or `all` |
| `DATABASE_URL` | – (required) | PostgreSQL connection string |
| `REDIS_HOST` / `REDIS_PORT` | `localhost` / `6379` | BullMQ backend |
| `CLASSIFIER_URL` | – (required) | Base URL; the service calls `POST {url}/classify` |
| `CLASSIFIER_TIMEOUT_MS` | `3000` | Upper bound on classifier latency inside the request |
| `ESCALATION_WEBHOOK_URL` | – (required) | Full webhook URL |
| `ESCALATION_TIMEOUT_MS` | `5000` | Per-attempt webhook timeout |
| `RECONCILE_INTERVAL_MS` | `30000` | Reconciler interval; `0` disables it |
| `API_KEY` | – | ≥16 chars. **Required when `NODE_ENV=production`** (except for workers); when unset in development, auth is disabled with a warning |
| `RATE_LIMIT_PER_MINUTE` | `120` | Requests per minute per client IP; `0` disables |
| `PORT` | `3000` | HTTP port |

All of it is validated at startup: a misconfigured service refuses to start, with a list of what is wrong.

---

## Framework choice: why NestJS and not plain Fastify

I considered two main options: **NestJS** (a structured framework) and **Fastify + Zod** (a lean HTTP framework where you build the structure yourself). I chose NestJS for these reasons:

1. **The architecture is visible.** This assignment is mostly about integrations: a classifier, a webhook, a queue and a database. Nest's dependency injection lets each integration be a *port* (an abstract class) with a swappable *adapter*. With plain Fastify I would have to build that layer myself (a DI container or manual wiring), and a reviewer would have to learn my own conventions before reading the business logic.
2. **Testability comes from the framework.** `Test.createTestingModule()` lets the API tests run the real HTTP pipeline (routing, pipes, guards, serialisation) and replace only the external systems. The integration tests boot the *whole* application against real PostgreSQL and Redis the same way. With Fastify, `inject()` is excellent for HTTP tests, but swapping dependencies needs hand-made factories or plugin decoration.
3. **Background work is a first-class part of the framework.** `@nestjs/bullmq` gives workers (`@Processor`), lifecycle hooks and graceful shutdown that fit the same DI container. Splitting the service into an API process and a worker process took one dynamic module (`AppModule.forRole()`), and the worker runs as a Nest application context without an HTTP server. In Fastify the queue, workers, their shutdown and the role split would be separate code I'd wire up by hand.
4. **It's familiar to PHP teams.** Nest's modules, providers, guards, pipes and controllers map closely to Symfony's service container and Laravel's service providers, middleware and form requests. For a team that also maintains Laravel/Symfony systems, a Nest codebase is easy to navigate and maintain long-term.
5. **The cross-cutting pieces have clear places.** Auth and rate limiting (global guards), validation (pipe), error format (exception filter), health checks and config each sit in one well-defined place rather than being scattered across route handlers.

**What I gave up, and why it's acceptable here**

- *Raw performance.* Fastify is faster than Express-based Nest. Incident submission is a low-volume, I/O-bound workload where the database and the classifier dominate latency, so framework overhead doesn't matter. If it ever did, Nest can run on Fastify via `@nestjs/platform-fastify` without changing the application code.
- *More abstraction ("decorator magic").* I kept it in check: validation uses explicit Zod schemas instead of `class-validator` decorators, so the rules are plain, readable data shared by validation, types and the OpenAPI document. The domain and service code don't depend on HTTP or BullMQ.
- *Framework quirks you need to know.* Two showed up in this project: `@Headers()` doesn't accept pipes, and Nest rewrites body-parser `SyntaxError`s into a 400 that echoes the parser's message, before exception filters see them. Both are handled explicitly and covered by tests.
- *A bit more boilerplate.* For a service that's meant to be maintained for years by more than one developer, a predictable structure is worth more than a few saved files.

**When I would choose plain Fastify instead:** a small single-purpose service, such as a webhook relay or an edge proxy, where throughput matters and there's little business logic to organise.

---

## Architecture & System Decisions

### 1. Risks & mitigation

**Technical risks**

| Risk | Mitigation in this design | Further hardening (production) |
| --- | --- | --- |
| **Classifier outage or slowness** stalls or loses submissions | Persist first; 3 s timeout; accept with `201 PENDING_CLASSIFICATION`; background retries with backoff | Circuit breaker so we stop calling a dead service |
| **Urgent incident never reaches a human** (webhook down, worker crash, classifier down for good) | Escalation retries (8×, exponential); `FAILED` state; **fail-safe manual-triage escalation** when classification is impossible; `/incidents/summary` flags failed and overdue (> 60 s) escalations; operators can re-send a `FAILED` escalation | Alert on the summary's `attention` block; second channel (SMS/pager) for `FAILED` |
| **Escalation delaying the user** | The request path never awaits the queue (fire-and-forget after the DB commit); proven by a test with a stalled Redis | – |
| **DB and queue out of sync** (row committed, job lost; finished job blocking re-enqueue) | DB is the outbox; the reconciler re-enqueues stuck incidents; finished jobs are replaced instead of silently deduplicated | Dedicated outbox table + relay if the reconciler's 30 s delay is too long |
| **Duplicate incidents / alerts** (client retries, redelivery, several workers) | `Idempotency-Key` + unique constraint; conditional transitions; deterministic job ids; `Idempotency-Key` to the webhook; tested with concurrent requests and 3 workers | Receiver-side dedup is part of the integration contract |
| **Load spikes / backlogs** | API and workers scale independently (`PROCESS_ROLE`); queue absorbs bursts | Autoscale workers on queue depth |
| **Misclassification** (a false "Low" on a real emergency) | Out of the API's control, but classification and timestamps are stored and visible | Clinical safety review of the classifier; reporter "this is urgent" override; audit trail; monitor downgrade rates |
| **Abuse / bad input** | Strict schemas (unknown fields rejected), length limits, 32 KB body limit, 415 for non-JSON, rate limiting before auth (throttles key guessing) | Shared rate-limit store across instances, WAF |
| **Redis data loss** | AOF persistence; DB is the source of truth and the reconciler rebuilds queue state | Managed Redis with replication |

**Privacy risks.** Incident descriptions can contain patient health data, which is a *special category* under GDPR/AVG and falls under NEN 7510 in Dutch healthcare.

| Risk | Mitigation in this design | Further hardening |
| --- | --- | --- |
| Health data leaking into chat tools | The escalation message has **only** the incident id, department, location, reporter role and timestamp. No title, description or name (asserted in unit, integration and smoke tests). Responders follow the id into the access-controlled system | Signed deep links into the triage UI |
| Over-sharing with the classifier provider | Only title + description are sent, never the reporter's identity (tested) | DPA with EU data residency; redact names, BSN numbers and dates before sending |
| Health data in logs | Access logs contain method, path, status, duration and request id only, never bodies or query strings; errors never echo input | Log retention policy; redaction allow-list |
| Over-broad data in list views | Overview rows and summary omit the description and reporter name | Role-based access (e.g. only the control room sees details) |
| Unauthorised access | API key (constant-time comparison), required in production; rate limiting | OIDC/SSO with the hospital IdP, RBAC, **audit log of who read which incident** (NEN 7513) |
| Data at rest / in transit | – (local demo) | TLS everywhere, encrypted volumes or column-level encryption of `description`, encrypted backups |
| Keeping data forever | – | Retention policy with automatic deletion or anonymisation; data subject request process |

### 2. The batching scenario (50% discount for batches of 100)

**How I would adapt the application.** The design already separates "an incident exists" from "an incident has a classification", the database already is a durable buffer (`PENDING_CLASSIFICATION`), and classification already works in the background. That keeps the change contained:

1. **Stop classifying inline.** `POST /incidents` stores the incident and returns `202 Accepted` with `PENDING_CLASSIFICATION`. The response contract changes, and clients must handle eventual classification (poll `GET /incidents/:id` or receive a push update).
2. **Add a `BatchClassifier` adapter and a batch worker** (a new job in the worker role). It *claims* up to 100 pending incidents atomically (`SELECT … FOR UPDATE SKIP LOCKED`, setting a `batchId` / `claimedAt`), sends one batch request, and calls the existing `markClassified` per item. Escalation stays exactly as it is.
3. **Flush on size *or* time.** Send when 100 are waiting **or** when the oldest has waited `MAX_WAIT` (e.g. 30–60 s). Without the time limit, a quiet night shift might wait hours for incident #100.
4. **Keep a fast lane for possible emergencies.** This is the most important point. Waiting for a batch delays the classification of a cardiac arrest, which is a patient-safety regression made to save money. Options, which can be combined:
   - a cheap local pre-screen (keyword rules, or the reporter's own "urgent" checkbox) that sends suspected-urgent incidents individually at full price;
   - department-based routing (ER/ICU always use the fast lane);
   - treat "unclassified for > N minutes" like a classification failure → manual triage (the fail-safe path already exists).

   Savings stay high because most incidents aren't urgent, and safety isn't traded for cost.

**What could go wrong**

- **Latency for urgent cases.** Covered above. The business has to sign off on the trade-off explicitly.
- **Partial failures.** The provider returns 97 results and 3 errors, or the whole batch fails. Match results **by our own correlation id per item**, never by position. Failed items return to pending with their own retry count, so one bad item doesn't block 99 good ones.
- **Poison messages.** One item keeps failing the whole batch → split the batch (bisect), isolate the item and send it to manual triage.
- **Double billing / double processing.** Retrying a timed-out batch that the provider actually processed pays twice. Use a provider-side idempotency key per batch if available, and claim tokens so two workers never send the same incident in different batches.
- **Crash between "sent" and "results stored".** Persist the `batchId` before sending, so recovery can ask the provider for the result instead of resending.
- **Discount rules.** Does a batch of 63 (time-limited flush) still get the discount? If not, the time flush costs money, so this needs a cost model per hour of the day.
- **Async provider APIs.** Batch endpoints are often asynchronous (submit, then poll or callback much later). That needs an authenticated, idempotent callback endpoint or a poller, plus SLA monitoring.
- **Larger blast radius.** One request now carries the health data of 100 incidents, which matters for the DPA and if a request is logged or leaked.
- **Observability.** New metrics: batch fill rate, time-to-classification (p95, separately for the fast lane), cost per incident, items per state.

### 3. AI-assisted development

> **Note to self: review and personalise this section before submitting.** It describes how this repository was built; adjust it to your own experience and what you changed by hand.

Yes. I used **Claude Code (Claude Opus)** in VS Code: first as a pair programmer for the design and scaffold, then for an autonomous review-and-improve session against the assignment, working on a separate branch with one commit per change so every change could be reviewed or reverted individually. The full prompt log is in [PROMPT_LOG.md](PROMPT_LOG.md).

**Where it added real value**

- **Framework and architecture.** Comparing NestJS with plain Fastify against the assignment's criteria (I made the final decision), and the persist-first / fail-safe / ports-and-adapters design.
- **Scaffolding.** Module layout, Prisma schema and migrations, Dockerfile, Compose, mock services, CI. Boilerplate where speed matters more than originality.
- **Finding real bugs during review.** Running the stack and reading logs surfaced issues that the first version's tests didn't catch:
  - the request still *awaited* the Redis write (up to 1 s), which conflicts with "must not delay";
  - unclassified incidents showed `escalationStatus: NOT_REQUIRED`, which is wrong in a healthcare overview;
  - BullMQ silently ignores re-adding a job id that still exists as a *finished* job, so the reconciler could never recover such an incident;
  - a classifier answering with a bare `Urgent` (as the assignment suggests) would have been treated as a failure.
- **Test breadth.** Table-driven validation cases, adapter failure modes, Testcontainers integration tests, and the role-split test.

**How I checked the output**

- **I ran everything, at every step.** Typecheck, format check, unit/API tests, integration tests against real PostgreSQL and Redis, the production build, and the Docker smoke test, before each commit.
- **Mutation checks.** For the queue fix, I reverted the fix and confirmed the new integration tests fail (3/3), then restored it, so the tests actually guard the bug.
- **Behaviour on the real stack, not just in tests.** For example: the fail-safe path end to end (6 failed classifications → `MANUAL_TRIAGE_REQUIRED` escalation delivered); 120 wrong-key requests → 401 then 429; `--scale worker=3` with 20 concurrent urgent incidents → exactly 20 deliveries.
- **Architecture.** I followed the request path line by line against the core rule ("escalation must not block or delay"). This is how the awaited Redis write was found, and a test with a never-resolving queue now locks that in.
- **Security and privacy.** Reviewed by hand: constant-time key comparison, strict schemas, no bodies in logs, generic 500s, and tests asserting that the reporter's name and description *don't* appear in the classifier request or the webhook payload.
- **AI mistakes caught.** A pipe on `@Headers()` (unsupported by Nest); timeout detection via `instanceof Error` (fails across Jest's realm); a migration file with a UTF-8 BOM; Testcontainers 12 requiring a newer Node than the project targets; a smoke-test title containing "Smoke", which the mock classifier correctly marked urgent. All were caught by running things, not by reading.

---

## Known limitations & next steps

- **Authentication and audit.** OIDC + RBAC + a read audit log (NEN 7513) instead of a single API key.
- **Observability.** OpenTelemetry traces across request → job → webhook (carry the request id into job data); metrics for queue depth, escalation latency and classification failure rate; alerts on the summary's `attention` block.
- **Manual classification** by an operator for `CLASSIFICATION_FAILED` incidents (re-sending `FAILED` escalations already exists).
- **Rate limiting across instances.** Counters are in memory (correct for one API instance). With several, use a shared (Redis) store and configure Express `trust proxy` so the client IP is used.
- **Dedicated outbox table**, if the reconciler's 30 s recovery window is too long for lost jobs.
- **Migrations as a release step** instead of on API start-up, for zero-downtime deployments with several API instances.
- **Data retention** and encryption at rest for `description`.

---

## AI-assisted development

See [Architecture & System Decisions → AI-assisted development](#3-ai-assisted-development) and the full [PROMPT_LOG.md](PROMPT_LOG.md).
