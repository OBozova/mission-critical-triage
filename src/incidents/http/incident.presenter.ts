import { Incident } from '../domain/incident';

/** Overview rows: no free text and no reporter name (data minimisation for list views). */
export function toIncidentSummary(incident: Incident) {
  return {
    id: incident.id,
    department: incident.department,
    location: incident.location,
    reporterRole: incident.reporter.role,
    status: incident.status,
    urgency: incident.urgency,
    escalationStatus: incident.escalationStatus,
    createdAt: incident.createdAt.toISOString(),
    classifiedAt: incident.classifiedAt?.toISOString() ?? null,
  };
}

export function toIncidentDetail(incident: Incident) {
  return {
    id: incident.id,
    reporter: incident.reporter,
    department: incident.department,
    location: incident.location,
    title: incident.title,
    description: incident.description,
    occurredAt: incident.occurredAt?.toISOString() ?? null,
    status: incident.status,
    urgency: incident.urgency,
    escalationStatus: incident.escalationStatus,
    createdAt: incident.createdAt.toISOString(),
    updatedAt: incident.updatedAt.toISOString(),
    classifiedAt: incident.classifiedAt?.toISOString() ?? null,
    escalatedAt: incident.escalatedAt?.toISOString() ?? null,
  };
}
