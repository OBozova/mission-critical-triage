/**
 * Integration tests against real PostgreSQL and Redis, started on demand with Testcontainers.
 * Requires a running Docker daemon. Run with: npm run test:integration
 */
module.exports = {
  moduleFileExtensions: ['js', 'json', 'ts'],
  rootDir: '.',
  testRegex: 'test/integration/.*\\.int-spec\\.ts$',
  transform: { '^.+\\.ts$': 'ts-jest' },
  testEnvironment: 'node',
  globalSetup: '<rootDir>/test/integration/global-setup.ts',
  globalTeardown: '<rootDir>/test/integration/global-teardown.ts',
  setupFiles: ['<rootDir>/test/setup.ts'],
  testTimeout: 60_000,
  // Test files share one database; run them sequentially.
  maxWorkers: 1,
};
