import { EscalationStatus, Incident, IncidentStatus, NewIncident, Urgency } from './incident';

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

  /** Incidents whose background work should have finished by `olderThan` (used by the reconciler). */
  abstract findStuck(olderThan: Date, limit: number): Promise<StuckIncidents>;
}
