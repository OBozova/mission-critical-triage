import { INestApplication, INestApplicationContext } from '@nestjs/common';
import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../../src/app.module';
import { configureHttp } from '../../src/app.setup';
import { PrismaService } from '../../src/persistence/prisma.service';
import { eventually, FakeHttpService, truncateIncidents } from './support';

const API_KEY = 'integration-test-api-key';

/**
 * PROCESS_ROLE=api and PROCESS_ROLE=worker as separate Nest applications sharing PostgreSQL and
 * Redis, like separate containers: the API alone must not deliver escalations; a worker must.
 */
describe('Process roles: separate API and worker (real PostgreSQL + Redis)', () => {
  const classifier = new FakeHttpService({ status: 200, body: { urgency: 'Urgent' } });
  const webhook = new FakeHttpService({ status: 200 });
  let api: INestApplication;
  let worker: INestApplicationContext | undefined;

  beforeAll(async () => {
    const [classifierUrl, webhookUrl] = await Promise.all([classifier.start(), webhook.start()]);
    Object.assign(process.env, {
      NODE_ENV: 'test',
      CLASSIFIER_URL: classifierUrl,
      ESCALATION_WEBHOOK_URL: `${webhookUrl}/webhook`,
      API_KEY,
      RECONCILE_INTERVAL_MS: '0',
      RATE_LIMIT_PER_MINUTE: '0',
    });

    const apiModule = await Test.createTestingModule({
      imports: [AppModule.forRole('api')],
    }).compile();
    api = configureHttp(apiModule.createNestApplication<NestExpressApplication>({ logger: false }));
    await api.init();
    await truncateIncidents(api.get(PrismaService));
  });

  afterAll(async () => {
    await worker?.close();
    await api?.close();
    await Promise.all([classifier.stop(), webhook.stop()]);
  });

  it('the API enqueues escalations but only a worker delivers them', async () => {
    const res = await request(api.getHttpServer())
      .post('/incidents')
      .set('x-api-key', API_KEY)
      .send({
        reporter: { id: 'EMP-10423', name: 'Sanne de Vries', role: 'NURSE' },
        department: 'Intensive Care',
        title: 'Ward incident report',
        description: 'Patient unresponsive in bed 4, code blue called.',
      })
      .expect(201);
    expect(res.body).toMatchObject({ urgency: 'URGENT', escalationStatus: 'PENDING' });

    // API-only process: nothing consumes the queue.
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(webhook.requests).toHaveLength(0);

    // Start a worker process (no HTTP server) against the same database and Redis.
    // A compiled TestingModule is an application context, like NestFactory.createApplicationContext.
    const workerModule = await Test.createTestingModule({
      imports: [AppModule.forRole('worker')],
    }).compile();
    workerModule.useLogger(false);
    worker = await workerModule.init();

    const prisma = api.get(PrismaService);
    await eventually(
      () => prisma.incident.findUniqueOrThrow({ where: { id: res.body.id } }),
      (incident) => incident.escalationStatus === 'SENT',
    );
    expect(webhook.requests).toHaveLength(1);
  });
});
