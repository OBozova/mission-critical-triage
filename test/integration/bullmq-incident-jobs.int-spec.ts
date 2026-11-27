import { Queue, QueueEvents, Worker } from 'bullmq';
import {
  BullMqIncidentJobs,
  IncidentJobData,
  QUEUES,
} from '../../src/incidents/jobs/incident-jobs';
import { redisConnection } from './support';

describe('BullMqIncidentJobs (real Redis)', () => {
  const connection = redisConnection();
  let escalationQueue: Queue<IncidentJobData>;
  let classificationQueue: Queue<IncidentJobData>;
  let jobs: BullMqIncidentJobs;

  beforeEach(async () => {
    escalationQueue = new Queue(QUEUES.escalation, { connection });
    classificationQueue = new Queue(QUEUES.classification, { connection });
    await Promise.all([
      escalationQueue.obliterate({ force: true }),
      classificationQueue.obliterate({ force: true }),
    ]);
    jobs = new BullMqIncidentJobs(escalationQueue, classificationQueue);
  });

  afterEach(async () => {
    await Promise.all([escalationQueue.close(), classificationQueue.close()]);
  });

  it('schedules one job per incident and ignores duplicates while it is waiting', async () => {
    await expect(jobs.enqueueEscalation('incident-a')).resolves.toBe(true);
    await expect(jobs.enqueueEscalation('incident-a')).resolves.toBe(false);
    await expect(jobs.enqueueEscalation('incident-b')).resolves.toBe(true);

    expect(await escalationQueue.getJobCounts('waiting', 'delayed')).toMatchObject({ waiting: 2 });
    const job = await escalationQueue.getJob('escalate-incident-a');
    expect(job?.opts).toMatchObject({
      attempts: 8,
      backoff: { type: 'exponential', delay: 1_000 },
    });
  });

  it('schedules classification retries with a delay', async () => {
    await expect(jobs.enqueueClassificationRetry('incident-a')).resolves.toBe(true);
    await expect(jobs.enqueueClassificationRetry('incident-a')).resolves.toBe(false);

    expect(await classificationQueue.getJobCounts('delayed')).toMatchObject({ delayed: 1 });
  });

  it('replaces a finished job so a still-pending incident can be re-enqueued (no silent dedup)', async () => {
    const events = new QueueEvents(QUEUES.escalation, { connection });
    const worker = new Worker<IncidentJobData>(QUEUES.escalation, async () => undefined, {
      connection,
    });
    try {
      await events.waitUntilReady();
      const completed = new Promise<void>((resolve) => events.once('completed', () => resolve()));
      await jobs.enqueueEscalation('incident-a');
      await completed;
      await worker.close();

      expect(await (await escalationQueue.getJob('escalate-incident-a'))?.getState()).toBe(
        'completed',
      );

      // Plain queue.add() would be a silent no-op here, because the completed job keeps its id.
      await expect(jobs.enqueueEscalation('incident-a')).resolves.toBe(true);
      expect(await (await escalationQueue.getJob('escalate-incident-a'))?.getState()).toBe(
        'waiting',
      );
    } finally {
      await worker.close();
      await events.close();
    }
  });
});
