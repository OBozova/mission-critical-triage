export const REPORTER_ROLES = ['NURSE', 'PHYSICIAN', 'PARAMEDIC', 'OPERATOR', 'OTHER'] as const;
export type ReporterRole = (typeof REPORTER_ROLES)[number];

export const URGENCIES = ['URGENT', 'NORMAL', 'LOW'] as const;
export type Urgency = (typeof URGENCIES)[number];

/**
 * PENDING_CLASSIFICATION -> CLASSIFIED              (classifier answered)
 * PENDING_CLASSIFICATION -> CLASSIFICATION_FAILED   (all retries exhausted; escalated for manual triage)
 */
export const INCIDENT_STATUSES = ['PENDING_CLASSIFICATION', 'CLASSIFIED', 'CLASSIFICATION_FAILED'] as const;
export type IncidentStatus = (typeof INCIDENT_STATUSES)[number];

/**
 * NOT_REQUIRED -> PENDING -> SENT | FAILED
 * PENDING is entered when an incident is classified URGENT, or when classification failed for good
 * (fail-safe: an incident we could not classify might be urgent, so a human must look at it).
 */
export const ESCALATION_STATUSES = ['NOT_REQUIRED', 'PENDING', 'SENT', 'FAILED'] as const;
export type EscalationStatus = (typeof ESCALATION_STATUSES)[number];

export interface Reporter {
  /** Staff/employee identifier, not a patient identifier. */
  id: string;
  name: string;
  role: ReporterRole;
}

export interface Incident {
  id: string;
  reporter: Reporter;
  department: string;
  location: string | null;
  title: string;
  description: string;
  occurredAt: Date | null;
  status: IncidentStatus;
  urgency: Urgency | null;
  escalationStatus: EscalationStatus;
  classifiedAt: Date | null;
  escalatedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface NewIncident {
  reporter: Reporter;
  department: string;
  location?: string;
  title: string;
  description: string;
  occurredAt?: Date;
  idempotencyKey?: string;
}
