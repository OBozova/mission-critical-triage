import {
  Inject,
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from '@nestjs/common';
import { APP_CONFIG, AppConfig } from '../../config/app-config';
import { IncidentRepository } from '../domain/incident.repository';
import { IncidentJobs } from './incident-jobs';

/**
 * Safety net for the gap between the database and the queue: if the DB write succeeded but the
 * enqueue did not (Redis down, process crash), the incident stays PENDING_* and is picked up here.
 * Safe to run on every instance because job ids are deterministic (enqueue is idempotent).
 * A transactional outbox would close the gap fully; see README.
 */
@Injectable()
export class IncidentReconciler implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(IncidentReconciler.name);
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(
    private readonly repository: IncidentRepository,
    private readonly jobs: IncidentJobs,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  onApplicationBootstrap(): void {
    if (this.config.reconcileIntervalMs <= 0) return;
    this.timer = setInterval(() => void this.reconcile(), this.config.reconcileIntervalMs);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    clearInterval(this.timer);
  }

  async reconcile(): Promise<{ classification: number; escalation: number }> {
    if (this.running) return { classification: 0, escalation: 0 };
    this.running = true;
    try {
      const olderThan = new Date(Date.now() - Math.max(this.config.reconcileIntervalMs, 10_000));
      const stuck = await this.repository.findStuck(olderThan, 100);
      // Count only jobs that were actually (re)scheduled; incidents whose job is still in backoff
      // are not stuck, merely slow, and are left alone.
      const counts = { classification: 0, escalation: 0 };
      for (const id of stuck.pendingClassification) {
        if (await this.jobs.enqueueClassificationRetry(id)) counts.classification++;
      }
      for (const id of stuck.pendingEscalation) {
        if (await this.jobs.enqueueEscalation(id)) counts.escalation++;
      }

      if (counts.classification || counts.escalation) {
        this.logger.warn(`Re-enqueued stuck incidents: ${JSON.stringify(counts)}`);
      }
      return counts;
    } catch (error) {
      this.logger.error(`Reconciliation failed: ${(error as Error).message}`);
      return { classification: 0, escalation: 0 };
    } finally {
      this.running = false;
    }
  }
}
