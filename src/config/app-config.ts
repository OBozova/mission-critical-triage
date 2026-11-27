import { z } from 'zod';

/**
 * api    - HTTP only: validates, stores, classifies inline and enqueues jobs; processes no jobs.
 * worker - no HTTP server: runs the queue workers and the reconciler.
 * all    - both in one process (local development, small deployments).
 */
export const PROCESS_ROLES = ['all', 'api', 'worker'] as const;
export type ProcessRole = (typeof PROCESS_ROLES)[number];

/**
 * Environment is validated once at boot. A misconfigured service should refuse to start
 * rather than fail on the first incident that comes in.
 */
const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PROCESS_ROLE: z.enum(PROCESS_ROLES).default('all'),
    PORT: z.coerce.number().int().positive().default(3000),
    // Read by Prisma itself; validated here so a missing value fails at boot, not on first query.
    DATABASE_URL: z
      .string()
      .regex(/^postgres(ql)?:\/\//, 'must be a postgresql:// connection string'),
    REDIS_HOST: z.string().min(1).default('localhost'),
    REDIS_PORT: z.coerce.number().int().positive().default(6379),
    CLASSIFIER_URL: z.string().url(),
    CLASSIFIER_TIMEOUT_MS: z.coerce.number().int().positive().default(3000),
    ESCALATION_WEBHOOK_URL: z.string().url(),
    ESCALATION_TIMEOUT_MS: z.coerce.number().int().positive().default(5000),
    RECONCILE_INTERVAL_MS: z.coerce.number().int().min(0).default(30_000),
    API_KEY: z.string().min(16, 'API_KEY must be at least 16 characters').optional(),
    RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(0).default(120),
  })
  .refine((env) => env.NODE_ENV !== 'production' || env.PROCESS_ROLE === 'worker' || env.API_KEY, {
    message: 'API_KEY is required when NODE_ENV=production (except for PROCESS_ROLE=worker)',
    path: ['API_KEY'],
  });

export interface AppConfig {
  nodeEnv: 'development' | 'test' | 'production';
  processRole: ProcessRole;
  port: number;
  redis: { host: string; port: number };
  classifierUrl: string;
  classifierTimeoutMs: number;
  escalationWebhookUrl: string;
  escalationTimeoutMs: number;
  /** 0 disables the background reconciler. */
  reconcileIntervalMs: number;
  /** When undefined, API-key authentication is disabled (development only). */
  apiKey?: string;
  /** Requests per minute per client IP; 0 disables rate limiting. */
  rateLimitPerMinute: number;
}

export const APP_CONFIG = Symbol('APP_CONFIG');

export function loadConfig(env: NodeJS.ProcessEnv): AppConfig {
  const result = envSchema.safeParse(env);
  if (!result.success) {
    const problems = result.error.issues
      .map((issue) => `  - ${issue.path.join('.')}: ${issue.message}`)
      .join('\n');
    throw new Error(`Invalid environment configuration:\n${problems}`);
  }
  const e = result.data;
  return {
    nodeEnv: e.NODE_ENV,
    processRole: e.PROCESS_ROLE,
    port: e.PORT,
    redis: { host: e.REDIS_HOST, port: e.REDIS_PORT },
    classifierUrl: e.CLASSIFIER_URL.replace(/\/+$/, ''),
    classifierTimeoutMs: e.CLASSIFIER_TIMEOUT_MS,
    escalationWebhookUrl: e.ESCALATION_WEBHOOK_URL,
    escalationTimeoutMs: e.ESCALATION_TIMEOUT_MS,
    reconcileIntervalMs: e.RECONCILE_INTERVAL_MS,
    apiKey: e.API_KEY,
    rateLimitPerMinute: e.RATE_LIMIT_PER_MINUTE,
  };
}
