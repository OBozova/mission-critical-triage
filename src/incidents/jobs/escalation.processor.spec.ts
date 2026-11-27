import { Job } from 'bullmq';
import { FakeNotifier, validIncidentPayload } from '../../../test/support/fakes';
import { InMemoryIncidentRepository } from '../../../test/support/in-memory-incident.repository';
import { NotificationError } from '../../escalation/notifier';
import { NewIncident } from '../domain/incident';
import { EscalationProcessor } from './escalation.processor';
import { IncidentJobData } from './incident-jobs';

function fakeJob(incidentId: string, attemptsMade = 0, attempts = 8): Job<IncidentJobData> {
  return { data: { incidentId }, attemptsMade, opts: { attempts } } as Job<IncidentJobData>;
}

describe('EscalationProcessor', () => {
  let repository: InMemoryIncidentRepository;
  let notifier: FakeNotifier;
  let processor: EscalationProcessor;

  beforeEach(() => {
    repository = new InMemoryIncidentRepository();
    notifier = new FakeNotifier();
    processor = new EscalationProcessor(repository, notifier);
  });

  async function urgentIncident() {
    const incident = await repository.create(validIncidentPayload() as unknown as NewIncident);
    await repository.markClassified(incident.id, 'URGENT');
    return incident.id;
  }

  it('sends a privacy-minimal message and marks the escalation SENT', async () => {
    const id = await urgentIncident();

    await processor.process(fakeJob(id));

    expect(notifier.sent).toHaveLength(1);
    expect(notifier.sent[0]).toMatchObject({
      incidentId: id,
      reason: 'CLASSIFIED_URGENT',
      department: 'Emergency Department',
    });
    const serialized = JSON.stringify(notifier.sent[0]);
    expect(serialized).not.toContain('Sanne'); // reporter name
    expect(serialized).not.toContain('battery'); // free-text description
    expect(await repository.findById(id)).toMatchObject({
      escalationStatus: 'SENT',
      escalatedAt: expect.any(Date),
    });
  });

  it('does not notify twice when the job is redelivered', async () => {
    const id = await urgentIncident();

    await processor.process(fakeJob(id));
    await processor.process(fakeJob(id));

    expect(notifier.sent).toHaveLength(1);
  });

  it('rethrows delivery failures so BullMQ retries, leaving the escalation PENDING', async () => {
    const id = await urgentIncident();
    notifier.failWith(new NotificationError('HTTP 502'));

    await expect(processor.process(fakeJob(id))).rejects.toThrow('HTTP 502');
    expect(await repository.findById(id)).toMatchObject({ escalationStatus: 'PENDING' });
  });

  it('keeps PENDING on intermediate failures and marks FAILED after the last attempt', async () => {
    const id = await urgentIncident();

    await processor.onFailed(fakeJob(id, 3, 8), new Error('HTTP 502'));
    expect(await repository.findById(id)).toMatchObject({ escalationStatus: 'PENDING' });

    await processor.onFailed(fakeJob(id, 8, 8), new Error('HTTP 502'));
    expect(await repository.findById(id)).toMatchObject({ escalationStatus: 'FAILED' });
  });

  it('ignores jobs for incidents that no longer exist', async () => {
    await expect(
      processor.process(fakeJob('5b0a3c56-4e2f-4a77-9f4c-2b8e1a1d6f00')),
    ).resolves.toBeUndefined();
    expect(notifier.sent).toHaveLength(0);
  });
});
