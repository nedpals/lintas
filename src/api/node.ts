import { serve } from '@hono/node-server';
import type { BuildFeedResult } from '../build.js';
import { MemoryCache } from '../cache.js';
import { createApp } from './app.js';
import { DEFAULT_SQLITE_PATH, SERVICE_NAME } from '../identity.js';
import { DEFAULT_MAX_EVENTS_PER_SOURCE, DEFAULT_PAST_EVENT_RETENTION_DAYS } from '../retention.js';
import {
  clampRefreshConcurrency,
  createRefreshScheduler,
  DEFAULT_REFRESH_CONCURRENCY,
  refreshStoredSources,
} from '../scheduler.js';
import { BridgeStore } from '../store.js';

function positiveInteger(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function optionalRefreshIntervalMs(value: string | undefined): number | null {
  if (!value || value.trim() === '') return null;
  const trimmed = value.trim();
  if (trimmed === '0') return null;
  const parsed = Number(trimmed);
  if (Number.isInteger(parsed) && parsed > 0) return parsed;
  console.warn(
    `Ignoring invalid REFRESH_INTERVAL_MS="${trimmed}"; expected a positive integer or 0.`,
  );
  return null;
}

const port = positiveInteger(process.env.PORT, 3000);
const databasePath = process.env.DATABASE_PATH?.trim() || DEFAULT_SQLITE_PATH;
const publicBaseUrl = process.env.PUBLIC_BASE_URL?.trim() || undefined;
const apiKeys = (process.env.API_KEYS ?? '')
  .split(',')
  .map((key) => key.trim())
  .filter(Boolean);
const retention = {
  maxEventsPerSource: positiveInteger(
    process.env.MAX_EVENTS_PER_SOURCE,
    DEFAULT_MAX_EVENTS_PER_SOURCE,
  ),
  pastEventRetentionDays: positiveInteger(
    process.env.PAST_EVENT_RETENTION_DAYS,
    DEFAULT_PAST_EVENT_RETENTION_DAYS,
  ),
};
const refreshConcurrency = clampRefreshConcurrency(
  positiveInteger(process.env.REFRESH_CONCURRENCY, DEFAULT_REFRESH_CONCURRENCY),
);
const refreshIntervalMs = optionalRefreshIntervalMs(process.env.REFRESH_INTERVAL_MS);

let store: BridgeStore;
try {
  store = new BridgeStore(databasePath);
} catch (error) {
  console.error(
    `Failed to open SQLite database at ${databasePath}: ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exit(1);
}

const feedCache = new MemoryCache<BuildFeedResult>({ ttlMs: 60_000 });

const app = createApp({
  store,
  publicBaseUrl,
  cache: feedCache,
  apiKeys,
  trustProxy: process.env.TRUST_PROXY === 'true',
  rateLimitMaxRequests: positiveInteger(process.env.RATE_LIMIT_MAX, 120),
  rateLimitWindowMs: positiveInteger(process.env.RATE_LIMIT_WINDOW_MS, 60_000),
  retention,
  refreshConcurrency,
});

const scheduler =
  refreshIntervalMs !== null
    ? createRefreshScheduler({
        intervalMs: refreshIntervalMs,
        run: () =>
          refreshStoredSources({
            store,
            publicBaseUrl: publicBaseUrl ?? `http://127.0.0.1:${port}`,
            cache: feedCache,
            retention,
            concurrency: refreshConcurrency,
          }),
        onComplete: (summary) => {
          console.log(
            `scheduled refresh: total=${summary.total} refreshed=${summary.refreshed} skipped=${summary.skipped} failed=${summary.failed} durationMs=${summary.durationMs}`,
          );
        },
        onError: (error) => {
          console.error(
            `scheduled refresh failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        },
      })
    : null;

const server = serve({ fetch: app.fetch, port }, (info) => {
  console.log(`${SERVICE_NAME} listening on :${info.port}`);
  if (scheduler && refreshIntervalMs !== null) {
    scheduler.start();
    console.log(
      `periodic refresh enabled: intervalMs=${refreshIntervalMs} concurrency=${refreshConcurrency}`,
    );
  }
});

let shuttingDown = false;
function shutdown(): void {
  if (shuttingDown) return;
  shuttingDown = true;
  scheduler?.stop();
  server.close(() => {
    store.close();
    process.exit(0);
  });
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
