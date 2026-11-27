# AI Prompt Log

Tool: **Claude Code** (model: Claude Opus) in the VS Code extension.
This log covers the prompts I used and what I accepted, changed or rejected. *(Keep adding to it as you continue working.)*

---

## Session 1: framework choice

**Prompt (summarised):** I pasted the full assignment text and asked: *"Based on this documentation, can you suggest a TypeScript framework to use first?"*

**Suggestion:** NestJS, with Fastify + Zod as the leaner alternative. Proposed stack: Prisma/Postgres, BullMQ/Redis for async escalation, Zod validation, Jest + Supertest, Docker Compose with mock services.

**Decision:** Accepted NestJS. My reasoning is in README → *Framework choice*: DI-based ports/adapters for the external integrations, built-in testing module, first-class queue workers, and its similarity to Laravel/Symfony.

---

## Session 2: scaffold and implementation

**Prompt:** *"Yes, and also add this information into the README, including why I used Nest instead of Fastify."* (i.e. scaffold the project: module layout, Docker Compose, mock classifier/webhook, test harness, README.)

**Accepted**

- Ports & adapters: `Classifier`, `Notifier`, `IncidentRepository`, `IncidentJobs` as abstract classes that also act as DI tokens.
- Persist-first flow: classify inline with a timeout, and on failure accept with `PENDING_CLASSIFICATION` and retry in the background.
- Escalation via BullMQ only; the request path does just a bounded (1s) enqueue. *(Revised in session 3.)*
- Fail-safe: when classification fails for good → escalate for manual triage.
- Reconciler for the DB/queue consistency gap, made safe by deterministic job ids.
- Privacy-minimal escalation payload (no description, title or name); summary vs. detail presenters.
- `Idempotency-Key` support on submission.

**Changed or rejected**

- *`class-validator` DTOs → Zod schemas.* Rules as plain data, shared by validation and types, less decorator magic.
- *`@nestjs/config` → a small Zod-validated config provider.* One fewer dependency, and fails fast with readable errors.
- *Pipe on `@Headers()`.* The first version used `@Headers('idempotency-key', pipe)`. NestJS doesn't support pipes there, so it was rewritten to validate explicitly in the controller.
- *Timeout detection with `instanceof Error`.* The tests caught that the `DOMException` from `AbortSignal.timeout()` doesn't pass `instanceof Error` across Jest's realm boundary. Changed to check `error.name === 'TimeoutError'`.
- *Migration written with PowerShell `Out-File`* added a UTF-8 BOM that could break Postgres. Regenerated without the BOM.
- *Swagger/OpenAPI* left out of scope for now. *(Added in session 3.)*
- *Full async classification (`202` for every request)* rejected for the base case: users get the urgency immediately when the classifier is healthy. It's discussed as the right model for the batching scenario.

**Verification:** `tsc --noEmit`, `npm test` (67 tests passing), `npm run build`, and the mock servers smoke-tested with curl.

---

## Session 3: autonomous review against the assignment

**Prompt (summarised):** I pasted the assignment again and asked: *"Can you check this code and make some changes based on this."* Then: *"You have 6 hours before I wake up, do your magic."* Agreed ground rules: work on a branch (`review/assignment-fixes`), one commit per change, push the branch (never `main`), run everything before committing, and write a morning report.

**Approach:** first run the full Docker stack and exercise every requirement by hand (curl), then fix findings in priority order: requirement violations, correctness bugs, test gaps, then hardening.

**Findings from running the real stack → fixes (accepted)**

| Finding | Change |
| --- | --- |
| The request still *awaited* the Redis enqueue (bounded at 1 s), which conflicts with "must not block or **delay** the response". | Fire-and-forget hand-off after the DB commit (the DB row is the outbox; the reconciler recovers lost jobs). New test: a queue that never responds still gives a 201 in < 500 ms. |
| Unclassified incidents showed `escalationStatus: NOT_REQUIRED`, which is wrong and unsafe in a healthcare overview. | New state `AWAITING_CLASSIFICATION`, with two migrations, because Postgres can't use a new enum value in the transaction that adds it. Checked with `prisma migrate diff --exit-code`. |
| Docker logs showed the reconciler "re-enqueuing" incidents that were only in backoff. The underlying bug: BullMQ silently ignores `add()` for an existing *finished* job id, so a stuck incident could never be recovered. | Enqueue inspects the existing job: active → leave it, finished → replace it. The reconciler counts only real re-schedules. |
| The assignment says the classifier answers with "one of these values"; a bare `Urgent` body was treated as a failure. | Accept `{"urgency":…}`, `"Urgent"` and `Urgent`; still reject anything else. |
| Error shapes were inconsistent (413 had no `error` field); malformed JSON echoed parser internals; `text/plain` gave a confusing 400. | One error shape everywhere, 415 for non-JSON, generic 500s, and a shared `configureHttp()` so the tests run the production HTTP pipeline. |
| Persistence and the queue were only tested with in-memory fakes. | Testcontainers integration tests against real PostgreSQL and Redis, including the full application with real workers. |
| `DATABASE_URL` wasn't part of the boot-time config check. | Validated at boot. |

**Hardening added (accepted)**

- GitHub Actions CI: typecheck, format check, unit/API tests, integration tests, and a Docker Compose smoke test (`scripts/smoke.mjs`, i.e. the README walkthrough automated).
- `GET /incidents/summary`: counts plus an `attention` block (failed and overdue escalations).
- Rate limiting before authentication (throttles API-key guessing); health endpoints exempt.
- OpenAPI contract + Swagger UI generated from the Zod schemas, with a contract test that validates real responses against it.
- `X-Request-Id` correlation, access logs without bodies, JSON logs in production.
- `PROCESS_ROLE=api|worker|all`: API and workers as separate, independently scalable containers.
- `POST /incidents/:id/escalation/retry`: operators can re-send a `FAILED` escalation; only `FAILED` qualifies (409 otherwise), so it can't cause duplicate alerts.
- `.gitattributes` (LF) + Prettier formatting in a separate, behaviour-free commit.

**Changed or rejected during the session**

- *Testcontainers 12* requires Node ≥ 22.22 (crashed in global setup on 22.13). Pinned to 11.x rather than requiring evaluators to upgrade Node.
- *Smoke-test title "Smoke test incident"* was classified URGENT by the mock (it treats "smoke" as a fire indicator, correctly). The test was wrong, not the API, so the title was changed.
- *Nest maps body-parser `SyntaxError`s to a 400 before exception filters run*, so a filter alone couldn't hide parser messages. Added an Express error handler directly after the JSON parser.
- *Separate worker deployment* was rejected as "next steps" in session 2. Implemented after all, because Nest dynamic modules made it small (`AppModule.forRole`) and it directly answers the scalability criterion.
- *Not done on purpose:* OIDC/RBAC (needs a real identity provider), a dedicated outbox table (the DB state + reconciler already covers it for this scope), OpenTelemetry. Listed under next steps.

**Verification (per commit):** typecheck, format check, `npm test` (97), `npm run test:integration` (21, real PostgreSQL + Redis), production build, `docker compose up --build --wait` + `npm run smoke` (10/10). Plus targeted checks on the real stack: the fail-safe path end to end; a mutation check on the queue fix (tests fail without it); 120 wrong-key requests → 401 then 429; `--scale worker=3` with 20 concurrent urgent incidents → exactly 20 deliveries.
