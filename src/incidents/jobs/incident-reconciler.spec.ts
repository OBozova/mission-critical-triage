import { FakeIncidentJobs, validIncidentPayload } from '../../../test/support/fakes';
import { InMemoryIncidentRepository } from '../../../test/support/in-memory-incident.repository';
import { AppConfig } from '../../config/app-config';
import { NewIncident } from '../domain/incident';
import { IncidentReconciler } from './incident-reconciler';

describe('IncidentReconciler', () => {
  const config = { reconcileIntervalMs: 30_000 } as AppConfig;
  const longAgo = new Date(Date.now() - 10 * 60_000);
  let repository: InMemoryIncidentRepository;
  let jobs: FakeIncidentJobs;
  let reconciler: IncidentReconciler;

  beforeEach(() => {
    repository = new InMemoryIncidentRepository();
    jobs = new FakeIncidentJobs();
    reconciler = new IncidentReconciler(repository, jobs, config);
  });

  const create = () => repository.create(validIncidentPayload() as unknown as NewIncident);

  it('re-enqueues incidents stuck in PENDING_CLASSIFICATION or pending escalation', async () => {
    const unclassified = await create();
    const urgent = await create();
    await repository.markClassified(urgent.id, 'URGENT');
    const fresh = await create(); // recent: its own retry may still be in flight
    const normal = await create();
    await repository.markClassified(normal.id, 'NORMAL');

    repository.backdate(unclassified.id, longAgo);
    repository.backdate(urgent.id, longAgo);
    repository.backdate(normal.id, longAgo);

    await expect(reconciler.reconcile()).resolves.toEqual({ classification: 1, escalation: 1 });
    expect(jobs.classificationRetries).toEqual([unclassified.id]);
    expect(jobs.escalations).toEqual([urgent.id]);
    expect(jobs.classificationRetries).not.toContain(fresh.id);
  });

  it('does not count incidents whose job is still waiting in backoff', async () => {
    const retrying = await create();
    repository.backdate(retrying.id, longAgo);
    jobs.active.add(retrying.id);

    await expect(reconciler.reconcile()).resolves.toEqual({ classification: 0, escalation: 0 });
  });

  it('survives queue errors and tries again on the next tick', async () => {
    const stuck = await create();
    repository.backdate(stuck.id, longAgo);
    jobs.failWith(new Error('Redis down'));

    await expect(reconciler.reconcile()).resolves.toEqual({ classification: 0, escalation: 0 });
  });
});
