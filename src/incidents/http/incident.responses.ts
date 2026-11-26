import { z } from 'zod';
import {
  ESCALATION_STATUSES,
  INCIDENT_STATUSES,
  REPORTER_ROLES,
  URGENCIES,
} from '../domain/incident';

/**
 * Response contracts. They feed the OpenAPI document and are checked against the real presenter
 * output in tests (`.strict()`), so the documentation cannot drift from what the API returns.
 */

const timestamp = z.string().datetime();

export const errorResponseSchema = z
  .object({
    statusCode: z.number().int(),
    error: z.string(),
    message: z.string(),
    details: z
      .array(z.object({ field: z.string(), message: z.string(), code: z.string() }).strict())
      .optional(),
  })
  .strict();

export const incidentDetailSchema = z
  .object({
    id: z.string().uuid(),
    reporter: z.object({ id: z.string(), name: z.string(), role: z.enum(REPORTER_ROLES) }).strict(),
    department: z.string(),
    location: z.string().nullable(),
    title: z.string(),
    description: z.string(),
    occurredAt: timestamp.nullable(),
    status: z.enum(INCIDENT_STATUSES),
    urgency: z.enum(URGENCIES).nullable(),
    escalationStatus: z.enum(ESCALATION_STATUSES),
    createdAt: timestamp,
    updatedAt: timestamp,
    classifiedAt: timestamp.nullable(),
    escalatedAt: timestamp.nullable(),
  })
  .strict();

/** Overview row: no free text and no reporter name. */
export const incidentSummarySchema = z
  .object({
    id: z.string().uuid(),
    department: z.string(),
    location: z.string().nullable(),
    reporterRole: z.enum(REPORTER_ROLES),
    status: z.enum(INCIDENT_STATUSES),
    urgency: z.enum(URGENCIES).nullable(),
    escalationStatus: z.enum(ESCALATION_STATUSES),
    createdAt: timestamp,
    classifiedAt: timestamp.nullable(),
  })
  .strict();

export const incidentListSchema = z
  .object({
    data: z.array(incidentSummarySchema),
    meta: z
      .object({
        page: z.number().int(),
        pageSize: z.number().int(),
        total: z.number().int(),
        totalPages: z.number().int(),
      })
      .strict(),
  })
  .strict();

const countsOf = <T extends readonly [string, ...string[]]>(keys: T) =>
  z
    .object(
      Object.fromEntries(keys.map((key) => [key, z.number().int()])) as {
        [K in T[number]]: z.ZodNumber;
      },
    )
    .strict();

export const incidentStatsSchema = z
  .object({
    total: z.number().int(),
    byStatus: countsOf(INCIDENT_STATUSES),
    byUrgency: countsOf([...URGENCIES, 'UNCLASSIFIED'] as const),
    byEscalationStatus: countsOf(ESCALATION_STATUSES),
    attention: z
      .object({
        escalationsFailed: z.number().int(),
        escalationsOverdue: z.number().int(),
        oldestPendingEscalationSince: timestamp.nullable(),
        classificationsFailed: z.number().int(),
      })
      .strict(),
  })
  .strict();
