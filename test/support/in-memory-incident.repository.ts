import { randomUUID } from 'node:crypto';
import {
  EscalationStatus,
  Incident,
  NewIncident,
  Urgency,
} from '../../src/incidents/domain/incident';
import {
  DuplicateIdempotencyKeyError,
  emptyCounts,
  IncidentCounts,
  IncidentFilter,
  IncidentRepository,
  Pagination,
  StuckIncidents,
} from '../../src/incidents/domain/incident.repository';

/** Test double with the same transition semantics as the Prisma implementation. */
export class InMemoryIncidentRepository extends IncidentRepository {
  private readonly incidents = new Map<string, Incident>();
  private readonly idempotencyKeys = new Map<string, string>();
  private clock = 0;

  async create(data: NewIncident): Promise<Incident> {
    if (data.idempotencyKey && this.idempotencyKeys.has(data.idempotencyKey)) {
      throw new DuplicateIdempotencyKeyError();
    }
    const now = this.now();
    const incident: Incident = {
      id: randomUUID(),
      reporter: { ...data.reporter },
      department: data.department,
      location: data.location ?? null,
      title: data.title,
      description: data.description,
      occurredAt: data.occurredAt ?? null,
      status: 'PENDING_CLASSIFICATION',
      urgency: null,
      escalationStatus: 'AWAITING_CLASSIFICATION',
      classifiedAt: null,
      escalatedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    this.incidents.set(incident.id, incident);
    if (data.idempotencyKey) this.idempotencyKeys.set(data.idempotencyKey, incident.id);
    return { ...incident };
  }

  async findById(id: string): Promise<Incident | null> {
    const incident = this.incidents.get(id);
    return incident ? { ...incident } : null;
  }

  async findByIdempotencyKey(key: string): Promise<Incident | null> {
    const id = this.idempotencyKeys.get(key);
    return id ? this.findById(id) : null;
  }

  async list(filter: IncidentFilter, { page, pageSize }: Pagination) {
    const matching = [...this.incidents.values()]
      .filter((i) => !filter.status || i.status === filter.status)
      .filter((i) => !filter.urgency || i.urgency === filter.urgency)
      .filter((i) => !filter.department || i.department === filter.department)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    const start = (page - 1) * pageSize;
    return {
      items: matching.slice(start, start + pageSize).map((i) => ({ ...i })),
      total: matching.length,
    };
  }

  async markClassified(id: string, urgency: Urgency) {
    const incident = this.require(id);
    const transitioned = incident.status === 'PENDING_CLASSIFICATION';
    if (transitioned) {
      Object.assign(incident, {
        status: 'CLASSIFIED',
        urgency,
        escalationStatus: urgency === 'URGENT' ? 'PENDING' : 'NOT_REQUIRED',
        classifiedAt: this.now(),
        updatedAt: this.now(),
      } satisfies Partial<Incident>);
    }
    return { incident: { ...incident }, transitioned };
  }

  async markClassificationFailed(id: string): Promise<boolean> {
    const incident = this.require(id);
    if (incident.status !== 'PENDING_CLASSIFICATION') return false;
    Object.assign(incident, {
      status: 'CLASSIFICATION_FAILED',
      escalationStatus: 'PENDING',
      updatedAt: this.now(),
    } satisfies Partial<Incident>);
    return true;
  }

  async markEscalation(
    id: string,
    status: Extract<EscalationStatus, 'SENT' | 'FAILED'>,
  ): Promise<void> {
    const incident = this.require(id);
    if (incident.escalationStatus !== 'PENDING') return;
    incident.escalationStatus = status;
    incident.updatedAt = this.now();
    if (status === 'SENT') incident.escalatedAt = this.now();
  }

  async requeueFailedEscalation(id: string): Promise<boolean> {
    const incident = this.incidents.get(id);
    if (!incident || incident.escalationStatus !== 'FAILED') return false;
    incident.escalationStatus = 'PENDING';
    incident.updatedAt = this.now();
    return true;
  }

  async setUrgency(
    id: string,
    urgency: Urgency,
  ): Promise<{ incident: Incident; transitioned: boolean }> {
    const incident = this.require(id);
    const transitioned =
      incident.status === 'PENDING_CLASSIFICATION' || incident.status === 'CLASSIFICATION_FAILED';
    if (transitioned) {
      Object.assign(incident, {
        status: 'CLASSIFIED',
        urgency,
        escalationStatus: urgency === 'URGENT' ? 'PENDING' : 'NOT_REQUIRED',
        classifiedAt: this.now(),
        updatedAt: this.now(),
      } satisfies Partial<Incident>);
    }
    return { incident: { ...incident }, transitioned };
  }

  async findStuck(olderThan: Date, limit: number): Promise<StuckIncidents> {
    const all = [...this.incidents.values()].filter((i) => i.updatedAt < olderThan);
    return {
      pendingClassification: all
        .filter((i) => i.status === 'PENDING_CLASSIFICATION')
        .slice(0, limit)
        .map((i) => i.id),
      pendingEscalation: all
        .filter((i) => i.escalationStatus === 'PENDING')
        .slice(0, limit)
        .map((i) => i.id),
    };
  }

  async counts(overdueBefore: Date): Promise<IncidentCounts> {
    const all = [...this.incidents.values()];
    const result = emptyCounts();
    for (const incident of all) {
      result.total++;
      result.byStatus[incident.status]++;
      result.byUrgency[incident.urgency ?? 'UNCLASSIFIED']++;
      result.byEscalationStatus[incident.escalationStatus]++;
    }
    const pending = all
      .filter((i) => i.escalationStatus === 'PENDING')
      .map((i) => i.updatedAt)
      .sort((a, b) => a.getTime() - b.getTime());
    return {
      ...result,
      overdueEscalations: pending.filter((since) => since < overdueBefore).length,
      oldestPendingEscalationSince: pending[0] ?? null,
    };
  }

  /** Test helper: pretend an incident was last touched at `date`. */
  backdate(id: string, date: Date): void {
    this.require(id).updatedAt = date;
  }

  private require(id: string): Incident {
    const incident = this.incidents.get(id);
    if (!incident) throw new Error(`Incident ${id} not found`);
    return incident;
  }

  /** Strictly increasing timestamps so ordering by createdAt is deterministic in tests. */
  private now(): Date {
    this.clock = Math.max(this.clock + 1, Date.now());
    return new Date(this.clock);
  }
}
