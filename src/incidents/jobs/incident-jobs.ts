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

/**
 * Port for scheduling background work. Abstract class so it doubles as the DI token.
 * Each method resolves to `true` if a job was scheduled, `false` if one was already waiting/running.
 */
export abstract class IncidentJobs {
  abstract enqueueEscalation(incidentId: string): Promise<boolean>;
  abstract enqueueClassificationRetry(incidentId: string): Promise<boolean>;
}

/**
 * Deterministic job ids (`escalate-<incidentId>`) make enqueueing idempotent: the reconciler or a
 * retried request can enqueue again without creating a second job while one is waiting or running.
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
    @InjectQueue(QUEUES.classification)
    private readonly classificationQueue: Queue<IncidentJobData>,
  ) {
    super();
  }

  enqueueEscalation(incidentId: string): Promise<boolean> {
    return this.enqueue(
      this.escalationQueue,
      'escalate',
      `escalate-${incidentId}`,
      incidentId,
      ESCALATION_JOB_OPTIONS,
    );
  }

  enqueueClassificationRetry(incidentId: string): Promise<boolean> {
    return this.enqueue(
      this.classificationQueue,
      'classify',
      `classify-${incidentId}`,
      incidentId,
      CLASSIFICATION_JOB_OPTIONS,
    );
  }

  /**
   * BullMQ silently ignores `add()` when a job with the same id still exists, *including* finished
   * jobs kept for inspection (removeOnComplete/removeOnFail). Without this check, an incident whose
   * earlier job ended while its DB state still says PENDING could never be re-enqueued and would
   * stay stuck. So: active job -> leave it; finished job -> replace it.
   */
  private async enqueue(
    queue: Queue<IncidentJobData>,
    name: string,
    jobId: string,
    incidentId: string,
    options: JobsOptions,
  ): Promise<boolean> {
    const existing = await queue.getJob(jobId);
    if (existing) {
      const state = await existing.getState();
      if (state !== 'completed' && state !== 'failed') return false; // waiting, delayed or active
      await existing.remove();
    }
    await queue.add(name, { incidentId }, { ...options, jobId });
    return true;
  }
}
