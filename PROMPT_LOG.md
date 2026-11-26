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
- Escalation via BullMQ only; the request path does just a bounded (1s) enqueue.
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
- *Swagger/OpenAPI* left out of scope for now (listed under next steps).
- *Full async classification (`202` for every request)* rejected for the base case: users get the urgency immediately when the classifier is healthy. It's discussed as the right model for the batching scenario.

**Verification:** `tsc --noEmit`, `npm test` (67 tests passing), `npm run build`, and the mock servers smoke-tested with curl. *(Add: `docker compose up --build` and the curl walkthrough in the README once you've run it.)*
