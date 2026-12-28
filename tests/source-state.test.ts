import assert from 'node:assert/strict';
import test from 'node:test';
import { BridgeError } from '../src/errors.js';
import {
  computeNextFeedUpdatedAt,
  decideItemRefresh,
  EVENT_TTL_MS,
  LISTING_TTL_MS,
  scheduleSourceRefresh,
  transitionSourceAfterDiscovery,
} from '../src/source-state.js';
import type { SourceRow } from '../src/store.js';

const T0_ISO = '2026-11-03T12:00:00.000Z';
const T0_MS = Date.parse(T0_ISO);

function makeSource(overrides: Partial<SourceRow> = {}): SourceRow {
  return {
    platform: 'luma',
    sourceId: 'luma-citytech-12345678',
    sourceUrl: 'https://luma.com/citytech',
    title: 'City Tech Community',
    htmlUrl: 'https://luma.com/citytech',
    listingFingerprint: 'fp-1',
    listingCheckedAt: T0_ISO,
    feedUpdatedAt: T0_ISO,
    externalFeedUrl: null,
    lastError: null,
    createdAt: T0_ISO,
    updatedAt: T0_ISO,
    ...overrides,
  };
}

test('scheduleSourceRefresh returns due when forced, unchecked, invalid, or past LISTING_TTL_MS', () => {
  const fresh = makeSource();
  assert.deepEqual(scheduleSourceRefresh(fresh, true, T0_MS + 1_000, true), { kind: 'due' });
  assert.deepEqual(
    scheduleSourceRefresh(makeSource({ listingCheckedAt: null }), false, T0_MS, false),
    { kind: 'due' },
  );
  assert.deepEqual(
    scheduleSourceRefresh(makeSource({ listingCheckedAt: 'not-a-timestamp' }), true, T0_MS, false),
    { kind: 'due' },
  );
  assert.deepEqual(scheduleSourceRefresh(fresh, true, T0_MS + LISTING_TTL_MS, false), {
    kind: 'due',
  });
  assert.deepEqual(scheduleSourceRefresh(fresh, true, T0_MS + LISTING_TTL_MS + 1, false), {
    kind: 'due',
  });
});

test('scheduleSourceRefresh distinguishes external feed, cached error, and stored events while fresh', () => {
  const justBeforeExpiry = T0_MS + LISTING_TTL_MS - 1;

  assert.deepEqual(
    scheduleSourceRefresh(
      makeSource({ externalFeedUrl: 'https://events.example.org/events.atom' }),
      false,
      justBeforeExpiry,
      false,
    ),
    { kind: 'serve_external_feed', feedUrl: 'https://events.example.org/events.atom' },
  );

  // External feed notice takes precedence over a cached error when fresh.
  assert.deepEqual(
    scheduleSourceRefresh(
      makeSource({
        externalFeedUrl: 'https://events.example.org/events.atom',
        lastError: 'timeout',
      }),
      false,
      justBeforeExpiry,
      false,
    ),
    { kind: 'serve_external_feed', feedUrl: 'https://events.example.org/events.atom' },
  );

  // Empty source with a cached error surfaces serve_cached_error.
  assert.deepEqual(
    scheduleSourceRefresh(
      makeSource({ lastError: 'upstream down' }),
      false,
      justBeforeExpiry,
      false,
    ),
    { kind: 'serve_cached_error', message: 'upstream down' },
  );

  // Non-empty source with a cached error serves stored events.
  assert.deepEqual(
    scheduleSourceRefresh(
      makeSource({ lastError: 'upstream down' }),
      true,
      justBeforeExpiry,
      false,
    ),
    { kind: 'serve_stored_events' },
  );

  // Fresh valid empty listing serves stored events (empty feed) without error.
  assert.deepEqual(scheduleSourceRefresh(makeSource(), false, justBeforeExpiry, false), {
    kind: 'serve_stored_events',
  });
});

