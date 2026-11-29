import {
  extendZodWithOpenApi,
  OpenAPIRegistry,
  OpenApiGeneratorV3,
  ResponseConfig,
} from '@asteasolutions/zod-to-openapi';
import { z, ZodTypeAny } from 'zod';
import {
  errorResponseSchema,
  incidentDetailSchema,
  incidentListSchema,
  incidentStatsSchema,
} from '../incidents/http/incident.responses';
import {
  createIncidentSchema,
  idempotencyKeySchema,
  listIncidentsQuerySchema,
  setUrgencySchema,
} from '../incidents/http/incident.schemas';

extendZodWithOpenApi(z);

/**
 * Builds the OpenAPI 3 document from the same Zod schemas that validate requests and describe
 * responses, so the contract and the implementation cannot drift apart.
 */
export function buildOpenApiDocument() {
  const registry = new OpenAPIRegistry();
  registry.registerComponent('securitySchemes', 'ApiKey', {
    type: 'apiKey',
    in: 'header',
    name: 'x-api-key',
  });

  const ErrorResponse = registry.register('Error', errorResponseSchema);
  const IncidentDetail = registry.register('IncidentDetail', incidentDetailSchema);
  const IncidentList = registry.register('IncidentList', incidentListSchema);
  const IncidentStats = registry.register('IncidentStats', incidentStatsSchema);
  const NewIncident = registry.register('NewIncident', createIncidentSchema);

  const json = (schema: ZodTypeAny, description: string): ResponseConfig => ({
    description,
    content: { 'application/json': { schema } },
  });
  const error = (description: string) => json(ErrorResponse, description);
  const common = {
    401: error('Missing or invalid API key'),
    429: error('Rate limit exceeded; see the Retry-After header'),
  };
  const security = [{ ApiKey: [] }];

  registry.registerPath({
    method: 'post',
    path: '/incidents',
    tags: ['Incidents'],
    summary: 'Submit an incident',
    description:
      'Stores the incident, classifies its urgency via the external classifier and, when URGENT, ' +
      'schedules an escalation in the background. Never waits for the escalation. If the ' +
      'classifier is unavailable the incident is still accepted (PENDING_CLASSIFICATION) and ' +
      'classified in the background.',
    security,
    request: {
      headers: z.object({
        'Idempotency-Key': idempotencyKeySchema.openapi({
          description:
            'Replaying a key returns the original incident (200) instead of a duplicate.',
        }),
      }),
      body: { required: true, content: { 'application/json': { schema: NewIncident } } },
    },
    responses: {
      201: json(IncidentDetail, 'Incident created (Location header points to it)'),
      200: json(IncidentDetail, 'Replay of an earlier request with the same Idempotency-Key'),
      400: error('Validation failed; `details` lists every invalid field'),
      ...common,
      413: error('Request body larger than 32 KB'),
      415: error('Content-Type is not application/json'),
    },
  });

  registry.registerPath({
    method: 'get',
    path: '/incidents',
    tags: ['Incidents'],
    summary: 'Overview of incidents (newest first)',
    description: 'List rows omit the free-text description and the reporter name.',
    security,
    request: { query: listIncidentsQuerySchema },
    responses: {
      200: json(IncidentList, 'A page of incidents'),
      400: error('Invalid query'),
      ...common,
    },
  });

  registry.registerPath({
    method: 'get',
    path: '/incidents/summary',
    tags: ['Incidents'],
    summary: 'Counts per state and what needs attention',
    security,
    responses: { 200: json(IncidentStats, 'Dashboard counts'), ...common },
  });

  registry.registerPath({
    method: 'get',
    path: '/incidents/{id}',
    tags: ['Incidents'],
    summary: 'Full detail of one incident',
    security,
    request: { params: z.object({ id: z.string().uuid() }) },
    responses: {
      200: json(IncidentDetail, 'The incident'),
      400: error('Malformed id'),
      404: error('Incident not found'),
      ...common,
    },
  });

  registry.registerPath({
    method: 'patch',
    path: '/incidents/{id}/urgency',
    tags: ['Incidents'],
    summary: 'Operator override of urgency (manual classification)',
    description:
      'Sets the urgency manually, closing the fail-safe loop for incidents the classifier ' +
      'could not handle. Only transitions from PENDING_CLASSIFICATION or CLASSIFICATION_FAILED. ' +
      'When URGENT, an escalation is enqueued exactly as from automatic classification.',
    security,
    request: {
      params: z.object({ id: z.string().uuid() }),
      body: {
        required: true,
        content: { 'application/json': { schema: setUrgencySchema.openapi('SetUrgency') } },
      },
    },
    responses: {
      200: json(IncidentDetail, 'Urgency overridden; escalation enqueued when URGENT'),
      400: error('Invalid urgency value'),
      404: error('Incident not found'),
      409: error('Incident is already classified'),
      ...common,
    },
  });

  registry.registerPath({
    method: 'post',
    path: '/incidents/{id}/escalation/retry',
    tags: ['Incidents'],
    summary: 'Re-send a FAILED escalation (operator action)',
    description:
      'For use after the escalation destination has been fixed. Only FAILED escalations can be ' +
      'retried, so this can never cause a second alert for a delivered or in-flight escalation.',
    security,
    request: { params: z.object({ id: z.string().uuid() }) },
    responses: {
      202: json(IncidentDetail, 'Escalation re-queued (escalationStatus PENDING)'),
      400: error('Malformed id'),
      404: error('Incident not found'),
      409: error('Escalation is not FAILED'),
      ...common,
    },
  });

  for (const [path, summary] of [
    ['/health', 'Liveness'],
    ['/health/ready', 'Readiness (database reachable)'],
  ] as const) {
    registry.registerPath({
      method: 'get',
      path,
      tags: ['Health'],
      summary,
      responses: {
        200: json(z.object({ status: z.literal('ok') }), 'Healthy'),
        ...(path === '/health/ready' ? { 503: error('Database unreachable') } : {}),
      },
    });
  }

  return new OpenApiGeneratorV3(registry.definitions).generateDocument({
    openapi: '3.0.3',
    info: {
      title: 'Mission-Critical Triage & Incident API',
      version: '1.0.0',
      description:
        'Healthcare incident intake with external urgency classification and non-blocking ' +
        'escalation of urgent incidents.',
    },
  });
}
