import { InjectQueue } from '@nestjs/bullmq';
import { Injectable } from '@nestjs/common';
import { JobsOptions, Queue } from 'bullmq';

export const QUEUES = {
  classification: 'incident-classification',
  escalation: 'incident-escalation',
} as const;

export interface IncidentJobData {
  incidentId: string;
}

/** Port for scheduling background work. Abstract class so it doubles as the DI token. */
export abstract class IncidentJobs {
  abstract enqueueEscalation(incidentId: string): Promise<void>;
  abstract enqueueClassificationRetry(incidentId: string): Promise<void>;
}

/**
 * Deterministic job ids (`escalate-<incidentId>`) make enqueueing idempotent: the reconciler or a
 * retried request can enqueue again without creating a second notification while a job exists.
 */
export const ESCALATION_JOB_OPTIONS: JobsOptions = {
  attempts: 8, // ~1s, 2s, 4s ... ~2 min total with exponential backoff
  backoff: { type: 'exponential', delay: 1_000 },
  removeOnComplete: { count: 1_000 },
  removeOnFail: { count: 5_000 },
};

export const CLASSIFICATION_JOB_OPTIONS: JobsOptions = {
  attempts: 6, // ~2s, 4s, 8s ... ~1 min, after which we fail safe to manual triage
  backoff: { type: 'exponential', delay: 2_000 },
  delay: 2_000,
  removeOnComplete: { count: 1_000 },
  removeOnFail: { count: 5_000 },
};

@Injectable()
export class BullMqIncidentJobs extends IncidentJobs {
  constructor(
    @InjectQueue(QUEUES.escalation) private readonly escalationQueue: Queue<IncidentJobData>,
    @InjectQueue(QUEUES.classification) private readonly classificationQueue: Queue<IncidentJobData>,
  ) {
    super();
  }

  async enqueueEscalation(incidentId: string): Promise<void> {
    await this.escalationQueue.add('escalate', { incidentId }, {
      ...ESCALATION_JOB_OPTIONS,
      jobId: `escalate-${incidentId}`,
    });
  }

  async enqueueClassificationRetry(incidentId: string): Promise<void> {
    await this.classificationQueue.add('classify', { incidentId }, {
      ...CLASSIFICATION_JOB_OPTIONS,
      jobId: `classify-${incidentId}`,
    });
  }
}
