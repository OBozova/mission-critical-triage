import { Inject, Injectable } from '@nestjs/common';
import { APP_CONFIG, AppConfig } from '../config/app-config';
import { EscalationMessage, NotificationError, Notifier } from './notifier';

/**
 * Posts a Slack/Teams-compatible payload (`text`) plus structured data for machine consumers.
 * Sends an Idempotency-Key so a receiver can de-duplicate: delivery is at-least-once.
 */
@Injectable()
export class WebhookNotifier extends Notifier {
  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {
    super();
  }

  async notify(message: EscalationMessage): Promise<void> {
    let response: Response;
    try {
      response = await fetch(this.config.escalationWebhookUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'idempotency-key': `incident-${message.incidentId}`,
        },
        body: JSON.stringify({ text: formatText(message), incident: message }),
        signal: AbortSignal.timeout(this.config.escalationTimeoutMs),
      });
    } catch (error) {
      throw new NotificationError('Escalation webhook is unreachable or timed out', {
        cause: error,
      });
    }
    if (!response.ok) {
      throw new NotificationError(`Escalation webhook responded with HTTP ${response.status}`);
    }
  }
}

export function formatText(m: EscalationMessage): string {
  const where = m.location ? `${m.department} (${m.location})` : m.department;
  const headline =
    m.reason === 'MANUAL_TRIAGE_REQUIRED'
      ? `:warning: Incident could not be classified automatically - manual triage required in ${where}.`
      : `:rotating_light: URGENT incident reported in ${where}.`;
  return `${headline} Incident ID: ${m.incidentId} (reported ${m.reportedAt}). Open the triage system for details.`;
}
