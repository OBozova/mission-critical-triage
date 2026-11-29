import { INestApplication } from '@nestjs/common';
import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { Classifier } from '../src/classification/classifier';
import { configureHttp } from '../src/app.setup';
import { IncidentRepository } from '../src/incidents/domain/incident.repository';
import {
  errorResponseSchema,
  incidentDetailSchema,
  incidentListSchema,
  incidentStatsSchema,
} from '../src/incidents/http/incident.responses';
import { IncidentsController } from '../src/incidents/http/incidents.controller';
import { IncidentsService } from '../src/incidents/incidents.service';
import { IncidentJobs } from '../src/incidents/jobs/incident-jobs';
import { buildOpenApiDocument } from '../src/openapi/openapi';
import { FakeClassifier, FakeIncidentJobs, validIncidentPayload } from './support/fakes';
import { InMemoryIncidentRepository } from './support/in-memory-incident.repository';

/**
 * Keeps the published contract honest: every real response must match the documented schema
 * exactly (the response schemas are `.strict()`, so extra or missing fields fail).
 */
describe('OpenAPI contract', () => {
  let app: INestApplication;
  let classifier: FakeClassifier;

  beforeEach(async () => {
    classifier = new FakeClassifier();
    const moduleRef = await Test.createTestingModule({
      controllers: [IncidentsController],
      providers: [
        IncidentsService,
        { provide: IncidentRepository, useValue: new InMemoryIncidentRepository() },
        { provide: Classifier, useValue: classifier },
        { provide: IncidentJobs, useValue: new FakeIncidentJobs() },
      ],
    }).compile();
    app = configureHttp(moduleRef.createNestApplication<NestExpressApplication>({ logger: false }));
    await app.init();
  });

  afterEach(() => app.close());

  const http = () => request(app.getHttpServer());

  it('documents every endpoint with its error responses', () => {
    const document = buildOpenApiDocument();

    expect(Object.keys(document.paths).sort()).toEqual([
      '/health',
      '/health/ready',
      '/incidents',
      '/incidents/summary',
      '/incidents/{id}',
      '/incidents/{id}/escalation/retry',
      '/incidents/{id}/urgency',
    ]);
    expect(Object.keys(document.paths['/incidents'].post!.responses).sort()).toEqual(
      ['200', '201', '400', '401', '413', '415', '429'].sort(),
    );
    expect(document.components?.schemas).toHaveProperty('NewIncident');
    expect(document.components?.securitySchemes).toHaveProperty('ApiKey');
  });

  it('serves the contract at /docs-json and the UI at /docs', async () => {
    const json = await http().get('/docs-json').expect(200);
    expect(json.body.info.title).toBe('Mission-Critical Triage & Incident API');

    const ui = await http().get('/docs').expect(200);
    expect(ui.text).toContain('swagger');
  });

  it('real responses match the documented schemas', async () => {
    classifier.willReturn('URGENT');
    const created = await http().post('/incidents').send(validIncidentPayload()).expect(201);
    classifier.willFail();
    const pending = await http()
      .post('/incidents')
      .send(validIncidentPayload({ location: undefined, occurredAt: undefined }))
      .expect(201);

    incidentDetailSchema.parse(created.body);
    incidentDetailSchema.parse(pending.body);
    incidentDetailSchema.parse((await http().get(`/incidents/${created.body.id}`)).body);
    incidentListSchema.parse((await http().get('/incidents')).body);
    incidentStatsSchema.parse((await http().get('/incidents/summary')).body);
    errorResponseSchema.parse((await http().post('/incidents').send({})).body);
    errorResponseSchema.parse((await http().get('/incidents/not-a-uuid')).body);
  });
});
