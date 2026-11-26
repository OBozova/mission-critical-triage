import { ClassificationError, ClassificationInput, Classifier } from '../../src/classification/classifier';
import { EscalationMessage, Notifier } from '../../src/escalation/notifier';
import { Urgency } from '../../src/incidents/domain/incident';
import { IncidentJobs } from '../../src/incidents/jobs/incident-jobs';

export class FakeClassifier extends Classifier {
  readonly calls: ClassificationInput[] = [];
  private result: Urgency | ClassificationError = 'NORMAL';

  willReturn(urgency: Urgency): this {
    this.result = urgency;
    return this;
  }

  willFail(message = 'Classifier responded with HTTP 503'): this {
    this.result = new ClassificationError(message);
    return this;
  }

  async classify(input: ClassificationInput): Promise<Urgency> {
    this.calls.push(input);
    if (this.result instanceof Error) throw this.result;
    return this.result;
  }
}

export class FakeIncidentJobs extends IncidentJobs {
  readonly escalations: string[] = [];
  readonly classificationRetries: string[] = [];
  private failure?: Error;
  private hanging = false;

  failWith(error: Error): this {
    this.failure = error;
    return this;
  }

  /** Simulates an unresponsive Redis: enqueue calls never settle. */
  hang(): this {
    this.hanging = true;
    return this;
  }

  async enqueueEscalation(incidentId: string): Promise<void> {
    this.escalations.push(incidentId);
    return this.outcome();
  }

  async enqueueClassificationRetry(incidentId: string): Promise<void> {
    this.classificationRetries.push(incidentId);
    return this.outcome();
  }

  private outcome(): Promise<void> {
    if (this.hanging) return new Promise<void>(() => undefined);
    if (this.failure) return Promise.reject(this.failure);
    return Promise.resolve();
  }
}

export class FakeNotifier extends Notifier {
  readonly sent: EscalationMessage[] = [];
  private failure?: Error;

  failWith(error: Error): this {
    this.failure = error;
    return this;
  }

  async notify(message: EscalationMessage): Promise<void> {
    if (this.failure) throw this.failure;
    this.sent.push(message);
  }
}

export function validIncidentPayload(overrides: Record<string, unknown> = {}) {
  return {
    reporter: { id: 'EMP-10423', name: 'Sanne de Vries', role: 'NURSE' },
    department: 'Emergency Department',
    location: 'Trauma bay 2',
    title: 'Defibrillator failed self-test',
    description: 'The defibrillator in trauma bay 2 shows a battery error during the morning self-test.',
    occurredAt: '2026-01-15T08:30:00Z',
    ...overrides,
  };
}
