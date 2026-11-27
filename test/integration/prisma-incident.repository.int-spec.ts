import { NewIncident } from '../../src/incidents/domain/incident';
import { DuplicateIdempotencyKeyError } from '../../src/incidents/domain/incident.repository';
import { PrismaIncidentRepository } from '../../src/incidents/infrastructure/prisma-incident.repository';
import { PrismaService } from '../../src/persistence/prisma.service';
import { truncateIncidents } from './support';

const newIncident = (overrides: Partial<NewIncident> = {}): NewIncident => ({
  reporter: { id: 'EMP-10423', name: 'Sanne de Vries', role: 'NURSE' },
  department: 'Intensive Care',
  location: 'Bed 4',
  title: 'Oxygen supply alarm',
  description: 'Central oxygen supply alarm triggered; pressure dropping.',
  occurredAt: new Date('2026-01-15T08:30:00Z'),
  ...overrides,
});

describe('PrismaIncidentRepository (real PostgreSQL)', () => {
  const prisma = new PrismaService();
  const repository = new PrismaIncidentRepository(prisma);

  beforeAll(() => prisma.$connect());
  afterAll(() => prisma.$disconnect());
  beforeEach(() => truncateIncidents(prisma));

  it('creates an incident with the documented initial state and reads it back', async () => {
    const created = await repository.create(newIncident());

    expect(created).toMatchObject({
      status: 'PENDING_CLASSIFICATION',
      urgency: null,
      escalationStatus: 'AWAITING_CLASSIFICATION',
      reporter: { id: 'EMP-10423', name: 'Sanne de Vries', role: 'NURSE' },
      occurredAt: new Date('2026-01-15T08:30:00Z'),
    });
    expect(await repository.findById(created.id)).toEqual(created);
  });

  it('enforces idempotency keys with a unique constraint', async () => {
    const first = await repository.create(newIncident({ idempotencyKey: 'key-0000001' }));

    await expect(
      repository.create(newIncident({ idempotencyKey: 'key-0000001' })),
    ).rejects.toBeInstanceOf(DuplicateIdempotencyKeyError);
    expect((await repository.findByIdempotencyKey('key-0000001'))?.id).toBe(first.id);
  });

  it('classifies only once, even when two workers race', async () => {
    const { id } = await repository.create(newIncident());

    const results = await Promise.all([
      repository.markClassified(id, 'URGENT'),
      repository.markClassified(id, 'LOW'),
    ]);

    expect(results.filter((r) => r.transitioned)).toHaveLength(1);
    const stored = await repository.findById(id);
    const winner = results.find((r) => r.transitioned)!.incident.urgency;
    expect(stored).toMatchObject({ status: 'CLASSIFIED', urgency: winner });
    expect(stored!.escalationStatus).toBe(winner === 'URGENT' ? 'PENDING' : 'NOT_REQUIRED');
  });

  it('moves escalation PENDING -> SENT exactly once and never back', async () => {
    const { id } = await repository.create(newIncident());
    await repository.markClassified(id, 'URGENT');

    await repository.markEscalation(id, 'SENT');
    await repository.markEscalation(id, 'FAILED'); // late failure event must not overwrite SENT

    expect(await repository.findById(id)).toMatchObject({
      escalationStatus: 'SENT',
      escalatedAt: expect.any(Date),
    });
  });

  it('fails safe: CLASSIFICATION_FAILED puts the escalation in PENDING, only from PENDING_CLASSIFICATION', async () => {
    const pending = await repository.create(newIncident());
    const classified = await repository.create(newIncident());
    await repository.markClassified(classified.id, 'LOW');

    expect(await repository.markClassificationFailed(pending.id)).toBe(true);
    expect(await repository.markClassificationFailed(classified.id)).toBe(false);
    expect(await repository.findById(pending.id)).toMatchObject({
      status: 'CLASSIFICATION_FAILED',
      escalationStatus: 'PENDING',
    });
    expect(await repository.findById(classified.id)).toMatchObject({
      status: 'CLASSIFIED',
      urgency: 'LOW',
    });
  });

  it('lists newest first with filters and pagination', async () => {
    const a = await repository.create(newIncident({ department: 'ICU' }));
    const b = await repository.create(newIncident({ department: 'ICU' }));
    const c = await repository.create(newIncident({ department: 'Radiology' }));
    await repository.markClassified(a.id, 'URGENT');
    await repository.markClassified(c.id, 'URGENT');

    const all = await repository.list({}, { page: 1, pageSize: 10 });
    expect(all.items.map((i) => i.id)).toEqual([c.id, b.id, a.id]);
    expect(all.total).toBe(3);

    const urgentIcu = await repository.list(
      { urgency: 'URGENT', department: 'ICU' },
      { page: 1, pageSize: 10 },
    );
    expect(urgentIcu.items.map((i) => i.id)).toEqual([a.id]);

    const pending = await repository.list(
      { status: 'PENDING_CLASSIFICATION' },
      { page: 1, pageSize: 10 },
    );
    expect(pending.items.map((i) => i.id)).toEqual([b.id]);

    const page2 = await repository.list({}, { page: 2, pageSize: 2 });
    expect(page2).toMatchObject({ total: 3, items: [expect.objectContaining({ id: a.id })] });
  });

  it('re-queues only FAILED escalations', async () => {
    const { id } = await repository.create(newIncident());
    await repository.markClassified(id, 'URGENT');

    expect(await repository.requeueFailedEscalation(id)).toBe(false); // PENDING
    await repository.markEscalation(id, 'FAILED');
    expect(await repository.requeueFailedEscalation(id)).toBe(true);
    expect(await repository.requeueFailedEscalation(id)).toBe(false); // already PENDING again
    expect(await repository.findById(id)).toMatchObject({ escalationStatus: 'PENDING' });
  });

  it('aggregates counts per state for the overview', async () => {
    const urgent = await repository.create(newIncident());
    await repository.markClassified(urgent.id, 'URGENT');
    const low = await repository.create(newIncident());
    await repository.markClassified(low.id, 'LOW');
    const failed = await repository.create(newIncident());
    await repository.markClassificationFailed(failed.id);
    await repository.create(newIncident()); // still pending

    const counts = await repository.counts(new Date(Date.now() + 60_000));

    expect(counts).toEqual({
      total: 4,
      byStatus: { PENDING_CLASSIFICATION: 1, CLASSIFIED: 2, CLASSIFICATION_FAILED: 1 },
      byUrgency: { URGENT: 1, NORMAL: 0, LOW: 1, UNCLASSIFIED: 2 },
      byEscalationStatus: {
        AWAITING_CLASSIFICATION: 1,
        NOT_REQUIRED: 1,
        PENDING: 2,
        SENT: 0,
        FAILED: 0,
      },
      overdueEscalations: 2,
      oldestPendingEscalationSince: expect.any(Date),
    });
    expect((await repository.counts(new Date(0))).overdueEscalations).toBe(0);
  });

  it('finds incidents stuck in background processing', async () => {
    const unclassified = await repository.create(newIncident());
    const urgent = await repository.create(newIncident());
    await repository.markClassified(urgent.id, 'URGENT');
    const done = await repository.create(newIncident());
    await repository.markClassified(done.id, 'NORMAL');

    const inTheFuture = new Date(Date.now() + 60_000);
    const stuck = await repository.findStuck(inTheFuture, 10);

    expect(stuck.pendingClassification).toEqual([unclassified.id]);
    expect(stuck.pendingEscalation).toEqual([urgent.id]);
    expect(await repository.findStuck(new Date(0), 10)).toEqual({
      pendingClassification: [],
      pendingEscalation: [],
    });
  });
});
