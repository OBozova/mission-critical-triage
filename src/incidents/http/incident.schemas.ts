import { z } from 'zod';
import { INCIDENT_STATUSES, REPORTER_ROLES, URGENCIES } from '../domain/incident';

const text = (min: number, max: number) => z.string().trim().min(min).max(max);

/** `.strict()` rejects unknown fields instead of silently dropping them. */
export const createIncidentSchema = z
  .object({
    reporter: z
      .object({
        id: z
          .string()
          .trim()
          .regex(
            /^[A-Za-z0-9._-]{2,64}$/,
            'must be 2-64 characters: letters, digits, ".", "_" or "-"',
          ),
        name: text(2, 120),
        role: z.enum(REPORTER_ROLES),
      })
      .strict(),
    department: text(2, 100),
    location: text(1, 200).optional(),
    title: text(5, 200),
    description: text(10, 5_000),
    occurredAt: z
      .string()
      .datetime({
        offset: true,
        message: 'must be an ISO-8601 date-time, e.g. 2026-01-31T14:05:00Z',
      })
      .transform((value) => new Date(value))
      // Small allowance for clock skew between client and server.
      .refine((date) => date.getTime() <= Date.now() + 60_000, 'cannot be in the future')
      .optional(),
  })
  .strict();

export type CreateIncidentBody = z.output<typeof createIncidentSchema>;

export const listIncidentsQuerySchema = z
  .object({
    status: z.enum(INCIDENT_STATUSES).optional(),
    urgency: z.enum(URGENCIES).optional(),
    department: text(1, 100).optional(),
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(100).default(20),
  })
  .strict();

export type ListIncidentsQuery = z.output<typeof listIncidentsQuerySchema>;

/** Operator override of urgency (manual classification). */
export const setUrgencySchema = z
  .object({
    urgency: z.enum(URGENCIES),
  })
  .strict();

export type SetUrgencyBody = z.output<typeof setUrgencySchema>;

export const idempotencyKeySchema = z
  .string()
  .regex(
    /^[A-Za-z0-9_-]{8,128}$/,
    'Idempotency-Key must be 8-128 characters: letters, digits, "_" or "-"',
  )
  .optional();
