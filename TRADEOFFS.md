# Trade-offs

Every design choice in this service gave something up. This document lists what was chosen, what it costs, why that cost is acceptable for this assignment, and when I would decide differently.

The decisions themselves are described in the [README](README.md#main-design-decisions). The assignment's three questions are answered in [README → Architecture & System Decisions](README.md#architecture--system-decisions).

---

## Contents

1. [Framework: NestJS instead of plain Fastify](#1-framework-nestjs-instead-of-plain-fastify)
2. [Request flow and reliability](#2-request-flow-and-reliability)
3. [Safety and privacy](#3-safety-and-privacy)
4. [Infrastructure and operations](#4-infrastructure-and-operations)
5. [Code and tooling](#5-code-and-tooling)
6. [Summary table](#6-summary-table)

---

## 1. Framework: NestJS instead of plain Fastify

Why I chose NestJS is in the [README](README.md#framework-choice-why-nestjs-and-not-plain-fastify). Here is what I gave up, and why that's acceptable:

- **Raw performance.** Fastify is faster than Express-based Nest. Incident submission is low-volume, I/O-bound work where the database and the classifier dominate latency, so framework overhead doesn't matter. If it ever did, Nest can run on Fastify via `@nestjs/platform-fastify` without changing the application code.
- **More abstraction ("decorator magic").** I kept it in check: validation uses explicit Zod schemas instead of `class-validator` decorators, so the rules are plain, readable data shared by validation, types and the OpenAPI document. The domain and service code don't depend on HTTP or BullMQ.
- **Framework quirks you need to know.** Two showed up in this project: `@Headers()` doesn't accept pipes, and Nest turns body-parser `SyntaxError`s into a 400 that echoes the parser's message before exception filters see them. Both are handled explicitly and covered by tests.
- **A bit more boilerplate.** For a service that's meant to be maintained for years by more than one developer, a predictable structure is worth more than a few saved files.

**When I would choose plain Fastify instead:** a small, single-purpose service such as a webhook relay or an edge proxy, where throughput matters and there's little business logic to organise.

---

## 2. Request flow and reliability

### Inline classification (with a 3 s timeout) instead of always-async `202 Accepted`

| | |
| --- | --- |
| **Gain** | The reporter usually sees the urgency immediately. The happy path needs no polling. |
| **Cost** | A slow classifier adds up to 3 s to the response. Two response shapes are possible (`CLASSIFIED` or `PENDING_CLASSIFICATION`), so clients must handle both. The request holds a connection while it waits for a third party. |
| **Why acceptable** | Submissions are low-volume; 3 s is the upper bound, not the norm; and the incident is stored *before* the call, so nothing is lost on timeout. |
| **When I'd change it** | Under batching (see README §2), or if the classifier's p95 latency grows. Then always return `202` and classify in the worker. |

### Fire-and-forget hand-off to Redis instead of awaiting the enqueue

| | |
| --- | --- |
| **Gain** | The response never waits for Redis, which strictly meets "must not block **or delay**". |
| **Cost** | The API can't tell the client whether the job was queued. If the hand-off fails, the escalation waits for the reconciler (up to ~30 s) instead of starting at once. |
| **Why acceptable** | The database row (`escalationStatus = PENDING`) is the source of truth, so a lost hand-off is recovered, not lost. A delay of seconds in a rare failure case beats delaying every request. |
| **When I'd change it** | If 30 s worst-case recovery is too slow: use a dedicated outbox table with a relay that polls every second, or shorten the reconciler interval. |

### Database state + reconciler instead of a dedicated transactional outbox table

| | |
| --- | --- |
| **Gain** | No extra table, relay process or cleanup job. The incident's own status columns already say what still needs doing. |
| **Cost** | Recovery is periodic (every 30 s), so latency after a lost job is up to 30 s. The reconciler scans the incidents table, which needs an index as data grows. Each new kind of background work needs its own "stuck" query. |
| **Why acceptable** | There are only two kinds of background work (classify, escalate), both visible in the incident's state. |
| **When I'd change it** | When more side effects are added (emails, audit exports, integrations): a generic outbox scales better than one stuck-query per feature. |

### BullMQ on Redis instead of a Postgres-only queue (e.g. pg-boss) or a managed broker

| | |
| --- | --- |
| **Gain** | Mature retries, exponential backoff, concurrency and job inspection out of the box, with first-class NestJS support. |
| **Cost** | One more stateful component to run, secure and monitor. Two stores that can disagree (handled by the reconciler). A BullMQ subtlety had to be worked around: it silently ignores `add()` for a job id that still exists as a finished job. |
| **Why acceptable** | Redis is cheap and common, AOF persistence is on, and the database stays the source of truth, so Redis can be rebuilt. |
| **When I'd change it** | To drop a component: a Postgres-backed queue (one store, transactional enqueue). For cloud-native hosting: a managed queue (SQS, Service Bus). |

### At-least-once webhook delivery instead of exactly-once

| | |
| --- | --- |
| **Gain** | An urgent alert is never silently dropped: a timeout is retried even if the receiver may already have got it. |
| **Cost** | A receiver can, rarely, get the same alert twice. |
| **Why acceptable** | A duplicate alert is far cheaper than a missing one in healthcare. Every delivery carries an `idempotency-key: incident-<id>` header, so receivers can deduplicate. Exactly-once across a network isn't achievable without the receiver's cooperation anyway. |
| **When I'd change it** | Never fully. With a known receiver, agree on deduplication by key as part of the integration contract. |

### Conditional updates instead of locks or transactions across steps

| | |
| --- | --- |
| **Gain** | Every transition is `UPDATE … WHERE <expected state>`: safe under racing workers and redelivered jobs, with no long-held locks. |
| **Cost** | Each transition must spell out its expected prior state, and a "lost" race returns *no change* instead of an error, which the code has to handle explicitly. |
| **Why acceptable** | The state machine is small (see the README's state model), and the in-memory repository mirrors the same semantics in tests. |

### Idempotency-Key is optional

| | |
| --- | --- |
| **Gain** | Simple clients (or `curl`) can submit without generating keys. |
| **Cost** | A client that retries *without* a key after a network error can create a duplicate incident. |
| **Why acceptable** | It keeps the API easy to try. Clients that retry automatically (tablets, mobile apps) are documented to send a key. |
| **When I'd change it** | In production with known clients: require it on `POST /incidents`. |

---

## 3. Safety and privacy

### Fail-safe: escalate when classification is impossible

| | |
| --- | --- |
| **Gain** | An incident we can't classify is never silently treated as "not urgent"; a human looks at it. |
| **Cost** | A long classifier outage escalates *every* incident submitted during it, risking alert fatigue in the control room. |
| **Why acceptable** | Over-alerting is visible and recoverable; under-alerting on a real emergency is not. Escalations carry reason `MANUAL_TRIAGE_REQUIRED`, so receivers can tell them apart from confirmed urgent cases. |
| **When I'd change it** | If outages are frequent: group manual-triage alerts into one digest per N minutes, and add a circuit breaker so the outage is reported once instead of per incident. |

### Privacy-minimal escalation message

| | |
| --- | --- |
| **Gain** | No health data (title, description, reporter name) ever reaches Slack/Teams, which keeps the chat tool out of GDPR special-category and NEN 7510 scope. |
| **Cost** | Responders must open the incident in the access-controlled system to see *what* happened, which costs an extra step in an emergency. |
| **Why acceptable** | Department, location and timestamp are enough to start moving; details are one click away. Chat tools are a common source of health-data leaks. |
| **When I'd change it** | If the receiver is itself an access-controlled clinical system (e.g. a control-room console under a DPA), richer payloads are fine. |

### Strict input validation (unknown fields rejected)

| | |
| --- | --- |
| **Gain** | No silent data loss from typos (`descripton`), and no unexpected data stored. |
| **Cost** | Clients can't send new fields before the API supports them; forward compatibility needs coordinated releases. |
| **Why acceptable** | For health data, "we didn't store what you sent" must be an explicit error, not a silent drop. |

### Classifier answers: strict, with no guessing

| | |
| --- | --- |
| **Gain** | Anything that isn't clearly `Urgent`/`Normal`/`Low` (in a few accepted formats) is treated as a failure and retried, so an HTML error page can never become a classification. |
| **Cost** | A provider that changes its response format causes classification failures (and manual-triage escalations) until the adapter is updated. |
| **Why acceptable** | A wrong urgency is worse than a retry, and the failure is loud, not silent. |

---

## 4. Infrastructure and operations

### Single API key instead of OIDC/SSO with roles

| | |
| --- | --- |
| **Gain** | Trivial to run locally and in an evaluation; constant-time comparison; required in production. |
| **Cost** | No per-user identity, so no per-user audit trail ("who read which incident", NEN 7513) and no role-based access. A leaked key gives full access. |
| **Why acceptable** | Integrating a real identity provider is out of scope for the assignment. It's the first item under next steps. |

### In-memory rate limiting

| | |
| --- | --- |
| **Gain** | No extra dependency; correct for one API instance. |
| **Cost** | With N API instances, the effective limit becomes N × the limit, and counters reset on restart. Behind a proxy, all clients would share one IP unless `trust proxy` is configured. |
| **Why acceptable** | The demo runs one API instance. The fix is configuration (a Redis store), not a redesign. |

### API and worker as separate processes from one image

| | |
| --- | --- |
| **Gain** | A webhook backlog never competes with request handling; workers scale independently (tested with 3). |
| **Cost** | Two deployments to run and monitor; a worker crash isn't visible from the API's health check. |
| **Why acceptable** | `PROCESS_ROLE=all` still runs everything in one process for local development and tests. |

### Migrations run on API start-up

| | |
| --- | --- |
| **Gain** | `docker compose up` works with no extra steps. |
| **Cost** | Several API instances starting at once race to migrate (Prisma uses an advisory lock, but start-up becomes slower and coupled to schema changes). Not suitable for zero-downtime deploys. |
| **Why acceptable** | Simple for evaluation. In production, migrations become a separate release step. |

### Public `/docs` (Swagger UI)

| | |
| --- | --- |
| **Gain** | Reviewers and integrators can explore the API without a key. |
| **Cost** | It shows the API's surface to anyone who can reach it. |
| **Why acceptable** | It reveals no data, and the API is meant for internal networks. In production I'd disable it or put it behind auth. |

---

## 5. Code and tooling

### Zod instead of `class-validator` DTOs

- **Gain:** one schema drives validation, TypeScript types and the OpenAPI document; the rules are plain, readable data.
- **Cost:** it's not the NestJS default, so a custom pipe is needed and Nest developers expect decorators. Generating OpenAPI needs `zod-to-openapi` instead of `@nestjs/swagger` decorators.

### A small Zod config loader instead of `@nestjs/config`

- **Gain:** one fewer dependency; fails fast at boot with readable errors; typed config.
- **Cost:** no `.env` file loading or per-environment config files built in; environment variables must be provided by Docker or the shell.

### Prisma instead of a query builder or raw SQL

- **Gain:** typed queries, a readable schema, and generated migrations.
- **Cost:** a generated client and engine binary (extra build step, `openssl` in the image), and less control over complex SQL. Batching's `SELECT … FOR UPDATE SKIP LOCKED` would need a raw query.

### Real-infrastructure integration tests (Testcontainers)

- **Gain:** persistence and queue behaviour (unique constraints, conditional updates, BullMQ job replacement) are tested against the real thing; this is what caught the BullMQ bug.
- **Cost:** they need Docker and take longer (seconds instead of milliseconds), so they run as a separate suite. Testcontainers is pinned to 11.x because 12.x requires Node ≥ 22.22.

### Ports and adapters (abstract classes as DI tokens)

- **Gain:** the classifier, webhook, repository and queue can be swapped (tests use in-memory fakes; Teams or a batch classifier means one new adapter).
- **Cost:** more files and one level of indirection for a service of this size; the in-memory repository has to mirror Prisma's semantics, which is a second implementation to keep in sync.

---

## 6. Summary table

| Decision | Main gain | Main cost |
| --- | --- | --- |
| NestJS over Fastify | Structure, DI, testability, queue workers | Some speed and more abstraction |
| Inline classification (3 s timeout) | Immediate urgency for the reporter | Up to 3 s extra latency when the classifier is slow |
| Fire-and-forget enqueue | Response is never delayed by Redis | Lost hand-off waits up to 30 s for the reconciler |
| DB state + reconciler (no outbox table) | Fewer moving parts | Periodic recovery; one stuck-query per job type |
| BullMQ + Redis | Mature retries and backoff | An extra stateful component |
| At-least-once delivery | Urgent alerts are never dropped | Rare duplicates (deduplicated by idempotency key) |
| Fail-safe manual triage | Unknown urgency always reaches a human | Alert fatigue during long outages |
| Privacy-minimal webhook | No health data in chat tools | Responders need an extra click for details |
| Single API key | Simple to run and evaluate | No per-user identity or audit trail |
| In-memory rate limit | No extra dependency | Not shared across API instances |
| Separate API and worker | Independent scaling and isolation | Two deployments to operate |
| Migrations on start-up | One-command setup | Not suitable for zero-downtime, multi-instance deploys |
