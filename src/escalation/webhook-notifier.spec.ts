import { AppConfig } from '../config/app-config';
import { EscalationMessage, NotificationError } from './notifier';
import { WebhookNotifier, formatText } from './webhook-notifier';

const config = {
  escalationWebhookUrl: 'http://hooks.test/incident',
  escalationTimeoutMs: 50,
} as AppConfig;
const message: EscalationMessage = {
  incidentId: '7d6f3c1e-0000-4000-8000-000000000001',
  reason: 'CLASSIFIED_URGENT',
  urgency: 'URGENT',
  department: 'ICU',
  location: 'Bed 4',
  reporterRole: 'NURSE',
  reportedAt: '2026-01-15T08:30:00.000Z',
};

describe('WebhookNotifier', () => {
  let fetchMock: jest.SpyInstance;
  const notifier = new WebhookNotifier(config);

  beforeEach(() => {
    fetchMock = jest.spyOn(globalThis, 'fetch');
  });

  afterEach(() => fetchMock.mockRestore());

  it('posts a Slack-compatible text plus structured data with an idempotency key', async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 200 }));

    await notifier.notify(message);

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://hooks.test/incident');
    expect(init.headers['idempotency-key']).toBe(`incident-${message.incidentId}`);
    const body = JSON.parse(init.body);
    expect(body.incident).toEqual(message);
    expect(body.text).toContain('URGENT incident reported in ICU (Bed 4)');
  });

  it('throws NotificationError on non-2xx so the job is retried', async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 502 }));
    await expect(notifier.notify(message)).rejects.toThrow(
      new NotificationError('Escalation webhook responded with HTTP 502'),
    );
  });

  it('throws NotificationError when the destination is unreachable', async () => {
    fetchMock.mockRejectedValue(new TypeError('fetch failed'));
    await expect(notifier.notify(message)).rejects.toBeInstanceOf(NotificationError);
  });

  it('words manual-triage escalations differently', () => {
    expect(
      formatText({ ...message, reason: 'MANUAL_TRIAGE_REQUIRED', urgency: null, location: null }),
    ).toContain('manual triage required in ICU.');
  });
});
