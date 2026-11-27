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
