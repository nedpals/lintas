import type { BridgeError } from './errors.js';
import type { SourceRow, SourceUpdate } from './store.js';
import { nextStamp } from './util.js';

export const LISTING_TTL_MS = 15 * 60 * 1000;
export const EVENT_TTL_MS = 6 * 60 * 60 * 1000;

export type SourceSchedule =
  | { kind: 'due' }
  | { kind: 'serve_external_feed'; feedUrl: string }
  | { kind: 'serve_cached_error'; message: string }
  | { kind: 'serve_stored_events' };

export type DiscoveryOutcome =
  | {
      kind: 'listing';
      title: string;
      htmlUrl: string | null;
      listingFingerprint: string;
    }
  | {
      kind: 'external-feed';
      title: string;
      htmlUrl: string | null;
      feedUrl: string;
    }
  | {
      kind: 'error';
      error: BridgeError;
    };

export type PostDiscoveryTransition =
  | { kind: 'serve_feed'; sourceUpdate: SourceUpdate }
  | { kind: 'serve_external_feed'; feedUrl: string; sourceUpdate: SourceUpdate }
  | { kind: 'serve_stale_feed'; warning: string; sourceUpdate: SourceUpdate }
  | { kind: 'serve_stale_external_feed'; feedUrl: string; sourceUpdate: SourceUpdate }
  | { kind: 'fail'; error: BridgeError; sourceUpdate: SourceUpdate };

export interface ItemRefreshOptions {
  force: boolean;
  exists: boolean;
  lastResolvedAt: string | null;
  nowMs: number;
  ttlMs?: number;
  previousFingerprint?: string | null;
  nextFingerprint?: string | null;
}

export type ItemRefreshDecision =
  | { kind: 'skip_fresh' }
  | { kind: 'resolve'; reason: 'forced' | 'new' | 'fingerprint_changed' | 'ttl_expired' };

function isTimestampDue(
  timestamp: string | null | undefined,
  nowMs: number,
  ttlMs: number,
  force: boolean,
): boolean {
  if (force) return true;
  const parsedMs = timestamp ? Date.parse(timestamp) : Number.NaN;
  return !Number.isFinite(parsedMs) || nowMs - parsedMs >= ttlMs;
}

/**
 * Pure feed-level `<updated>` timestamp rule:
 * - first successful discovery with no prior feed timestamp uses `nowDate`;
 * - metadata or entry changes advance monotonically via `nextStamp`;
 * - unchanged rebuilds keep the existing `feedUpdatedAt`.
 */
export function computeNextFeedUpdatedAt(
  source: Pick<SourceRow, 'listingCheckedAt' | 'feedUpdatedAt'>,
  metaChanged: boolean,
  entriesChanged: boolean,
  nowDate: Date,
): string | null {
  const firstDiscovery = source.listingCheckedAt === null;
  if (firstDiscovery && source.feedUpdatedAt === null) return nowDate.toISOString();
  if (metaChanged || entriesChanged) {
    return nextStamp(source.feedUpdatedAt ?? undefined, nowDate);
  }
  return source.feedUpdatedAt;
}

/**
 * Pre-discovery source state machine:
 * - forced, never checked, invalid timestamp, or TTL elapsed -> `due`
 * - fresh external notice -> `serve_external_feed`
 * - fresh failure with no stored events -> `serve_cached_error`
 * - fresh listing with stored events (or valid empty listing) -> `serve_stored_events`
 */
export function scheduleSourceRefresh(
  source: SourceRow,
  hasStoredEvents: boolean,
  nowMs: number,
  force: boolean,
): SourceSchedule {
  if (isTimestampDue(source.listingCheckedAt, nowMs, LISTING_TTL_MS, force)) {
    return { kind: 'due' };
  }
  if (source.externalFeedUrl) {
    return { kind: 'serve_external_feed', feedUrl: source.externalFeedUrl };
  }
  if (!hasStoredEvents && source.lastError) {
    return { kind: 'serve_cached_error', message: source.lastError };
  }
  return { kind: 'serve_stored_events' };
}

/**
 * Post-discovery source state machine returning the explicit next action
 * and exact `SourceUpdate` patch to persist.
 */
export function transitionSourceAfterDiscovery(
  source: SourceRow,
  outcome: DiscoveryOutcome,
  hasStoredEvents: boolean,
  entriesChanged: boolean,
  nowDate: Date,
): PostDiscoveryTransition {
  const nowIso = nowDate.toISOString();

  if (outcome.kind === 'error') {
    const sourceUpdate: SourceUpdate = {
      listingCheckedAt: nowIso,
      lastError: outcome.error.message,
      updatedAt: nowIso,
    };
    if (!hasStoredEvents) {
      if (source.externalFeedUrl) {
        return {
          kind: 'serve_stale_external_feed',
          feedUrl: source.externalFeedUrl,
          sourceUpdate,
        };
      }
      return {
        kind: 'fail',
        error: outcome.error,
        sourceUpdate,
      };
    }
    return {
      kind: 'serve_stale_feed',
      warning: `Source refresh failed; serving the last stored feed: ${outcome.error.message}`,
      sourceUpdate,
    };
  }

  const metaChanged = source.title !== outcome.title || source.htmlUrl !== outcome.htmlUrl;
  const feedUpdatedAt = computeNextFeedUpdatedAt(source, metaChanged, entriesChanged, nowDate);

  if (outcome.kind === 'external-feed') {
    return {
      kind: 'serve_external_feed',
      feedUrl: outcome.feedUrl,
      sourceUpdate: {
        title: outcome.title,
        htmlUrl: outcome.htmlUrl,
        listingCheckedAt: nowIso,
        externalFeedUrl: outcome.feedUrl,
        feedUpdatedAt,
        lastError: null,
        updatedAt: nowIso,
      },
    };
  }

  return {
    kind: 'serve_feed',
    sourceUpdate: {
      title: outcome.title,
      htmlUrl: outcome.htmlUrl,
      listingFingerprint: outcome.listingFingerprint,
      listingCheckedAt: nowIso,
      externalFeedUrl: null,
      feedUpdatedAt,
      lastError: null,
      updatedAt: nowIso,
    },
  };
}

/**
 * Pure item freshness decision shared by listed and retained URL items.
 */
export function decideItemRefresh(options: ItemRefreshOptions): ItemRefreshDecision {
  if (options.force) return { kind: 'resolve', reason: 'forced' };
  if (!options.exists) return { kind: 'resolve', reason: 'new' };
  if (
    options.nextFingerprint !== undefined &&
    options.previousFingerprint !== options.nextFingerprint
  ) {
    return { kind: 'resolve', reason: 'fingerprint_changed' };
  }
  const ttlMs = options.ttlMs ?? EVENT_TTL_MS;
  if (isTimestampDue(options.lastResolvedAt, options.nowMs, ttlMs, false)) {
    return { kind: 'resolve', reason: 'ttl_expired' };
  }
  return { kind: 'skip_fresh' };
}
