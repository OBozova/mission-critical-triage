import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { Job } from 'bullmq';
import { Notifier, toEscalationMessage } from '../../escalation/notifier';
import { IncidentRepository } from '../domain/incident.repository';
import { IncidentJobData, QUEUES } from './incident-jobs';

/**
 * Delivers escalations outside the request path. Throwing makes BullMQ retry with backoff;
 * once all attempts are used the incident is marked FAILED so it is visible in the overview.
 */
@Processor(QUEUES.escalation)
export class EscalationProcessor extends WorkerHost {
  private readonly logger = new Logger(EscalationProcessor.name);

  constructor(
    private readonly repository: IncidentRepository,
    private readonly notifier: Notifier,
  ) {
    super();
  }

  async process(job: Job<IncidentJobData>): Promise<void> {
    const incident = await this.repository.findById(job.data.incidentId);
    if (!incident) {
      this.logger.warn(`Escalation skipped: incident ${job.data.incidentId} no longer exists`);
      return;
    }
    if (incident.escalationStatus !== 'PENDING') return; // already delivered or not needed

    await this.notifier.notify(toEscalationMessage(incident));
    await this.repository.markEscalation(incident.id, 'SENT');
    this.logger.log(`Escalation sent for incident ${incident.id}`);
  }

  @OnWorkerEvent('failed')
  async onFailed(job: Job<IncidentJobData> | undefined, error: Error): Promise<void> {
    if (!job) return;
    const maxAttempts = job.opts.attempts ?? 1;
    if (job.attemptsMade < maxAttempts) {
      this.logger.warn(
        `Escalation attempt ${job.attemptsMade}/${maxAttempts} failed for ${job.data.incidentId}: ${error.message}`,
      );
      return;
    }
    this.logger.error(
      `Escalation FAILED permanently for incident ${job.data.incidentId}: ${error.message}`,
    );
    try {
      await this.repository.markEscalation(job.data.incidentId, 'FAILED');
    } catch (markError) {
      this.logger.error(
        `Could not mark escalation FAILED for ${job.data.incidentId}: ${(markError as Error).message}`,
      );
    }
  }
}
