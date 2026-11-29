import {
  ESCALATION_STATUSES,
  EscalationStatus,
  Incident,
  INCIDENT_STATUSES,
  IncidentStatus,
  NewIncident,
  Urgency,
  URGENCIES,
} from './incident';

export interface IncidentFilter {
  status?: IncidentStatus;
  urgency?: Urgency;
  department?: string;
}

export interface Pagination {
  page: number;
  pageSize: number;
}

export interface StuckIncidents {
  pendingClassification: string[];
  pendingEscalation: string[];
}

export interface IncidentCounts {
  total: number;
  byStatus: Record<IncidentStatus, number>;
  /** `UNCLASSIFIED` counts incidents without an urgency yet (pending or failed classification). */
  byUrgency: Record<Urgency | 'UNCLASSIFIED', number>;
  byEscalationStatus: Record<EscalationStatus, number>;
  /** Escalations still PENDING although they entered that state before `overdueBefore`. */
  overdueEscalations: number;
  /** When the longest-waiting PENDING escalation entered that state, or null if none. */
  oldestPendingEscalationSince: Date | null;
}

export class DuplicateIdempotencyKeyError extends Error {
  constructor() {
    super('An incident with this idempotency key already exists');
    this.name = 'DuplicateIdempotencyKeyError';
  }
}

/**
 * Persistence port. Abstract class (not interface) so it can double as the Nest DI token.
 * State transitions are conditional ("only if still PENDING_CLASSIFICATION") so concurrent
 * workers or retries can't move an incident through the same transition twice.
 */
export abstract class IncidentRepository {
  /** @throws DuplicateIdempotencyKeyError */
  abstract create(data: NewIncident): Promise<Incident>;
  abstract findById(id: string): Promise<Incident | null>;
  abstract findByIdempotencyKey(key: string): Promise<Incident | null>;
  abstract list(
    filter: IncidentFilter,
    pagination: Pagination,
  ): Promise<{ items: Incident[]; total: number }>;

  /** PENDING_CLASSIFICATION -> CLASSIFIED. `transitioned` is false if another actor got there first. */
  abstract markClassified(
    id: string,
    urgency: Urgency,
  ): Promise<{ incident: Incident; transitioned: boolean }>;

  /** PENDING_CLASSIFICATION -> CLASSIFICATION_FAILED with escalation PENDING. Returns whether it transitioned. */
  abstract markClassificationFailed(id: string): Promise<boolean>;

  abstract markEscalation(
    id: string,
    status: Extract<EscalationStatus, 'SENT' | 'FAILED'>,
  ): Promise<void>;

  /** Operator retry: escalation FAILED -> PENDING. Returns whether it transitioned. */
  abstract requeueFailedEscalation(id: string): Promise<boolean>;

  /**
   * Manual urgency override by an operator. Closes the fail-safe loop: an incident that could
   * not be classified automatically (or that was misclassified) can be classified by a human.
   * Only transitions from PENDING_CLASSIFICATION or CLASSIFICATION_FAILED; returns whether it
   * transitioned so an already-classified incident is never overridden.
   */
  abstract setUrgency(
    id: string,
    urgency: Urgency,
  ): Promise<{ incident: Incident; transitioned: boolean }>;

  /** Incidents whose background work should have finished by `olderThan` (used by the reconciler). */
  abstract findStuck(olderThan: Date, limit: number): Promise<StuckIncidents>;

  /** Aggregated counts for the overview dashboard. */
  abstract counts(overdueBefore: Date): Promise<IncidentCounts>;
}

/** Zero-filled count records, so every known state is always present in the response. */
export function emptyCounts(): Omit<
  IncidentCounts,
  'overdueEscalations' | 'oldestPendingEscalationSince'
> {
  const zeros = <K extends string>(keys: readonly K[]) =>
    Object.fromEntries(keys.map((key) => [key, 0])) as Record<K, number>;
  return {
    total: 0,
    byStatus: zeros(INCIDENT_STATUSES),
    byUrgency: zeros([...URGENCIES, 'UNCLASSIFIED'] as const),
    byEscalationStatus: zeros(ESCALATION_STATUSES),
  };
}
