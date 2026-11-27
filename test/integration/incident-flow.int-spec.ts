import { INestApplication } from '@nestjs/common';
import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../../src/app.module';
import { configureHttp } from '../../src/app.setup';
import { IncidentRepository } from '../../src/incidents/domain/incident.repository';
import { PrismaService } from '../../src/persistence/prisma.service';
import { eventually, FakeHttpService, truncateIncidents } from './support';

const API_KEY = 'integration-test-api-key';

const payload = (description: string) => ({
  reporter: { id: 'EMP-10423', name: 'Sanne de Vries', role: 'NURSE' },
  department: 'Intensive Care',
  location: 'Bed 4',
  title: 'Ward incident report',
  description,
});

/**
 * The whole application as deployed (Nest modules, Prisma, BullMQ workers, API-key guard) against
 * real PostgreSQL and Redis. Only the two third-party systems are replaced by local HTTP fakes.
 */
describe('Incident flow (full application, real PostgreSQL + Redis)', () => {
  const classifier = new FakeHttpService({ status: 200, body: { urgency: 'Normal' } });
  const webhook = new FakeHttpService({ status: 200 });
  let app: INestApplication;
  let prisma: PrismaService;

  beforeAll(async () => {
    const [classifierUrl, webhookUrl] = await Promise.all([classifier.start(), webhook.start()]);
    Object.assign(process.env, {
      NODE_ENV: 'test',
      CLASSIFIER_URL: classifierUrl,
      ESCALATION_WEBHOOK_URL: `${webhookUrl}/webhook`,
      API_KEY,
      RECONCILE_INTERVAL_MS: '0',
      RATE_LIMIT_PER_MINUTE: '0', // the tests poll a lot; rate limiting has its own test
    });

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule.forRole('all')],
    }).compile();
    app = configureHttp(moduleRef.createNestApplication<NestExpressApplication>({ logger: false }));
    app.enableShutdownHooks();
    await app.init();
    prisma = app.get(PrismaService);
  });

  afterAll(async () => {
    await app?.close();
    await Promise.all([classifier.stop(), webhook.stop()]);
  });

  beforeEach(async () => {
    await truncateIncidents(prisma);
    classifier.reset({ status: 200, body: { urgency: 'Normal' } });
    webhook.reset({ status: 200 });
  });

  const api = () => request(app.getHttpServer());
  const getIncident = async (id: string) =>
    (await api().get(`/incidents/${id}`).set('x-api-key', API_KEY).expect(200)).body;

  it('rejects requests without the API key', async () => {
    await api().get('/incidents').expect(401);
    await api().get('/health').expect(200);
    await api().get('/health/ready').expect(200);
  });

  it('URGENT: responds immediately, then a worker delivers a privacy-minimal escalation', async () => {
    classifier.respondWith(200, { urgency: 'Urgent' });

    const res = await api()
      .post('/incidents')
      .set('x-api-key', API_KEY)
      .send(payload('Patient unresponsive in bed 4, code blue called.'))
      .expect(201);
    expect(res.body).toMatchObject({ urgency: 'URGENT', escalationStatus: 'PENDING' });

    const final = await eventually(
      () => getIncident(res.body.id),
      (i) => i.escalationStatus === 'SENT',
    );
    expect(final.escalatedAt).toEqual(expect.any(String));

    expect(webhook.requests).toHaveLength(1);
    const [delivery] = webhook.requests;
    expect(delivery.headers['idempotency-key']).toBe(`incident-${res.body.id}`);
    expect(delivery.body).toMatchObject({
      incident: { incidentId: res.body.id, reason: 'CLASSIFIED_URGENT' },
    });
    expect(JSON.stringify(delivery.body)).not.toMatch(/Sanne|unresponsive/);
  });

  it('retries the webhook with backoff until it succeeds', async () => {
    classifier.respondWith(200, { urgency: 'Urgent' });
    webhook.thenRespond({ status: 503 }, { status: 502 });

    const res = await api()
      .post('/incidents')
      .set('x-api-key', API_KEY)
      .send(payload('Severe bleeding after fall.'))
      .expect(201);

    await eventually(
      () => getIncident(res.body.id),
      (i) => i.escalationStatus === 'SENT',
    );
    expect(webhook.requests).toHaveLength(3);
  });

  it('operator retry re-delivers a FAILED escalation once the destination is back', async () => {
    classifier.respondWith(200, { urgency: 'Urgent' });
    webhook.respondWith(503); // destination down
    const res = await api()
      .post('/incidents')
      .set('x-api-key', API_KEY)
      .send(payload('Patient not breathing in room 12.'))
      .expect(201);
    await eventually(
      () => getIncident(res.body.id),
      () => webhook.requests.length >= 1,
    );

    // Simulate the end of the retry budget (8 attempts take ~2 minutes in real time).
    const repository = app.get(IncidentRepository);
    await repository.markEscalation(res.body.id, 'FAILED');
    webhook.respondWith(200); // destination fixed
    const attemptsBefore = webhook.requests.length;

    await api()
      .post(`/incidents/${res.body.id}/escalation/retry`)
      .set('x-api-key', API_KEY)
      .expect(202);

    await eventually(
      () => getIncident(res.body.id),
      (i) => i.escalationStatus === 'SENT',
    );
    expect(webhook.requests.length).toBeGreaterThan(attemptsBefore);
  });

  it('NORMAL: no escalation is sent', async () => {
    const res = await api()
      .post('/incidents')
      .set('x-api-key', API_KEY)
      .send(payload('Medication cart drawer is stuck.'))
      .expect(201);

    expect(res.body).toMatchObject({
      status: 'CLASSIFIED',
      urgency: 'NORMAL',
      escalationStatus: 'NOT_REQUIRED',
    });
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(webhook.requests).toHaveLength(0);
  });

  it('classifier outage: accepts the incident, then classifies and escalates it in the background', async () => {
    classifier.thenRespond({ status: 503 }).respondWith(200, { urgency: 'Urgent' });

    const res = await api()
      .post('/incidents')
      .set('x-api-key', API_KEY)
      .send(payload('Oxygen pressure dropping on ward.'))
      .expect(201);
    expect(res.body).toMatchObject({
      status: 'PENDING_CLASSIFICATION',
      escalationStatus: 'AWAITING_CLASSIFICATION',
    });

    const final = await eventually(
      () => getIncident(res.body.id),
      (i) => i.escalationStatus === 'SENT',
    );
    expect(final).toMatchObject({ status: 'CLASSIFIED', urgency: 'URGENT' });
    expect(classifier.requests.length).toBeGreaterThanOrEqual(2);
  });

  it('concurrent submissions with the same Idempotency-Key create exactly one incident', async () => {
    const submit = () =>
      api()
        .post('/incidents')
        .set('x-api-key', API_KEY)
        .set('Idempotency-Key', 'tablet-7-submission-42')
        .send(payload('Fall in corridor, patient conscious.'));

    const responses = await Promise.all([submit(), submit(), submit()]);

    expect(new Set(responses.map((r) => r.body.id)).size).toBe(1);
    expect(responses.map((r) => r.status).sort()).toEqual([200, 200, 201]);
    expect(await prisma.incident.count()).toBe(1);
  });

  it('overview reflects status and classification from the database', async () => {
    classifier.respondWith(200, { urgency: 'Low' });
    await api()
      .post('/incidents')
      .set('x-api-key', API_KEY)
      .send(payload('Typo on the ward whiteboard.'))
      .expect(201);
    classifier.respondWith(503);
    await api()
      .post('/incidents')
      .set('x-api-key', API_KEY)
      .send(payload('Unclear alarm sound in room 3.'))
      .expect(201);

    const res = await api().get('/incidents').set('x-api-key', API_KEY).expect(200);

    expect(res.body.meta.total).toBe(2);
    expect(res.body.data).toEqual([
      expect.objectContaining({
        status: 'PENDING_CLASSIFICATION',
        urgency: null,
        escalationStatus: 'AWAITING_CLASSIFICATION',
      }),
      expect.objectContaining({
        status: 'CLASSIFIED',
        urgency: 'LOW',
        escalationStatus: 'NOT_REQUIRED',
      }),
    ]);
  });
});
