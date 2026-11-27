import { Incident } from '../incidents/domain/incident';

export type EscalationReason = 'CLASSIFIED_URGENT' | 'MANUAL_TRIAGE_REQUIRED';

/**
 * What leaves the system on escalation. Deliberately excludes the free-text description, title
 * and reporter name: chat tools like Slack/Teams are not an appropriate place for health data.
 * Responders follow the incident id back into the (access-controlled) triage system.
 */
export interface EscalationMessage {
  incidentId: string;
  reason: EscalationReason;
  urgency: Incident['urgency'];
  department: string;
  location: string | null;
  reporterRole: Incident['reporter']['role'];
  reportedAt: string;
}

export class NotificationError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'NotificationError';
  }
}

/** Port for the escalation destination (Slack/Teams/control-room webhook). */
export abstract class Notifier {
  /** @throws NotificationError */
  abstract notify(message: EscalationMessage): Promise<void>;
}

export function toEscalationMessage(incident: Incident): EscalationMessage {
  return {
    incidentId: incident.id,
    reason:
      incident.status === 'CLASSIFICATION_FAILED' ? 'MANUAL_TRIAGE_REQUIRED' : 'CLASSIFIED_URGENT',
    urgency: incident.urgency,
    department: incident.department,
    location: incident.location,
    reporterRole: incident.reporter.role,
    reportedAt: incident.createdAt.toISOString(),
  };
}
