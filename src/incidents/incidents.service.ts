import { ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ClassificationError, Classifier } from '../classification/classifier';
import { withTimeout } from '../common/with-timeout';
import { Incident, NewIncident, Urgency } from './domain/incident';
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

/** After this long a background enqueue is logged as failed (the reconciler retries it). */
const ENQUEUE_TIMEOUT_MS = 5_000;

/** A PENDING escalation older than this is reported as overdue in the summary. */
export const ESCALATION_OVERDUE_MS = 60_000;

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
  async submit(
    input: Omit<NewIncident, 'idempotencyKey'>,
    idempotencyKey?: string,
  ): Promise<SubmitResult> {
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
      this.logger.warn(
        `Classification failed for incident ${incident.id}, retrying in background: ${error.message}`,
      );
      this.enqueueInBackground(
        () => this.jobs.enqueueClassificationRetry(incident.id),
        'classification retry',
        incident.id,
      );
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
    const { incident: updated, transitioned } = await this.repository.markClassified(
      incidentId,
      urgency,
    );

    if (transitioned && urgency === 'URGENT') {
      this.enqueueInBackground(
        () => this.jobs.enqueueEscalation(incidentId),
        'escalation',
        incidentId,
      );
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
      this.logger.error(
        `Classification exhausted for incident ${incidentId}; escalating for manual triage`,
      );
      this.enqueueInBackground(
        () => this.jobs.enqueueEscalation(incidentId),
        'escalation',
        incidentId,
      );
    }
  }

  list(filter: IncidentFilter, pagination: Pagination) {
    return this.repository.list(filter, pagination);
  }

  /**
   * Counts for the overview, plus what needs a human now: failed escalations and escalations that
   * have been PENDING longer than `ESCALATION_OVERDUE_MS` (worker down, webhook failing, Redis lost).
   */
  /**
   * Manual urgency override by an operator. Closes the fail-safe loop for incidents the
   * classifier could not handle: a human sets the urgency and, when URGENT, an escalation is
   * enqueued exactly as it would be from automatic classification.
   */
  async setUrgency(id: string, urgency: Urgency): Promise<Incident> {
    const existing = await this.repository.findById(id);
    if (!existing) throw new NotFoundException(`Incident ${id} not found`);

    const { incident, transitioned } = await this.repository.setUrgency(id, urgency);
    if (!transitioned) {
      throw new ConflictException(
        `Incident ${id} is already classified; its urgency cannot be overridden`,
      );
    }

    if (urgency === 'URGENT') {
      this.enqueueInBackground(() => this.jobs.enqueueEscalation(id), 'escalation', id);
    }
    return incident;
  }

  async summary() {
    const counts = await this.repository.counts(new Date(Date.now() - ESCALATION_OVERDUE_MS));
    const { overdueEscalations, oldestPendingEscalationSince, ...totals } = counts;
    return {
      ...totals,
      attention: {
        escalationsFailed: counts.byEscalationStatus.FAILED,
        escalationsOverdue: overdueEscalations,
        oldestPendingEscalationSince: oldestPendingEscalationSince?.toISOString() ?? null,
        classificationsFailed: counts.byStatus.CLASSIFICATION_FAILED,
      },
    };
  }

  async get(id: string): Promise<Incident> {
    const incident = await this.repository.findById(id);
    if (!incident) throw new NotFoundException(`Incident ${id} not found`);
    return incident;
  }

  /**
   * Operator action after the escalation destination is fixed: FAILED -> PENDING and re-queue.
   * Only FAILED escalations qualify, so this can never cause a second alert for one that was
   * already delivered or is still being retried.
   */
  async retryEscalation(id: string): Promise<Incident> {
    const incident = await this.get(id);
    if (!(await this.repository.requeueFailedEscalation(id))) {
      throw new ConflictException(
        `Escalation is ${incident.escalationStatus}; only FAILED escalations can be retried`,
      );
    }
    this.logger.warn(`Escalation retry requested by an operator for incident ${id}`);
    this.enqueueInBackground(() => this.jobs.enqueueEscalation(id), 'escalation', id);
    return this.get(id);
  }

  /**
   * Fire-and-forget: the caller never waits on the queue, so escalation cannot delay the response,
   * not even by a Redis round trip. This is safe because the intent is already committed in the
   * database (escalationStatus PENDING / status PENDING_CLASSIFICATION acts as an outbox): if the
   * enqueue fails or the process dies, the reconciler re-enqueues the incident.
   */
  private enqueueInBackground(
    enqueue: () => Promise<boolean>,
    what: string,
    incidentId: string,
  ): void {
    let pending: Promise<boolean>;
    try {
      pending = enqueue();
    } catch (error) {
      pending = Promise.reject(error);
    }
    withTimeout(pending, ENQUEUE_TIMEOUT_MS, `enqueue ${what}`).catch((error: unknown) => {
      this.logger.error(
        `Could not enqueue ${what} for incident ${incidentId}; reconciler will retry: ${(error as Error).message}`,
      );
    });
  }
}
