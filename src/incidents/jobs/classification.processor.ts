import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { Job } from 'bullmq';
import { IncidentsService } from '../incidents.service';
import { IncidentJobData, QUEUES } from './incident-jobs';

/** Retries classification for incidents whose inline classification failed. */
@Processor(QUEUES.classification)
export class ClassificationProcessor extends WorkerHost {
  private readonly logger = new Logger(ClassificationProcessor.name);

  constructor(private readonly incidents: IncidentsService) {
    super();
  }

  async process(job: Job<IncidentJobData>): Promise<void> {
    // Throws ClassificationError on failure -> BullMQ retries with backoff.
    await this.incidents.classify(job.data.incidentId);
  }

  @OnWorkerEvent('failed')
  async onFailed(job: Job<IncidentJobData> | undefined, error: Error): Promise<void> {
    if (!job) return;
    const maxAttempts = job.opts.attempts ?? 1;
    if (job.attemptsMade < maxAttempts) {
      this.logger.warn(
        `Classification attempt ${job.attemptsMade}/${maxAttempts} failed for ${job.data.incidentId}: ${error.message}`,
      );
      return;
    }
    try {
      await this.incidents.handleClassificationExhausted(job.data.incidentId);
    } catch (handleError) {
      this.logger.error(
        `Could not fail-safe incident ${job.data.incidentId}: ${(handleError as Error).message}`,
      );
    }
  }
}
