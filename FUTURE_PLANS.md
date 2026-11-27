# Future plans

What I would do next with more time, in priority order. The order follows one rule: **first make sure no urgent incident can be missed, then protect patient data, then make the service easier to run and extend.**

Sizes are rough: **S** is about a day, **M** a few days, **L** a week or more.

---

## 1. Make sure no urgent incident is missed

| Plan | Why | Size |
| --- | --- | --- |
| **Acknowledgement of escalations.** A responder marks an escalation as "seen" (link in the message → `POST /incidents/:id/escalation/ack`). If nobody acknowledges within N minutes, escalate again to a second channel. | Today "SENT" means the webhook accepted the message, not that a human saw it. In healthcare, the second is what matters. | M |
| **Second escalation channel** (SMS or pager) for escalations that end as `FAILED` or stay unacknowledged. | One webhook is a single point of failure. | M |
| **Alerting on the `attention` block** of `/incidents/summary` (failed or overdue escalations, failed classifications). | The data is already there; nobody is paged on it yet. | S |
| **Manual classification by an operator** for `CLASSIFICATION_FAILED` incidents (`PATCH /incidents/:id/urgency`, with who and why recorded). | Closes the loop on the fail-safe: a human decides, and the decision is stored. | S |
| **Reporter "this is urgent" override.** The reporter can flag an incident as urgent; it is escalated straight away, whatever the classifier says. | Protects against a false "Low" from the classifier on a real emergency. | S |
| **Circuit breaker for the classifier.** After repeated failures, stop calling it for a short time and go straight to the background retry path. | Saves the 3 s timeout on every request during an outage. | S |

## 2. Protect patient data (GDPR / NEN 7510 / NEN 7513)

| Plan | Why | Size |
| --- | --- | --- |
| **OIDC/SSO with the hospital identity provider + role-based access** (reporter, control room, admin). | Replaces the single shared API key; each request has a real user. | L |
| **Read audit log**: who viewed which incident and when. | Required by NEN 7513 for access to health data. | M |
| **Encryption at rest** for the `description` column, plus TLS between all services. | Limits the damage of a leaked database dump or backup. | M |
| **Redaction before classification**: strip names, BSN numbers and dates before the text goes to the external classifier. | Sends the provider only what it needs. | M |
| **Retention policy**: delete or anonymise incidents after the agreed period. | Data minimisation; GDPR storage limitation. | S |

## 3. Observability

| Plan | Why | Size |
| --- | --- | --- |
| **OpenTelemetry tracing** across request → job → classifier/webhook, carrying the request id into the job data. | Today a request id ends at the queue; one trace per incident makes incidents easy to debug. | M |
| **Metrics**: queue depth, time to classification, time to escalation (p50/p95), classification failure rate, webhook error rate. | Turns "is it healthy?" into numbers that can be alerted on. | M |
| **Dashboards** for the control room and for engineering. | Different audiences need different views. | S |

## 4. Batching (the scenario from the assignment)

The design is described in the README (Architecture & System Decisions §2). Implementation steps:

1. A `BatchClassifier` adapter behind the existing `Classifier` port.
2. A batch worker that claims up to 100 pending incidents with `SELECT … FOR UPDATE SKIP LOCKED` and flushes on size **or** time (e.g. 60 s).
3. A fast lane: suspected-urgent incidents (keyword pre-screen, ER/ICU departments, reporter override) are still classified one by one.
4. Per-item correlation ids, partial-failure handling, and a cost dashboard (batch fill rate, cost per incident).

Size: **L**. It should be done behind a feature flag and rolled out per department.

## 5. Scale and operations

| Plan | Why | Size |
| --- | --- | --- |
| **Migrations as a separate release step** instead of on API start-up. | Needed for zero-downtime deploys with several API instances. | S |
| **Shared rate-limit store (Redis) + `trust proxy`.** | Correct limits with more than one API instance behind a load balancer. | S |
| **Autoscale workers on queue depth** (e.g. KEDA on Kubernetes). | Absorbs bursts without over-provisioning. | M |
| **Dedicated outbox table**, if the reconciler's 30 s recovery window turns out to be too long. | Faster, more general recovery as more background jobs are added. | M |
| **Kubernetes manifests / Helm chart** with liveness and readiness probes (the endpoints already exist). | From Docker Compose to a real deployment. | M |

## 6. Product and developer experience

| Plan | Why | Size |
| --- | --- | --- |
| **Live updates for clients** (Server-Sent Events or WebSocket) when an incident is classified or escalated. | Clients don't have to poll for `PENDING_CLASSIFICATION` incidents. | M |
| **Search and better filters** (date range, location, free text for authorised roles). | The overview grows quickly in a real hospital. | M |
| **Attachments** (photos of equipment, documents), stored outside the database with virus scanning. | Common request for incident reports. | L |
| **Load test** (k6) for submission and escalation throughput, run in CI before releases. | Proves the latency claims under load, not just in tests. | S |
| **Contract tests with the real classifier provider** (e.g. Pact) once its API is known. | Catches a provider format change before production does. | S |

---

## What I would *not* add

- **Microservices.** One codebase with an API role and a worker role already gives independent scaling. Splitting it further would add network calls and deployments without solving a real problem at this size.
- **An event-streaming platform (Kafka).** The volume of incidents doesn't need it; PostgreSQL + Redis cover durability and background work.
- **Machine learning in this service.** Classification belongs to the external service; this service's job is to make its result safe and reliable.
