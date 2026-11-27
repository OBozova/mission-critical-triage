import { createServer, IncomingMessage, Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { PrismaService } from '../../src/persistence/prisma.service';

export function redisConnection() {
  return {
    host: process.env.REDIS_HOST ?? 'localhost',
    port: Number(process.env.REDIS_PORT ?? 6379),
  };
}

export async function truncateIncidents(prisma: PrismaService): Promise<void> {
  await prisma.$executeRawUnsafe('TRUNCATE TABLE "incidents"');
}

/** Polls `read` until `done` returns true, or fails after `timeoutMs`. */
export async function eventually<T>(
  read: () => Promise<T>,
  done: (value: T) => boolean,
  timeoutMs = 15_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline)
      throw new Error(
        `Condition not met within ${timeoutMs}ms; last value: ${JSON.stringify(value)}`,
      );
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

export interface RecordedRequest {
  headers: IncomingMessage['headers'];
  body: unknown;
}

/**
 * A scriptable stand-in for an external HTTP service. Each request takes the next scripted
 * response; when the script runs out, `fallback` is used.
 */
export class FakeHttpService {
  readonly requests: RecordedRequest[] = [];
  private script: Array<{ status: number; body?: unknown }> = [];
  private server?: Server;

  constructor(private fallback: { status: number; body?: unknown }) {}

  respondWith(status: number, body?: unknown): this {
    this.fallback = { status, body };
    return this;
  }

  /** Queue one-off responses that are used before the fallback. */
  thenRespond(...responses: Array<{ status: number; body?: unknown }>): this {
    this.script.push(...responses);
    return this;
  }

  reset(fallback: { status: number; body?: unknown }): void {
    this.requests.length = 0;
    this.script = [];
    this.fallback = fallback;
  }

  async start(): Promise<string> {
    this.server = createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk) => (raw += chunk));
      req.on('end', () => {
        this.requests.push({ headers: req.headers, body: raw ? JSON.parse(raw) : undefined });
        const { status, body } = this.script.shift() ?? this.fallback;
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body ?? {}));
      });
    });
    await new Promise<void>((resolve) => this.server!.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => this.server?.close(() => resolve()) ?? resolve());
  }
}
