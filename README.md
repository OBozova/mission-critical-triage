# Mission-Critical Triage & Incident API

A backend service where healthcare professionals submit incidents. Each incident is validated and stored. Its urgency (`URGENT` / `NORMAL` / `LOW`) comes from an external classification service, and urgent incidents are escalated to an external webhook (Slack, Teams or a control room) **without blocking the response** to the user.

Built with **TypeScript, NestJS 11, PostgreSQL (Prisma), Redis (BullMQ), Zod and Jest**.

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
docker compose up --build
```

This starts five containers:

| Service           | Port | Purpose                                                              |
| ----------------- | ---- | -------------------------------------------------------------------- |
| `api`             | 3000 | The triage API (applies DB migrations on start)                      |
| `postgres`        | 5432 | Durable incident storage                                             |
| `redis`           | 6379 | Job queue for background classification retries and escalations     |
| `mock-classifier` | 4001 | Stand-in for the external urgency classifier (keyword rules)         |
| `mock-webhook`    | 4002 | Stand-in for Slack/Teams; inspect deliveries at `GET /received`      |

Try it (the demo API key is `local-dev-api-key-change-me`):

```bash
# 1. Submit an urgent incident. The mock classifier marks "unresponsive", "bleeding", "oxygen", ... as Urgent.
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
# -> 201 Created, "urgency": "URGENT", "escalationStatus": "PENDING"

# 2. Look at the escalation the worker delivered (contains no health data, see "Privacy")
curl http://localhost:4002/received

# 3. Overview, filterable by status / urgency / department
curl -H "x-api-key: local-dev-api-key-change-me" "http://localhost:3000/incidents?urgency=URGENT"
# -> "escalationStatus": "SENT"
```

To see the failure handling, set `FAILURE_RATE` on `mock-classifier` or `mock-webhook` in [docker-compose.yml](docker-compose.yml) (e.g. `0.5`) and watch `docker compose logs -f api`. Including `[force-error]` in a description makes the classifier always fail for that incident. After the retries run out, the incident is escalated for **manual triage**.

> **Windows / PowerShell:** use `curl.exe` instead of `curl`, or run the commands in Git Bash.

---

## API

All endpoints except `/health` need the `x-api-key` header.

### `POST /incidents`: submit an incident

| Field         | Type   | Rules                                                              |
| ------------- | ------ | ------------------------------------------------------------------ |
| `reporter.id`   | string | Staff ID, 2–64 chars `[A-Za-z0-9._-]`                            |
| `reporter.name` | string | 2–120 chars                                                      |
| `reporter.role` | enum   | `NURSE`, `PHYSICIAN`, `PARAMEDIC`, `OPERATOR`, `OTHER`           |
| `department`    | string | 2–100 chars                                                      |
| `location`      | string | optional, 1–200 chars                                            |
| `title`         | string | 5–200 chars                                                      |
| `description`   | string | 10–5000 chars                                                    |
| `occurredAt`    | string | optional, ISO-8601 with offset, not in the future                |

Strings are trimmed. **Unknown fields are rejected** instead of being silently dropped, so a client can't send data (such as a patient ID) that we never meant to store. The body limit is 32 KB.

Optional header `Idempotency-Key` (8–128 chars): if a client retries after a network error, it gets the original incident back instead of creating a duplicate.

| Status | When                                                                                                 |
| ------ | ---------------------------------------------------------------------------------------------------- |
| `201`  | Incident created. `Location` header points to it. Status is `CLASSIFIED`, or `PENDING_CLASSIFICATION` if the classifier was unavailable (retried in the background). |
| `200`  | Replay of an earlier request with the same `Idempotency-Key`; the original incident is returned.      |
| `400`  | Validation failed. `details[]` lists every invalid field.                                            |
| `401`  | Missing or invalid API key.                                                                          |
| `413`  | Body too large.                                                                                      |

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

### `GET /incidents`: overview

Query parameters: `status`, `urgency`, `department`, `page` (default 1), `pageSize` (default 20, max 100). Results are newest first and include the status, classification and escalation status of each incident. List rows leave out the free-text description and the reporter's name; the detail endpoint returns those.

### `GET /incidents/:id`: full detail

`404` if the incident doesn't exist. `400` if the id is not a UUID.

### `GET /health`, `GET /health/ready`

Liveness check, and a readiness check that includes the database. Neither needs authentication.

---

## How it works

```
                         ┌──────────────────────── request path (synchronous) ────────────────────────┐
 POST /incidents ──► validate (Zod) ──► INSERT incident (PENDING_CLASSIFICATION) ──► classify (≤3s timeout)
                                                                                     │
                     ┌───────────────────────────── success ─────────────────────────┤──── failure ─────────┐
                     ▼                                                                                       ▼
          UPDATE → CLASSIFIED (+ escalation PENDING if URGENT)               enqueue classification retry
          if URGENT: enqueue escalation job (Redis, ≤1s)                     (respond 201, PENDING_CLASSIFICATION)
                     │
                     ▼
                  201 Created  ◄── response is sent here; no webhook call has happened yet