test('computeNextFeedUpdatedAt keeps unchanged stamps and advances monotonically on changes', () => {
  const now = new Date('2026-11-03T12:00:00.700Z');

  // First discovery with no prior feedUpdatedAt initializes to nowDate.
  assert.equal(
    computeNextFeedUpdatedAt({ listingCheckedAt: null, feedUpdatedAt: null }, false, false, now),
    now.toISOString(),
  );

  // Unchanged rebuild preserves feedUpdatedAt.
  assert.equal(
    computeNextFeedUpdatedAt(
      { listingCheckedAt: T0_ISO, feedUpdatedAt: T0_ISO },
      false,
      false,
      now,
    ),
    T0_ISO,
  );

  // Same-second metadata change advances to next whole second.
  assert.equal(
    computeNextFeedUpdatedAt({ listingCheckedAt: T0_ISO, feedUpdatedAt: T0_ISO }, true, false, now),
    '2026-11-03T12:00:01.000Z',
  );

  // Same-second entry change advances to next whole second.
  assert.equal(
    computeNextFeedUpdatedAt({ listingCheckedAt: T0_ISO, feedUpdatedAt: T0_ISO }, false, true, now),
    '2026-11-03T12:00:01.000Z',
  );

  // Later change uses the new timestamp directly.
  const later = new Date('2026-11-03T13:00:00.000Z');
  assert.equal(
    computeNextFeedUpdatedAt(
      { listingCheckedAt: T0_ISO, feedUpdatedAt: T0_ISO },
      true,
      false,
      later,
    ),
    later.toISOString(),
  );
});

test('transitionSourceAfterDiscovery handles listing discovery (first, unchanged, changed, recovery)', () => {
  const now = new Date('2026-11-03T12:15:00.000Z');
  const firstSource = makeSource({
    title: 'https://luma.com/citytech',
    htmlUrl: null,
    listingFingerprint: null,
    listingCheckedAt: null,
    feedUpdatedAt: null,
    lastError: 'old error',
    externalFeedUrl: 'https://old.example.org/events.atom',
  });

  const first = transitionSourceAfterDiscovery(
    firstSource,
    {
      kind: 'listing',
      title: 'City Tech Community',
      htmlUrl: 'https://luma.com/citytech',
      listingFingerprint: 'fp-first',
    },
    true,
    true,
    now,
  );
  assert.equal(first.kind, 'serve_feed');
  assert.deepEqual(first.sourceUpdate, {
    title: 'City Tech Community',
    htmlUrl: 'https://luma.com/citytech',
    listingFingerprint: 'fp-first',
    listingCheckedAt: now.toISOString(),
    externalFeedUrl: null,
    feedUpdatedAt: now.toISOString(),
    lastError: null,
    updatedAt: now.toISOString(),
  });

  // Unchanged metadata and no entry changes keep feedUpdatedAt identical.
  const existing = makeSource();
  const unchanged = transitionSourceAfterDiscovery(
    existing,
    {
      kind: 'listing',
      title: existing.title,
      htmlUrl: existing.htmlUrl,
      listingFingerprint: 'fp-1',
    },
    true,
    false,
    now,
  );
  assert.equal(unchanged.kind, 'serve_feed');
  assert.equal(unchanged.sourceUpdate.feedUpdatedAt, T0_ISO);
  assert.equal(unchanged.sourceUpdate.lastError, null);
  assert.equal(unchanged.sourceUpdate.externalFeedUrl, null);

  // Title change advances feedUpdatedAt even when entries did not change.
  const renamed = transitionSourceAfterDiscovery(
    existing,
    {
      kind: 'listing',
      title: 'City Tech Renamed',
      htmlUrl: existing.htmlUrl,
      listingFingerprint: 'fp-1',
    },
    true,
    false,
    now,
  );
  assert.equal(renamed.kind, 'serve_feed');
  assert.equal(renamed.sourceUpdate.feedUpdatedAt, now.toISOString());
});

test('transitionSourceAfterDiscovery handles external-feed notices and clears prior errors', () => {
  const now = new Date('2026-11-03T12:20:00.000Z');
  const source = makeSource({ lastError: 'previous failure', feedUpdatedAt: T0_ISO });
  const transition = transitionSourceAfterDiscovery(
    source,
    {
      kind: 'external-feed',
      title: source.title,
      htmlUrl: source.htmlUrl,
      feedUrl: 'https://events.example.org/events.atom',
    },
    false,
    false,
    now,
  );
  assert.equal(transition.kind, 'serve_external_feed');
  if (transition.kind !== 'serve_external_feed') return;
  assert.equal(transition.feedUrl, 'https://events.example.org/events.atom');
  assert.deepEqual(transition.sourceUpdate, {
    title: source.title,
    htmlUrl: source.htmlUrl,
    listingCheckedAt: now.toISOString(),
    externalFeedUrl: 'https://events.example.org/events.atom',
    feedUpdatedAt: T0_ISO,
    lastError: null,
    updatedAt: now.toISOString(),
  });
});

