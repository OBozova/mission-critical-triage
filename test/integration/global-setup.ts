import { execSync } from 'node:child_process';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { RedisContainer } from '@testcontainers/redis';

/**
 * Starts throwaway PostgreSQL + Redis containers, applies the real migrations and exposes the
 * connection details through process.env (inherited by the test workers).
 */
export default async function globalSetup(): Promise<void> {
  const [postgres, redis] = await Promise.all([
    new PostgreSqlContainer('postgres:17-alpine')
      .withDatabase('triage')
      .withUsername('triage')
      .withPassword('triage')
      .start(),
    new RedisContainer('redis:7-alpine').start(),
  ]);

  const databaseUrl = `${postgres.getConnectionUri()}?schema=public`;
  // Exercise the same migrations production uses (not `db push`), so migration bugs fail here.
  execSync('npx prisma migrate deploy', {
    env: { ...process.env, DATABASE_URL: databaseUrl },
    stdio: 'pipe',
  });

  process.env.DATABASE_URL = databaseUrl;
  process.env.REDIS_HOST = redis.getHost();
  process.env.REDIS_PORT = String(redis.getMappedPort(6379));

  (globalThis as Record<string, unknown>).__TRIAGE_CONTAINERS__ = [postgres, redis];
}