└──────────────────────────────────────────────────────────────────────────────────────────────────────────┘

 Background (BullMQ workers):
   escalation queue      ──► POST webhook ──► escalation SENT        (8 attempts, exponential backoff → FAILED)
   classification queue  ──► classify again ──► CLASSIFIED (+ escalate if URGENT)
                                          └─ all 6 attempts failed ──► CLASSIFICATION_FAILED + escalate for manual triage
   reconciler (every 30s) ──► re-enqueue incidents stuck in PENDING_* (covers DB-committed-but-enqueue-failed)
```

**Main design decisions**

- **Persist first, then enrich.** The incident is stored before any external call, so a report is never lost because the classifier, Redis or the webhook is down.
- **Classification is inline but bounded.** The user gets the urgency immediately in the normal case. The classifier has a 3-second timeout, and if it fails the incident is accepted (`201`) and classified in the background.
- **Escalation never happens in the request.** The request only writes a job to Redis, with a hard 1-second limit. A worker delivers the webhook and retries it. The escalation status (`PENDING` → `SENT` / `FAILED`) is visible in the overview, so a failed escalation can't go unnoticed.
- **Fail safe, not fail silent.** If we can't classify an incident, we can't know it isn't urgent. When classification retries run out, the incident is escalated with reason `MANUAL_TRIAGE_REQUIRED`.
- **Idempotency at every step.** Clients can send an `Idempotency-Key`. Job ids are deterministic (`escalate-<incidentId>`). State transitions are conditional (`UPDATE … WHERE status = 'PENDING_CLASSIFICATION'`). The webhook gets an `Idempotency-Key` header. Retries, redeliveries and the reconciler therefore can't cause duplicate escalations, though delivery to the receiver is at-least-once.
- **Ports and adapters.** `Classifier`, `Notifier`, `IncidentRepository` and `IncidentJobs` are abstract classes that also act as Nest DI tokens. Production uses HTTP/Prisma/BullMQ adapters and tests use in-memory fakes. Switching Slack for Teams, or the classifier for a batch classifier, means writing one new adapter.

---

## Testing

```bash
npm ci
npx prisma generate   # generates the typed DB client (needed for type-checking)
npm test              # all 67 tests, about 5s, no Docker/DB/Redis needed
npm run test:unit     # unit tests only (src/**/*.spec.ts)
npm run test:api      # HTTP-level tests only (test/**/*.e2e-spec.ts)
npm run test:cov      # with coverage report
```

| Layer | What it shows | Files |
| ----- | ------------- | ----- |
| **API tests** | Real Nest HTTP stack (routing, validation, status codes, serialisation) with real service logic; DB, classifier and queue replaced by fakes. Covers 201/200/400/404, 9 invalid-payload cases, idempotent replay, classifier outage → 201 + retry, Redis outage → still 201, URGENT → escalation queued but not performed, list filters/pagination, privacy of list rows. | [test/incidents.api.e2e-spec.ts](test/incidents.api.e2e-spec.ts) |
| **Classifier adapter** | Label mapping, HTTP errors, bad payloads, non-JSON, network error, timeout/abort. Only the text is sent. | [http-classifier.spec.ts](src/classification/http-classifier.spec.ts) |
| **Webhook adapter** | Payload shape, idempotency header, non-2xx/unreachable → retryable error. | [webhook-notifier.spec.ts](src/escalation/webhook-notifier.spec.ts) |
| **Escalation worker** | Sends a privacy-minimal message, marks it SENT, no double send on redelivery, retry vs. permanent FAILED. | [escalation.processor.spec.ts](src/incidents/jobs/escalation.processor.spec.ts) |
| **Classification retry** | Retry → classify → escalate; fail-safe manual-triage escalation after the last attempt; idempotency. | [incidents.service.spec.ts](src/incidents/incidents.service.spec.ts) |
| **Reconciler** | Re-enqueues only stuck incidents; survives queue errors. | [incident-reconciler.spec.ts](src/incidents/jobs/incident-reconciler.spec.ts) |
| **Auth / config** | Constant-time API-key check, `@Public` routes, config fails fast, API key required in production. | [api-key.guard.spec.ts](src/auth/api-key.guard.spec.ts), [app-config.spec.ts](src/config/app-config.spec.ts) |

The in-memory repository ([test/support](test/support)) follows the same conditional state transitions as the Prisma implementation. The real Postgres/Redis integration is checked manually with the Docker quick start. See [next steps](#known-limitations--next-steps) for adding Testcontainers.

---

## Local development without Docker

```bash
docker compose up -d postgres redis mock-classifier mock-webhook   # dependencies only
cp .env.example .env
npm ci && npx prisma generate && npx prisma migrate deploy
npm run start:dev
```

---

## Project structure

```
src/
├── main.ts                       # bootstrap: body limit, shutdown hooks
├── app.module.ts                 # wiring: config, DB, BullMQ, global API-key guard
├── config/                       # env validated with Zod at boot (fail fast)
├── auth/                         # ApiKeyGuard + @Public()
├── common/                       # ZodValidationPipe, withTimeout
├── persistence/                  # PrismaService
├── classification/               # Classifier port + HTTP adapter
├── escalation/                   # Notifier port + webhook adapter, privacy-minimal message
├── health/
└── incidents/
    ├── domain/                   # Incident model, state enums, repository port
    ├── http/                     # controller, Zod schemas, presenters (summary vs detail)
    ├── infrastructure/           # Prisma repository
    ├── jobs/                     # BullMQ queues, escalation + classification workers, reconciler
    └── incidents.service.ts      # use cases: submit, classify, fail-safe
