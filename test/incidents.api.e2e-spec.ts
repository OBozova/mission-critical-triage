import { INestApplication } from '@nestjs/common';
import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { configureHttp } from '../src/app.setup';
import { Classifier } from '../src/classification/classifier';
import { IncidentRepository } from '../src/incidents/domain/incident.repository';
import { IncidentsController } from '../src/incidents/http/incidents.controller';
import { IncidentsService } from '../src/incidents/incidents.service';
import { IncidentJobs } from '../src/incidents/jobs/incident-jobs';
import { FakeClassifier, FakeIncidentJobs, validIncidentPayload } from './support/fakes';
import { InMemoryIncidentRepository } from './support/in-memory-incident.repository';

/**
 * API-level tests: real HTTP stack (routing, validation, status codes, serialisation) and real
 * service logic, with the external systems (DB, classifier, queue) replaced at their ports.
 */
describe('Incidents API', () => {
  let app: INestApplication;
  let repository: InMemoryIncidentRepository;
  let classifier: FakeClassifier;
  let jobs: FakeIncidentJobs;

  beforeEach(async () => {
    repository = new InMemoryIncidentRepository();
    classifier = new FakeClassifier();
    jobs = new FakeIncidentJobs();

    const moduleRef = await Test.createTestingModule({
      controllers: [IncidentsController],
      providers: [
        IncidentsService,
        { provide: IncidentRepository, useValue: repository },
        { provide: Classifier, useValue: classifier },
        { provide: IncidentJobs, useValue: jobs },
      ],
    }).compile();

    app = configureHttp(moduleRef.createNestApplication<NestExpressApplication>({ logger: false }));
    await app.init();
  });

  afterEach(async () => {
    await app.close();
  });

  const http = () => request(app.getHttpServer());

  describe('POST /incidents', () => {
    it('stores and classifies an incident, returning 201 with a Location header', async () => {
      classifier.willReturn('NORMAL');

      const res = await http().post('/incidents').send(validIncidentPayload()).expect(201);

      expect(res.headers.location).toBe(`/incidents/${res.body.id}`);
      expect(res.body).toMatchObject({
        status: 'CLASSIFIED',
        urgency: 'NORMAL',
        escalationStatus: 'NOT_REQUIRED',
        reporter: { id: 'EMP-10423', role: 'NURSE' },
        department: 'Emergency Department',
      });
      expect(jobs.escalations).toEqual([]);
      expect(await repository.findById(res.body.id)).toMatchObject({ status: 'CLASSIFIED' });
    });

    it('sends only the incident text to the classifier, never the reporter identity', async () => {
      await http().post('/incidents').send(validIncidentPayload()).expect(201);

      expect(classifier.calls).toEqual([
        {
          title: 'Defibrillator failed self-test',
          description: expect.stringContaining('battery error'),
        },
      ]);
      expect(JSON.stringify(classifier.calls)).not.toContain('Sanne');
    });

    it('schedules escalation for URGENT incidents without performing it in the request', async () => {
      classifier.willReturn('URGENT');

      const res = await http().post('/incidents').send(validIncidentPayload()).expect(201);

      expect(res.body).toMatchObject({ urgency: 'URGENT', escalationStatus: 'PENDING' });
      expect(jobs.escalations).toEqual([res.body.id]);
    });

    it('still returns 201 when the queue rejects the job (reconciler picks it up later)', async () => {
      classifier.willReturn('URGENT');
      jobs.failWith(new Error('Redis connection refused'));

      const res = await http().post('/incidents').send(validIncidentPayload()).expect(201);

      expect(res.body).toMatchObject({ urgency: 'URGENT', escalationStatus: 'PENDING' });
    });

    it('never waits for the escalation queue, even when it does not respond at all', async () => {
      classifier.willReturn('URGENT');
      jobs.hang(); // enqueue never resolves: a fully stalled Redis

      const started = Date.now();
      const res = await http().post('/incidents').send(validIncidentPayload()).expect(201);

      expect(Date.now() - started).toBeLessThan(500);
      expect(res.body).toMatchObject({ urgency: 'URGENT', escalationStatus: 'PENDING' });
      expect(jobs.escalations).toEqual([res.body.id]); // escalation was handed off, not awaited
    });

    it('accepts the incident and retries classification in the background when the classifier fails', async () => {
      classifier.willFail();

      const res = await http().post('/incidents').send(validIncidentPayload()).expect(201);

      // Escalation need is unknown until classified; it must not be reported as NOT_REQUIRED.
      expect(res.body).toMatchObject({
        status: 'PENDING_CLASSIFICATION',
        urgency: null,
        escalationStatus: 'AWAITING_CLASSIFICATION',
      });
      expect(jobs.classificationRetries).toEqual([res.body.id]);
    });

    it('returns the original incident with 200 when an Idempotency-Key is replayed', async () => {
      const first = await http()
        .post('/incidents')
        .set('Idempotency-Key', 'device-42-submission-0001')
        .send(validIncidentPayload())
        .expect(201);
      const replay = await http()
        .post('/incidents')
        .set('Idempotency-Key', 'device-42-submission-0001')
        .send(validIncidentPayload())
        .expect(200);

      expect(replay.body.id).toBe(first.body.id);
      expect(classifier.calls).toHaveLength(1);
    });

    it('rejects a malformed Idempotency-Key', async () => {
      const res = await http()
        .post('/incidents')
        .set('Idempotency-Key', 'bad key!')
        .send(validIncidentPayload())
        .expect(400);
      expect(res.body.message).toBe('Validation failed');
    });

    it.each([
      ['missing reporter', { reporter: undefined }, 'reporter'],
      [
        'unknown reporter role',
        { reporter: { id: 'EMP-1', name: 'Jan Jansen', role: 'JANITOR' } },
        'reporter.role',
      ],
      [
        'invalid reporter id',
        { reporter: { id: 'x', name: 'Jan Jansen', role: 'NURSE' } },
        'reporter.id',
      ],
      ['too-short description', { description: 'help' }, 'description'],
      ['whitespace-only title', { title: '        ' }, 'title'],
      ['description over 5000 chars', { description: 'a'.repeat(5_001) }, 'description'],
      ['non-ISO occurredAt', { occurredAt: 'yesterday' }, 'occurredAt'],
      ['occurredAt in the future', { occurredAt: '2999-01-01T00:00:00Z' }, 'occurredAt'],
      ['unknown field', { patientBsn: '123456789' }, '(root)'],
    ])('returns 400 with field details for %s', async (_case, override, field) => {
      const res = await http().post('/incidents').send(validIncidentPayload(override)).expect(400);

      expect(res.body).toMatchObject({ statusCode: 400, message: 'Validation failed' });
      expect(res.body.details).toEqual(
        expect.arrayContaining([expect.objectContaining({ field })]),
      );
      expect(classifier.calls).toHaveLength(0);
    });

    it('returns 400 for a non-object body', async () => {
      await http()
        .post('/incidents')
        .set('content-type', 'application/json')
        .send('[]')
        .expect(400);
    });

    it('returns 400 with a generic message for malformed JSON (no parser internals)', async () => {
      const res = await http()
        .post('/incidents')
        .set('content-type', 'application/json')
        .send('{"reporter":')
        .expect(400);

      expect(res.body).toEqual({
        statusCode: 400,
        error: 'Bad Request',
        message: 'Request body is not valid JSON',
      });
    });

    it('returns 413 for bodies over 32 KB', async () => {
      const res = await http()
        .post('/incidents')
        .send(validIncidentPayload({ description: 'x'.repeat(40_000) }))
        .expect(413);

      expect(res.body).toEqual({
        statusCode: 413,
        error: 'Payload Too Large',
        message: 'Request body is too large',
      });
    });

    it.each([
      ['text/plain', 'hello'],
      ['application/x-www-form-urlencoded', 'title=hello'],
      ['application/xml', '<incident/>'],
    ])('returns 415 for Content-Type %s', async (contentType, body) => {
      const res = await http()
        .post('/incidents')
        .set('content-type', contentType)
        .send(body)
        .expect(415);

      expect(res.body).toEqual({
        statusCode: 415,
        error: 'Unsupported Media Type',
        message: 'Content-Type must be application/json',
      });
    });

    it('returns a generic 500 without leaking internals when something unexpected fails', async () => {
      jest
        .spyOn(repository, 'create')
        .mockRejectedValueOnce(new Error('connect ECONNREFUSED 10.0.0.5:5432'));

      const res = await http().post('/incidents').send(validIncidentPayload()).expect(500);

      expect(res.body).toEqual({
        statusCode: 500,
        error: 'Internal Server Error',
        message: 'An unexpected error occurred',
      });
    });

    it('trims whitespace in text fields', async () => {
      const res = await http()
        .post('/incidents')
        .send(validIncidentPayload({ department: '  Radiology  ' }))
        .expect(201);
      expect(res.body.department).toBe('Radiology');
    });
  });

  describe('GET /incidents', () => {
    async function seed(urgency: 'URGENT' | 'NORMAL' | 'LOW', department = 'ICU') {
      classifier.willReturn(urgency);
      await http().post('/incidents').send(validIncidentPayload({ department })).expect(201);
    }

    it('lists incidents newest first, without free text or reporter names', async () => {
      await seed('LOW');
      await seed('URGENT');

      const res = await http().get('/incidents').expect(200);

      expect(res.body.meta).toEqual({ page: 1, pageSize: 20, total: 2, totalPages: 1 });
      expect(res.body.data.map((i: { urgency: string }) => i.urgency)).toEqual(['URGENT', 'LOW']);
      expect(res.body.data[0]).not.toHaveProperty('description');
      expect(res.body.data[0]).not.toHaveProperty('reporter');
      expect(res.body.data[0]).toMatchObject({ status: 'CLASSIFIED', escalationStatus: 'PENDING' });
    });

    it('filters by urgency, status and department, and paginates', async () => {
      await seed('URGENT', 'ICU');
      await seed('URGENT', 'Cardiology');
      await seed('NORMAL', 'ICU');

      const urgent = await http().get('/incidents?urgency=URGENT').expect(200);
      expect(urgent.body.meta.total).toBe(2);

      const icuUrgent = await http()
        .get('/incidents?urgency=URGENT&department=ICU&status=CLASSIFIED')
        .expect(200);
      expect(icuUrgent.body.meta.total).toBe(1);

      const page2 = await http().get('/incidents?pageSize=2&page=2').expect(200);
      expect(page2.body.data).toHaveLength(1);
      expect(page2.body.meta).toMatchObject({ total: 3, totalPages: 2 });
    });

    it.each([['urgency=CRITICAL'], ['pageSize=1000'], ['page=0'], ['sort=asc']])(
      'returns 400 for invalid query %s',
      async (query) => {
        await http().get(`/incidents?${query}`).expect(400);
      },
    );
  });

  describe('request correlation', () => {
    it('returns a generated X-Request-Id on every response, including errors', async () => {
      const ok = await http().get('/incidents').expect(200);
      const tooLarge = await http()
        .post('/incidents')
        .send(validIncidentPayload({ description: 'x'.repeat(40_000) }))
        .expect(413);

      expect(ok.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
      expect(tooLarge.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
      expect(ok.headers['x-request-id']).not.toBe(tooLarge.headers['x-request-id']);
    });

    it('propagates a well-formed incoming X-Request-Id and replaces a malformed one', async () => {
      const kept = await http()
        .get('/incidents')
        .set('X-Request-Id', 'gateway-abc.123')
        .expect(200);
      expect(kept.headers['x-request-id']).toBe('gateway-abc.123');

      const replaced = await http()
        .get('/incidents')
        .set('X-Request-Id', 'bad id with spaces')
        .expect(200);
      expect(replaced.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
    });
  });

  describe('POST /incidents/:id/escalation/retry', () => {
    async function urgentIncident() {
      classifier.willReturn('URGENT');
      const res = await http().post('/incidents').send(validIncidentPayload()).expect(201);
      jobs.escalations.length = 0;
      return res.body.id as string;
    }

    it('re-queues a FAILED escalation and returns 202', async () => {
      const id = await urgentIncident();
      await repository.markEscalation(id, 'FAILED');

      const res = await http().post(`/incidents/${id}/escalation/retry`).expect(202);

      expect(res.body).toMatchObject({ id, escalationStatus: 'PENDING' });
      expect(jobs.escalations).toEqual([id]);
    });

    it('refuses with 409 when the escalation is not FAILED (no double alerts)', async () => {
      const id = await urgentIncident(); // PENDING: still being delivered
      const pending = await http().post(`/incidents/${id}/escalation/retry`).expect(409);
      expect(pending.body.message).toBe(
        'Escalation is PENDING; only FAILED escalations can be retried',
      );

      await repository.markEscalation(id, 'SENT');
      await http().post(`/incidents/${id}/escalation/retry`).expect(409);
      expect(jobs.escalations).toEqual([]);
    });

    it('returns 404 for an unknown incident and 400 for a malformed id', async () => {
      await http()
        .post('/incidents/5b0a3c56-4e2f-4a77-9f4c-2b8e1a1d6f00/escalation/retry')
        .expect(404);
      await http().post('/incidents/nope/escalation/retry').expect(400);
    });
  });

  describe('PATCH /incidents/:id/urgency (operator override)', () => {
    async function failedIncident() {
      classifier.willFail();
      const res = await http().post('/incidents').send(validIncidentPayload()).expect(201);
      return res.body.id as string;
    }

    it('lets an operator classify a failed-classification incident as URGENT and enqueues escalation', async () => {
      const id = await failedIncident();
      jobs.escalations.length = 0;

      const res = await http()
        .patch(`/incidents/${id}/urgency`)
        .send({ urgency: 'URGENT' })
        .expect(200);

      expect(res.body).toMatchObject({
        id,
        status: 'CLASSIFIED',
        urgency: 'URGENT',
        escalationStatus: 'PENDING',
      });
      expect(jobs.escalations).toEqual([id]);
    });

    it('lets an operator classify a failed-classification incident as NORMAL without escalation', async () => {
      const id = await failedIncident();
      jobs.escalations.length = 0;

      const res = await http()
        .patch(`/incidents/${id}/urgency`)
        .send({ urgency: 'NORMAL' })
        .expect(200);

      expect(res.body).toMatchObject({
        id,
        status: 'CLASSIFIED',
        urgency: 'NORMAL',
        escalationStatus: 'NOT_REQUIRED',
      });
      expect(jobs.escalations).toEqual([]);
    });

    it('lets an operator classify a pending-classification incident', async () => {
      classifier.willFail();
      const res = await http().post('/incidents').send(validIncidentPayload()).expect(201);
      const id = res.body.id;
      jobs.escalations.length = 0;

      const updated = await http()
        .patch(`/incidents/${id}/urgency`)
        .send({ urgency: 'LOW' })
        .expect(200);

      expect(updated.body).toMatchObject({
        id,
        status: 'CLASSIFIED',
        urgency: 'LOW',
        escalationStatus: 'NOT_REQUIRED',
      });
    });

    it('returns 409 when the incident is already classified', async () => {
      classifier.willReturn('NORMAL');
      const res = await http().post('/incidents').send(validIncidentPayload()).expect(201);
      const id = res.body.id;

      await http().patch(`/incidents/${id}/urgency`).send({ urgency: 'URGENT' }).expect(409);
    });

    it('returns 404 for an unknown incident and 400 for a malformed id or urgency', async () => {
      await http()
        .patch('/incidents/5b0a3c56-4e2f-4a77-9f4c-2b8e1a1d6f00/urgency')
        .send({ urgency: 'URGENT' })
        .expect(404);
      await http().patch('/incidents/nope/urgency').send({ urgency: 'URGENT' }).expect(400);
      await http()
        .patch('/incidents/5b0a3c56-4e2f-4a77-9f4c-2b8e1a1d6f00/urgency')
        .send({ urgency: 'CRITICAL' })
        .expect(400);
    });
  });

  describe('GET /incidents/summary', () => {
    it('returns zero-filled counts when there are no incidents', async () => {
      const res = await http().get('/incidents/summary').expect(200);

      expect(res.body).toEqual({
        total: 0,
        byStatus: { PENDING_CLASSIFICATION: 0, CLASSIFIED: 0, CLASSIFICATION_FAILED: 0 },
        byUrgency: { URGENT: 0, NORMAL: 0, LOW: 0, UNCLASSIFIED: 0 },
        byEscalationStatus: {
          AWAITING_CLASSIFICATION: 0,
          NOT_REQUIRED: 0,
          PENDING: 0,
          SENT: 0,
          FAILED: 0,
        },
        attention: {
          escalationsFailed: 0,
          escalationsOverdue: 0,
          oldestPendingEscalationSince: null,
          classificationsFailed: 0,
        },
      });
    });

    it('counts incidents per state and flags escalations that need attention', async () => {
      classifier.willReturn('URGENT');
      const overdue = await http().post('/incidents').send(validIncidentPayload()).expect(201);
      const failed = await http().post('/incidents').send(validIncidentPayload()).expect(201);
      await http().post('/incidents').send(validIncidentPayload()).expect(201); // fresh, still pending
      classifier.willReturn('LOW');
      await http().post('/incidents').send(validIncidentPayload()).expect(201);
      classifier.willFail();
      await http().post('/incidents').send(validIncidentPayload()).expect(201);

      const fiveMinutesAgo = new Date(Date.now() - 5 * 60_000);
      repository.backdate(overdue.body.id, fiveMinutesAgo);
      await repository.markEscalation(failed.body.id, 'FAILED');

      const res = await http().get('/incidents/summary').expect(200);

      expect(res.body).toMatchObject({
        total: 5,
        byStatus: { CLASSIFIED: 4, PENDING_CLASSIFICATION: 1 },
        byUrgency: { URGENT: 3, LOW: 1, UNCLASSIFIED: 1 },
        byEscalationStatus: { PENDING: 2, FAILED: 1, NOT_REQUIRED: 1, AWAITING_CLASSIFICATION: 1 },
        attention: {
          escalationsFailed: 1,
          escalationsOverdue: 1,
          oldestPendingEscalationSince: fiveMinutesAgo.toISOString(),
        },
      });
    });
  });

  describe('GET /incidents/:id', () => {
    it('returns full detail for a single incident', async () => {
      const created = await http().post('/incidents').send(validIncidentPayload()).expect(201);

      const res = await http().get(`/incidents/${created.body.id}`).expect(200);

      expect(res.body).toMatchObject({
        id: created.body.id,
        description: expect.stringContaining('battery error'),
        reporter: { name: 'Sanne de Vries' },
      });
    });

    it('returns 404 for an unknown id and 400 for a malformed id, in the standard error shape', async () => {
      const notFound = await http()
        .get('/incidents/5b0a3c56-4e2f-4a77-9f4c-2b8e1a1d6f00')
        .expect(404);
      expect(notFound.body).toEqual({
        statusCode: 404,
        error: 'Not Found',
        message: 'Incident 5b0a3c56-4e2f-4a77-9f4c-2b8e1a1d6f00 not found',
      });

      const malformed = await http().get('/incidents/not-a-uuid').expect(400);
      expect(malformed.body).toMatchObject({ statusCode: 400, error: 'Bad Request' });
    });
  });
});