test('transitionSourceAfterDiscovery handles discovery errors (fail, stale feed, stale external feed)', () => {
  const now = new Date('2026-11-03T12:30:00.000Z');
  const err = new BridgeError('ERR_DISCOVERY_FAILED', 'upstream 503', 502);

  // Brand-new empty source fails hard and caches lastError.
  const fail = transitionSourceAfterDiscovery(
    makeSource(),
    { kind: 'error', error: err },
    false,
    false,
    now,
  );
  assert.equal(fail.kind, 'fail');
  if (fail.kind !== 'fail') return;
  assert.equal(fail.error, err);
  assert.deepEqual(fail.sourceUpdate, {
    listingCheckedAt: now.toISOString(),
    lastError: 'upstream 503',
    updatedAt: now.toISOString(),
  });

  // Stored events exist -> serve stale feed with warning.
  const stale = transitionSourceAfterDiscovery(
    makeSource(),
    { kind: 'error', error: err },
    true,
    false,
    now,
  );
  assert.equal(stale.kind, 'serve_stale_feed');
  if (stale.kind !== 'serve_stale_feed') return;
  assert.match(stale.warning, /upstream 503/);
  assert.deepEqual(stale.sourceUpdate, {
    listingCheckedAt: now.toISOString(),
    lastError: 'upstream 503',
    updatedAt: now.toISOString(),
  });

  // Empty source with prior external feed notice fails over to serve_stale_external_feed.
  const staleExternal = transitionSourceAfterDiscovery(
    makeSource({ externalFeedUrl: 'https://events.example.org/events.atom' }),
    { kind: 'error', error: err },
    false,
    false,
    now,
  );
  assert.equal(staleExternal.kind, 'serve_stale_external_feed');
  if (staleExternal.kind !== 'serve_stale_external_feed') return;
  assert.equal(staleExternal.feedUrl, 'https://events.example.org/events.atom');
  assert.equal(staleExternal.sourceUpdate.lastError, 'upstream 503');
  assert.equal(staleExternal.sourceUpdate.externalFeedUrl, undefined);
});

test('decideItemRefresh unifies listed and retained URL item freshness decisions', () => {
  assert.deepEqual(
    decideItemRefresh({
      force: true,
      exists: true,
      lastResolvedAt: T0_ISO,
      nowMs: T0_MS,
      previousFingerprint: 'a',
      nextFingerprint: 'a',
    }),
    { kind: 'resolve', reason: 'forced' },
  );

  assert.deepEqual(
    decideItemRefresh({
      force: false,
      exists: false,
      lastResolvedAt: null,
      nowMs: T0_MS,
      nextFingerprint: 'a',
    }),
    { kind: 'resolve', reason: 'new' },
  );

  assert.deepEqual(
    decideItemRefresh({
      force: false,
      exists: true,
      lastResolvedAt: T0_ISO,
      nowMs: T0_MS + 1_000,
      previousFingerprint: 'a',
      nextFingerprint: 'b',
    }),
    { kind: 'resolve', reason: 'fingerprint_changed' },
  );

  assert.deepEqual(
    decideItemRefresh({
      force: false,
      exists: true,
      lastResolvedAt: 'invalid-date',
      nowMs: T0_MS,
      previousFingerprint: 'a',
      nextFingerprint: 'a',
    }),
    { kind: 'resolve', reason: 'ttl_expired' },
  );

  assert.deepEqual(
    decideItemRefresh({
      force: false,
      exists: true,
      lastResolvedAt: T0_ISO,
      nowMs: T0_MS + EVENT_TTL_MS,
    }),
    { kind: 'resolve', reason: 'ttl_expired' },
  );

  assert.deepEqual(
    decideItemRefresh({
      force: false,
      exists: true,
      lastResolvedAt: T0_ISO,
      nowMs: T0_MS + EVENT_TTL_MS - 1,
      previousFingerprint: 'a',
      nextFingerprint: 'a',
    }),
    { kind: 'skip_fresh' },
  );

  // Retained items omit nextFingerprint and respect TTL strictly.
  assert.deepEqual(
    decideItemRefresh({
      force: false,
      exists: true,
      lastResolvedAt: T0_ISO,
      nowMs: T0_MS + 1_000,
      previousFingerprint: 'a',
    }),
    { kind: 'skip_fresh' },
  );

  // Custom ttlMs override works cleanly.
  assert.deepEqual(
    decideItemRefresh({
      force: false,
      exists: true,
      lastResolvedAt: T0_ISO,
      nowMs: T0_MS + 5_000,
      ttlMs: 5_000,
    }),
    { kind: 'resolve', reason: 'ttl_expired' },
  );
});
