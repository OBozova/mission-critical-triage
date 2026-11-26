import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ClassificationError, Classifier } from '../classification/classifier';
import { withTimeout } from '../common/with-timeout';
import { Incident, NewIncident } from './domain/incident';
import {
  DuplicateIdempotencyKeyError,
  IncidentFilter,
  IncidentRepository,
  Pagination,
} from './domain/incident.repository';
import { IncidentJobs } from './jobs/incident-jobs';

export interface SubmitResult {
  incident: Incident;
  /** false when an earlier submission with the same Idempotency-Key was returned. */
  created: boolean;
}

/** Upper bound on how long the request path waits for the queue (Redis). */
const ENQUEUE_TIMEOUT_MS = 1_000;

@Injectable()
export class IncidentsService {
  private readonly logger = new Logger(IncidentsService.name);

  constructor(
    private readonly repository: IncidentRepository,
    private readonly classifier: Classifier,
    private readonly jobs: IncidentJobs,
  ) {}

  /**
   * Persist first, then enrich. A report is never lost because a downstream dependency is down:
   * if classification fails, the incident is stored as PENDING_CLASSIFICATION and retried in the
   * background. Escalation is only *enqueued* here; the webhook call happens in a worker.
   */
  async submit(input: Omit<NewIncident, 'idempotencyKey'>, idempotencyKey?: string): Promise<SubmitResult> {
    if (idempotencyKey) {
      const existing = await this.repository.findByIdempotencyKey(idempotencyKey);
      if (existing) return { incident: existing, created: false };
    }

    let incident: Incident;
    try {
      incident = await this.repository.create({ ...input, idempotencyKey });
    } catch (error) {
      // Two concurrent requests with the same key: the loser returns the winner's incident.
      if (error instanceof DuplicateIdempotencyKeyError && idempotencyKey) {
        const existing = await this.repository.findByIdempotencyKey(idempotencyKey);
        if (existing) return { incident: existing, created: false };
      }
      throw error;
    }

    try {
      incident = (await this.classify(incident.id)) ?? incident;
    } catch (error) {
      if (!(error instanceof ClassificationError)) throw error;
      this.logger.warn(`Classification failed for incident ${incident.id}, retrying in background: ${error.message}`);
      await this.enqueueSafely(() => this.jobs.enqueueClassificationRetry(incident.id), 'classification retry', incident.id);
    }

    return { incident, created: true };
  }

  /**
   * Classifies a PENDING_CLASSIFICATION incident and schedules escalation when URGENT.
   * Idempotent: already-classified incidents are returned unchanged. Returns null if not found.
   * @throws ClassificationError
   */
  async classify(incidentId: string): Promise<Incident | null> {
    const incident = await this.repository.findById(incidentId);
    if (!incident) return null;
    if (incident.status !== 'PENDING_CLASSIFICATION') return incident;

    const urgency = await this.classifier.classify({
      title: incident.title,
      description: incident.description,
    });
    const { incident: updated, transitioned } = await this.repository.markClassified(incidentId, urgency);

    if (transitioned && urgency === 'URGENT') {
      await this.enqueueSafely(() => this.jobs.enqueueEscalation(incidentId), 'escalation', incidentId);
    }
    return updated;
  }

  /**
   * Fail-safe: when the classifier stays unavailable, we cannot know the incident is *not* urgent,
   * so a human is alerted to triage it manually.
   */
  async handleClassificationExhausted(incidentId: string): Promise<void> {
    const transitioned = await this.repository.markClassificationFailed(incidentId);
    if (transitioned) {
      this.logger.error(`Classification exhausted for incident ${incidentId}; escalating for manual triage`);
      await this.enqueueSafely(() => this.jobs.enqueueEscalation(incidentId), 'escalation', incidentId);
    }
  }

  list(filter: IncidentFilter, pagination: Pagination) {
    return this.repository.list(filter, pagination);
  }

  async get(id: string): Promise<Incident> {
    const incident = await this.repository.findById(id);
    if (!incident) throw new NotFoundException(`Incident ${id} not found`);
    return incident;
  }

  /**
   * The incident state is already persisted (PENDING_*), so a failed enqueue is not fatal:
   * the reconciler re-enqueues stuck incidents. Bounded so a Redis outage can't stall requests.
   */
  private async enqueueSafely(enqueue: () => Promise<void>, what: string, incidentId: string): Promise<void> {
    try {
      await withTimeout(enqueue(), ENQUEUE_TIMEOUT_MS, `enqueue ${what}`);
    } catch (error) {
      this.logger.error(
        `Could not enqueue ${what} for incident ${incidentId}; reconciler will retry: ${(error as Error).message}`,
      );
    }
  }
}
