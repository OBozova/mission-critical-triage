import { Job } from 'bullmq';
import { FakeClassifier, FakeIncidentJobs, validIncidentPayload } from '../../test/support/fakes';
import { InMemoryIncidentRepository } from '../../test/support/in-memory-incident.repository';
import { ClassificationError } from '../classification/classifier';
import { NewIncident } from './domain/incident';
import { IncidentsService } from './incidents.service';
import { ClassificationProcessor } from './jobs/classification.processor';
import { IncidentJobData } from './jobs/incident-jobs';

describe('IncidentsService background classification', () => {
  let repository: InMemoryIncidentRepository;
  let classifier: FakeClassifier;
  let jobs: FakeIncidentJobs;
  let service: IncidentsService;
  let processor: ClassificationProcessor;

  beforeEach(() => {
    repository = new InMemoryIncidentRepository();
    classifier = new FakeClassifier();
    jobs = new FakeIncidentJobs();
    service = new IncidentsService(repository, classifier, jobs);
    processor = new ClassificationProcessor(service);
  });

  async function pendingIncident() {
    const incident = await repository.create(validIncidentPayload() as unknown as NewIncident);
    return incident.id;
  }

  const job = (incidentId: string, attemptsMade = 0, attempts = 6) =>
    ({ data: { incidentId }, attemptsMade, opts: { attempts } }) as Job<IncidentJobData>;

  it('classifies on retry and escalates when the result is URGENT', async () => {
    const id = await pendingIncident();
    classifier.willReturn('URGENT');

    await processor.process(job(id));

    expect(await repository.findById(id)).toMatchObject({
      status: 'CLASSIFIED',
      urgency: 'URGENT',
      escalationStatus: 'PENDING',
    });
    expect(jobs.escalations).toEqual([id]);
  });

  it('rethrows classifier errors so the job is retried', async () => {
    const id = await pendingIncident();
    classifier.willFail();

    await expect(processor.process(job(id))).rejects.toBeInstanceOf(ClassificationError);
    expect(await repository.findById(id)).toMatchObject({ status: 'PENDING_CLASSIFICATION' });
  });

  it('fails safe after the last attempt: marks CLASSIFICATION_FAILED and escalates for manual triage', async () => {
    const id = await pendingIncident();

    await processor.onFailed(job(id, 2, 6), new Error('HTTP 503'));
    expect(jobs.escalations).toEqual([]);

    await processor.onFailed(job(id, 6, 6), new Error('HTTP 503'));
    expect(await repository.findById(id)).toMatchObject({
      status: 'CLASSIFICATION_FAILED',
      escalationStatus: 'PENDING',
    });
    expect(jobs.escalations).toEqual([id]);
  });

  it('does not reclassify or re-escalate an incident that is already classified', async () => {
    const id = await pendingIncident();
    classifier.willReturn('URGENT');
    await service.classify(id);
    await service.classify(id);
    await service.handleClassificationExhausted(id);

    expect(classifier.calls).toHaveLength(1);
    expect(jobs.escalations).toEqual([id]);
  });
});

describe('IncidentsService submit', () => {
  let repository: InMemoryIncidentRepository;
  let classifier: FakeClassifier;
  let jobs: FakeIncidentJobs;
  let service: IncidentsService;

  beforeEach(() => {
    repository = new InMemoryIncidentRepository();
    classifier = new FakeClassifier();
    jobs = new FakeIncidentJobs();
    service = new IncidentsService(repository, classifier, jobs);
  });

  it('stores, classifies inline and returns 201-equivalent result', async () => {
    classifier.willReturn('NORMAL');

    const { incident, created } = await service.submit(
      validIncidentPayload() as unknown as Parameters<IncidentsService['submit']>[0],
    );

    expect(created).toBe(true);
    expect(incident.status).toBe('CLASSIFIED');
    expect(incident.urgency).toBe('NORMAL');
    expect(incident.escalationStatus).toBe('NOT_REQUIRED');
    expect(classifier.calls).toHaveLength(1);
    expect(jobs.escalations).toEqual([]);
  });

  it('enqueues escalation for URGENT without performing it synchronously', async () => {
    classifier.willReturn('URGENT');

    const { incident } = await service.submit(
      validIncidentPayload() as unknown as Parameters<IncidentsService['submit']>[0],
    );

    expect(incident.escalationStatus).toBe('PENDING');
    expect(jobs.escalations).toEqual([incident.id]);
  });

  it('accepts and retries in the background when the classifier fails', async () => {
    classifier.willFail();

    const { incident } = await service.submit(
      validIncidentPayload() as unknown as Parameters<IncidentsService['submit']>[0],
    );

    expect(incident.status).toBe('PENDING_CLASSIFICATION');
    expect(incident.urgency).toBeNull();
    expect(incident.escalationStatus).toBe('AWAITING_CLASSIFICATION');
    expect(jobs.classificationRetries).toEqual([incident.id]);
  });

  it('returns the existing incident when the same idempotency key is replayed', async () => {
    classifier.willReturn('NORMAL');

    const first = await service.submit(
      validIncidentPayload() as unknown as Parameters<IncidentsService['submit']>[0],
      'key-1',
    );
    const replay = await service.submit(
      validIncidentPayload() as unknown as Parameters<IncidentsService['submit']>[0],
      'key-1',
    );

    expect(replay.created).toBe(false);
    expect(replay.incident.id).toBe(first.incident.id);
    expect(classifier.calls).toHaveLength(1);
  });
});

describe('IncidentsService setUrgency', () => {
  let repository: InMemoryIncidentRepository;
  let classifier: FakeClassifier;
  let jobs: FakeIncidentJobs;
  let service: IncidentsService;

  beforeEach(() => {
    repository = new InMemoryIncidentRepository();
    classifier = new FakeClassifier();
    jobs = new FakeIncidentJobs();
    service = new IncidentsService(repository, classifier, jobs);
  });

  async function failedIncident() {
    classifier.willFail();
    const { incident } = await service.submit(
      validIncidentPayload() as unknown as Parameters<IncidentsService['submit']>[0],
    );
    return incident.id;
  }

  it('classifies a failed-classification incident as URGENT and enqueues escalation', async () => {
    const id = await failedIncident();
    jobs.escalations.length = 0;

    const incident = await service.setUrgency(id, 'URGENT');

    expect(incident.status).toBe('CLASSIFIED');
    expect(incident.urgency).toBe('URGENT');
    expect(incident.escalationStatus).toBe('PENDING');
    expect(incident.classifiedAt).toBeInstanceOf(Date);
    expect(jobs.escalations).toEqual([id]);
  });

  it('classifies a failed-classification incident as LOW without escalation', async () => {
    const id = await failedIncident();
    jobs.escalations.length = 0;

    const incident = await service.setUrgency(id, 'LOW');

    expect(incident.status).toBe('CLASSIFIED');
    expect(incident.urgency).toBe('LOW');
    expect(incident.escalationStatus).toBe('NOT_REQUIRED');
    expect(jobs.escalations).toEqual([]);
  });

  it('returns 409-equivalent conflict when the incident is already classified', async () => {
    classifier.willReturn('NORMAL');
    const { incident } = await service.submit(
      validIncidentPayload() as unknown as Parameters<IncidentsService['submit']>[0],
    );

    await expect(service.setUrgency(incident.id, 'URGENT')).rejects.toMatchObject({
      status: 409,
    });
  });
});