prisma/                           # schema + SQL migrations
mocks/                            # dependency-free mock classifier and webhook
test/                             # API tests + fakes/in-memory repository
```

---

## Configuration

| Variable | Default | Description |
| --- | --- | --- |
| `DATABASE_URL` | – | PostgreSQL connection string (read by Prisma) |
| `REDIS_HOST` / `REDIS_PORT` | `localhost` / `6379` | BullMQ backend |
| `CLASSIFIER_URL` | – (required) | Base URL; the service calls `POST {url}/classify` |
| `CLASSIFIER_TIMEOUT_MS` | `3000` | Upper bound on classifier latency inside the request |
| `ESCALATION_WEBHOOK_URL` | – (required) | Full webhook URL |
| `ESCALATION_TIMEOUT_MS` | `5000` | Per-attempt webhook timeout |
| `RECONCILE_INTERVAL_MS` | `30000` | Reconciler interval; `0` disables it |
| `API_KEY` | – | ≥16 chars. **Required when `NODE_ENV=production`**; when unset in development, auth is disabled with a warning |
| `PORT` | `3000` | HTTP port |

The config is validated at startup, and the service won't start if it's misconfigured.

---

## Framework choice: why NestJS and not plain Fastify

I considered two main options: **NestJS** (a structured framework) and **Fastify + Zod** (a lean HTTP framework where you build the structure yourself). I chose NestJS for these reasons:

1. **The architecture is visible.** This assignment is mostly about integrations: a classifier, a webhook, a queue and a database. Nest's dependency injection lets each integration be a *port* (an abstract class) with a swappable *adapter*. With plain Fastify I would have to build that layer myself (a DI container or manual wiring), and a reviewer would have to learn my own conventions before reading the business logic.
2. **Testability comes from the framework.** `Test.createTestingModule()` lets the API tests run the real HTTP pipeline (routing, pipes, guards, serialisation) and replace only the external systems. With Fastify, `inject()` is excellent for HTTP tests, but swapping dependencies needs hand-made factories or plugin decoration.
3. **Background work is a first-class part of the framework.** `@nestjs/bullmq` gives workers (`@Processor`), lifecycle hooks and graceful shutdown that fit the same DI container. This is how escalation stays out of the request path while still being retried and observable. In Fastify the queue, workers and their shutdown would be separate code I'd wire up by hand.
4. **It's familiar to PHP teams.** Nest's modules, providers, guards, pipes and controllers map closely to Symfony's service container and Laravel's service providers, middleware and form requests. For a team that also maintains Laravel/Symfony systems, a Nest codebase is easy to navigate and maintain long-term.
5. **The cross-cutting pieces have clear places.** Auth (global guard), validation (pipe), health checks and config are each in one well-defined place rather than scattered across route handlers.

**What I gave up, and why it's acceptable here**

- *Raw performance.* Fastify is faster than Express-based Nest. Incident submission is a low-volume, I/O-bound workload where the database and the classifier dominate latency, so framework overhead doesn't matter. If it ever did, Nest can run on Fastify via `@nestjs/platform-fastify` without changing the application code.
- *More abstraction ("decorator magic").* I kept it in check: validation uses explicit Zod schemas instead of `class-validator` decorators, so the rules are plain, readable data shared by validation and types. The domain and service code don't depend on HTTP or BullMQ.
- *A bit more boilerplate.* For a service that's meant to be maintained for years by more than one developer, a predictable structure is worth more than a few saved files.

**When I would choose plain Fastify instead:** a small single-purpose service, such as a webhook relay or an edge proxy, where throughput matters and there's little business logic to organise.

---

## Architecture & System Decisions

### 1. Risks & mitigation

**Technical risks**

| Risk | Mitigation in this design | Further hardening (production) |
| --- | --- | --- |
| **Classifier outage or slowness** stalls or loses submissions | Persist first; 3s timeout; accept with `201 PENDING_CLASSIFICATION`; background retries with backoff | Circuit breaker so we stop calling a dead service; alert on queue depth / age of oldest pending incident |
| **Urgent incident never reaches a human** (webhook down, worker crash, classifier down for good) | Escalation retries (8×, exponential); `escalationStatus` visible in the overview; `FAILED` state; **fail-safe manual-triage escalation** when classification is impossible | A second channel (SMS/pager) for `FAILED`; alert when an escalation stays `PENDING` > N seconds; dead-letter dashboard |
| **DB and queue get out of sync** (row committed, enqueue lost) | Reconciler re-enqueues stuck `PENDING_*` incidents; deterministic job ids make that safe | Transactional outbox: write the job in the same DB transaction, relay to the queue |
| **Duplicate incidents / duplicate alerts** (client retries, job redelivery, multiple instances) | `Idempotency-Key` on submit; conditional state transitions; dedup by job id; `Idempotency-Key` sent to the webhook | Receiver-side dedup is part of the integration contract |
| **Misclassification** (a false "Low" on a real emergency) | Out of the API's control, but the classification and timestamps are stored and visible | Clinical safety review of the classifier; let reporters flag "this is urgent" to override; audit trail; monitoring of downgrade rates |
| **Abuse / bad input** | Strict schemas (unknown fields rejected), length limits, 32 KB body limit, UUID validation | Rate limiting per client, WAF |
| **Redis data loss** | AOF persistence enabled; DB is the source of truth and the reconciler rebuilds the queue state | Managed Redis with replication |

**Privacy risks.** Incident descriptions can contain patient health data, which is a *special category* under GDPR/AVG and falls under NEN 7510 in Dutch healthcare.

| Risk | Mitigation in this design | Further hardening |
| --- | --- | --- |
| Health data leaking into chat tools | The escalation message has **only** the incident id, department, location, reporter role and timestamp. No title, description or name. Responders follow the id into the access-controlled system | Signed deep links into the triage UI |
| Over-sharing with the classifier provider | Only the title + description are sent, never the reporter's identity | Data processing agreement (DPA) with EU data residency; pseudonymise or redact names, BSN numbers and dates before sending (NER-based scrubber) |
| Health data in logs | Logs contain incident ids and error messages only, never request bodies | Structured logging with a redaction allow-list; log retention policy |
| Over-broad data in list views | Overview rows omit the description and reporter name | Role-based access (e.g. only the control room sees details) |
| Unauthorised access | API key (constant-time comparison), required in production | OIDC/SSO with the hospital IdP, RBAC, **audit log of who read which incident** (NEN 7513) |
| Data at rest / in transit | – (local demo) | TLS everywhere, encrypted volumes or column-level encryption of `description`, backups encrypted |
| Keeping data forever | – | Retention policy with automatic deletion or anonymisation after N months; data subject request process |

### 2. The batching scenario (50% discount for batches of 100)

**How I would adapt the application.** The design already separates "an incident exists" from "an incident has a classification", and the database is already a durable buffer (`PENDING_CLASSIFICATION`). That makes the change contained:

1. **Stop classifying inline.** `POST /incidents` stores the incident and returns `202 Accepted` with `PENDING_CLASSIFICATION`. The response contract changes, and clients or the UI must handle eventual classification, e.g. by polling `GET /incidents/:id` or receiving a push update.
2. **Add a `BatchClassifier` adapter and a batch worker.** It *claims* up to 100 pending incidents atomically (`SELECT … FOR UPDATE SKIP LOCKED`, setting a `batchId` / `claimedAt`), sends one batch request, and then calls the existing `markClassified` for each item in the result. Escalation stays exactly as it is.
3. **Flush on size *or* time.** Send when 100 are waiting **or** when the oldest one has waited `MAX_WAIT` (e.g. 30–60s). Without the time limit, a quiet night shift might wait hours for incident #100.
4. **Keep a fast lane for possible emergencies.** This is the most important point. Waiting for a batch delays the classification of a cardiac arrest, which is a patient-safety regression made to save money. Options, which can be combined:
   - a cheap, local pre-screen (keyword rules, or the reporter's own "urgent" checkbox) that sends suspected-urgent incidents individually at full price;
   - department-based routing (ER/ICU always go through the fast lane);
   - treat "unclassified for > N minutes" like a classification failure → manual triage.

   The savings stay high because most incidents aren't urgent, and safety isn't traded for cost.

**What could go wrong**

- **Latency for urgent cases.** Covered above. The business has to sign off on the trade-off explicitly.
- **Partial failures.** The provider returns 97 results and 3 errors, or the whole batch fails. Results must be matched **by our own correlation id per item**, never by position. Failed items go back to pending with their own retry count, so one bad item doesn't block 99 good ones.
- **Poison messages.** One item (too long, odd encoding) keeps failing the whole batch → split the batch (bisect), isolate the item and send it to manual triage.
- **Double billing / double processing.** Retrying a timed-out batch that the provider actually processed pays twice. Use a provider-side idempotency key per batch if they offer one, and keep claim tokens so two workers never send the same incident in different batches.
- **Crash between "sent" and "results stored".** Persist the `batchId` before sending, so recovery can ask the provider for the result instead of resending.
- **Discount rules.** Does a batch of 63 (time-limited flush) still get the discount? If not, the time flush costs money, so this needs a cost model per hour of the day.
- **Async provider APIs.** Batch endpoints are often asynchronous (submit → poll or callback hours later). That needs a callback endpoint (authenticated, idempotent) or a poller, plus SLA monitoring.
- **Larger blast radius.** One request now carries the health data of 100 incidents, which matters for the DPA and for data exposure if the request is logged or leaked.
- **Observability.** We need new metrics: batch fill rate, time-to-classification (p95, and separately for the fast lane), cost per incident, and items per state.

### 3. AI-assisted development

> **Note to self: review and personalise this section before submitting.** It describes how this repository was built; adjust it to your own experience and what you changed by hand.

Yes. I used **Claude Code (Claude Opus)** as a pair programmer inside VS Code. The full prompt log is in [PROMPT_LOG.md](PROMPT_LOG.md).

**Where it added real value**

- **Choosing the framework.** It helped compare NestJS and plain Fastify against the assignment criteria (see above). I made the final decision.
- **Scaffolding.** Module layout, Prisma schema and migration, Dockerfile, docker-compose, and dependency-free mock services. This is boilerplate where speed matters more than originality.
- **Spotting edge cases.** It suggested several reliability measures: the gap between the DB write and the enqueue (→ reconciler), the fail-safe manual-triage escalation when classification is impossible, deterministic job ids, and keeping health data out of the Slack message.
- **Test breadth.** The table-driven validation cases and the adapter failure modes (timeouts, non-JSON, unexpected labels).

**How I checked the output**

- **I ran everything.** Type-check (`tsc --noEmit`), the full test suite and the production build. The first test run failed: the timeout detection used `instanceof Error`, which doesn't match the `DOMException` that `AbortSignal.timeout()` produces across Jest's realm boundary. It was fixed to check `error.name`, a real bug that only running the tests exposed. It also used a pipe on `@Headers()`, which NestJS doesn't support, and this was caught and rewritten during review.
- **Architecture.** I checked every external call against the core rule ("escalation must not block") by following the request path line by line. The only Redis call in the request is bounded by a 1s timeout, and a test covers "Redis down → still 201".
- **Security and privacy.** Reviewed by hand: constant-time API-key comparison, strict schemas rejecting unknown fields, body size limit, no request bodies in logs, and tests that assert the reporter's name and description *don't* appear in the classifier request or the webhook payload.
- **Reliability.** Each state transition is conditional and covered by an idempotency test (redelivered jobs, replayed submissions, reclassification).
- **Rejected or changed suggestions.** See [PROMPT_LOG.md](PROMPT_LOG.md).

---

## Known limitations & next steps

- **Integration tests against real Postgres and Redis.** Use Testcontainers to run the Prisma repository and the BullMQ round trip in CI. Today these are verified with the Docker quick start.
- **Transactional outbox** instead of the reconciler, to close the DB/queue gap fully.
- **Authentication.** OIDC + RBAC + read audit log (NEN 7513) instead of a single API key.
- **Observability.** OpenTelemetry traces across request → job → webhook; metrics for queue depth, escalation latency and classification failure rate; alerting on stuck `PENDING` escalations.
- **OpenAPI document** generated from the Zod schemas.
- **Separate worker deployment.** API and workers currently run in one process; splitting them lets them scale and fail independently.
- **Rate limiting** per client.

---

## AI-assisted development

See [Architecture & System Decisions → AI-assisted development](#3-ai-assisted-development) and the full [PROMPT_LOG.md](PROMPT_LOG.md).
