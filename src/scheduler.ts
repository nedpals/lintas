import { buildFeed, type BuildFeedResult } from './build.js';
import type { MemoryCache } from './cache.js';
import type { DiscoverFetch, Discoverer, Platform } from './discover/types.js';
import type { ConversionResult } from './resolver/types.js';
import type { RetentionPolicy } from './retention.js';
import { scheduleSourceRefresh } from './source-state.js';
import type { BridgeStore, SourceRow } from './store.js';

export const DEFAULT_REFRESH_CONCURRENCY = 2;
const MIN_REFRESH_CONCURRENCY = 1;
const MAX_REFRESH_CONCURRENCY = 8;

export interface RefreshAllOptions {
  store: BridgeStore;
  publicBaseUrl: string;
  now?: () => Date;
  discoverers?: readonly Discoverer[];
  fetchPage?: DiscoverFetch;
  resolve?: (url: string) => Promise<ConversionResult>;
  cache?: MemoryCache<BuildFeedResult>;
  retention?: Partial<RetentionPolicy>;
  force?: boolean;
  concurrency?: number;
}

export interface SourceRefreshResult {
  platform: Platform;
  sourceId: string;
  sourceUrl: string;
  title: string;
  outcome: 'refreshed' | 'external-feed' | 'skipped' | 'failed';
  entryCount?: number;
  warnings?: string[];
  error?: string;
}

export interface RefreshAllSummary {
  refreshedAt: string;
  forced: boolean;
  total: number;
  refreshed: number;
  skipped: number;
  failed: number;
  durationMs: number;
  results: SourceRefreshResult[];
}

export interface RefreshSchedulerOptions {
  intervalMs: number;
  run: () => Promise<RefreshAllSummary>;
  onComplete?: (summary: RefreshAllSummary) => void;
  onError?: (error: unknown) => void;
}

export interface RefreshScheduler {
  start(): void;
  stop(): void;
  triggerNow(): Promise<RefreshAllSummary | null>;
  isRunning(): boolean;
}

export function clampRefreshConcurrency(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return DEFAULT_REFRESH_CONCURRENCY;
  }
  return Math.min(MAX_REFRESH_CONCURRENCY, Math.max(MIN_REFRESH_CONCURRENCY, Math.trunc(value)));
}

function baseResult(source: SourceRow) {
  return {
    platform: source.platform,
    sourceId: source.sourceId,
    sourceUrl: source.sourceUrl,
    title: source.title,
  };
}

/**
 * Refreshes stored sources using bounded concurrency while isolating per-source failures.
 * When `force` is false, sources that are not due according to `scheduleSourceRefresh`
 * are skipped without triggering network fetches.
 */
export async function refreshStoredSources(options: RefreshAllOptions): Promise<RefreshAllSummary> {
  const wallStartMs = Date.now();
  const now = options.now ?? (() => new Date());
  const startedDate = now();
  const startedMs = startedDate.getTime();
  const force = options.force === true;
  const concurrency = clampRefreshConcurrency(options.concurrency);
  const sources = options.store.listSources();
  const results = new Array<SourceRefreshResult>(sources.length);
  const dueTasks: Array<{ index: number; source: SourceRow }> = [];

  for (let index = 0; index < sources.length; index += 1) {
    const source = sources[index]!;
    if (!force) {
      const hasStoredEvents =
        options.store.getEventsForSource(source.platform, source.sourceId).length > 0;
      const schedule = scheduleSourceRefresh(source, hasStoredEvents, startedMs, false);
      if (schedule.kind !== 'due') {
        results[index] = {
          ...baseResult(source),
          outcome: 'skipped',
        };
        continue;
      }
    }
    dueTasks.push({ index, source });
  }

  let nextTaskIndex = 0;
  const workerCount = Math.min(concurrency, dueTasks.length);

  const runWorker = async (): Promise<void> => {
    while (true) {
      const taskIndex = nextTaskIndex;
      nextTaskIndex += 1;
      const task = dueTasks[taskIndex];
      if (!task) return;
      const { index, source } = task;
      try {
        const built = await buildFeed(source.sourceUrl, {
          store: options.store,
          publicBaseUrl: options.publicBaseUrl,
          now,
          ...(options.discoverers ? { discoverers: options.discoverers } : {}),
          ...(options.fetchPage ? { fetchPage: options.fetchPage } : {}),
          ...(options.resolve ? { resolve: options.resolve } : {}),
          ...(options.cache ? { cache: options.cache } : {}),
          ...(options.retention ? { retention: options.retention } : {}),
          force,
        });
        const updatedSource = options.store.getSource(source.platform, source.sourceId) ?? source;
        if (built.kind === 'external-feed') {
          results[index] = {
            ...baseResult(updatedSource),
            outcome: 'external-feed',
          };
        } else {
          results[index] = {
            ...baseResult(updatedSource),
            outcome: 'refreshed',
            entryCount: built.entries.length,
            ...(built.warnings.length > 0 ? { warnings: built.warnings } : {}),
          };
        }
      } catch (error) {
        results[index] = {
          ...baseResult(source),
          outcome: 'failed',
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }
  };

  if (workerCount > 0) {
    await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  }

  let refreshed = 0;
  let skipped = 0;
  let failed = 0;
  for (const result of results) {
    if (result.outcome === 'skipped') skipped += 1;
    else if (result.outcome === 'failed') failed += 1;
    else refreshed += 1;
  }

  return {
    refreshedAt: startedDate.toISOString(),
    forced: force,
    total: sources.length,
    refreshed,
    skipped,
    failed,
    durationMs: Math.max(0, Date.now() - wallStartMs),
    results,
  };
}

/**
 * Creates an optional periodic in-process refresh scheduler using an unref'd timer.
 * Overlapping ticks are skipped whenever a previous sweep is still running.
 */
export function createRefreshScheduler(options: RefreshSchedulerOptions): RefreshScheduler {
  if (!Number.isFinite(options.intervalMs) || options.intervalMs <= 0) {
    throw new RangeError('intervalMs must be a positive finite number.');
  }
  let timer: ReturnType<typeof setInterval> | null = null;
  let running = false;

  const triggerNow = async (): Promise<RefreshAllSummary | null> => {
    if (running) return null;
    running = true;
    try {
      const summary = await options.run();
      options.onComplete?.(summary);
      return summary;
    } catch (error) {
      options.onError?.(error);
      return null;
    } finally {
      running = false;
    }
  };

  return {
    start(): void {
      if (timer !== null) return;
      timer = setInterval(() => {
        void triggerNow();
      }, options.intervalMs);
      timer.unref?.();
    },
    stop(): void {
      if (timer === null) return;
      clearInterval(timer);
      timer = null;
    },
    triggerNow,
    isRunning(): boolean {
      return running;
    },
  };
}
