import { loadConfig } from './app-config';

const base = {
  DATABASE_URL: 'postgresql://triage:triage@postgres:5432/triage',
  CLASSIFIER_URL: 'http://classifier:4001/',
  ESCALATION_WEBHOOK_URL: 'http://hooks:4002/webhook',
};

describe('loadConfig', () => {
  it('applies defaults and normalises URLs', () => {
    expect(loadConfig(base)).toMatchObject({
      nodeEnv: 'development',
      port: 3000,
      redis: { host: 'localhost', port: 6379 },
      classifierUrl: 'http://classifier:4001',
      classifierTimeoutMs: 3000,
      apiKey: undefined,
      rateLimitPerMinute: 120,
    });
  });

  it('refuses to start without required settings', () => {
    expect(() => loadConfig({})).toThrow(
      /DATABASE_URL[\s\S]*CLASSIFIER_URL[\s\S]*ESCALATION_WEBHOOK_URL/,
    );
  });

  it('rejects a DATABASE_URL that is not PostgreSQL', () => {
    expect(() => loadConfig({ ...base, DATABASE_URL: 'mysql://db/triage' })).toThrow(
      /DATABASE_URL: must be a postgresql/,
    );
  });

  it('requires an API key in production', () => {
    expect(() => loadConfig({ ...base, NODE_ENV: 'production' })).toThrow(/API_KEY is required/);
    expect(
      loadConfig({ ...base, NODE_ENV: 'production', API_KEY: 'x'.repeat(32) }).apiKey,
    ).toHaveLength(32);
  });

  it('does not require an API key for a worker, which serves no HTTP', () => {
    expect(loadConfig({ ...base, NODE_ENV: 'production', PROCESS_ROLE: 'worker' })).toMatchObject({
      processRole: 'worker',
      apiKey: undefined,
    });
    expect(() => loadConfig({ ...base, PROCESS_ROLE: 'scheduler' })).toThrow(/PROCESS_ROLE/);
  });

  it('rejects short API keys', () => {
    expect(() => loadConfig({ ...base, API_KEY: 'short' })).toThrow(/at least 16/);
  });
});
