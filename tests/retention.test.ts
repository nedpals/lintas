import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_MAX_EVENTS_PER_SOURCE,
  DEFAULT_PAST_EVENT_RETENTION_DAYS,
  resolveRetentionPolicy,
  selectEventsToPrune,
} from '../src/retention.js';
import { BridgeStore, type EventRow } from '../src/store.js';

const NOW = new Date('2026-12-01T12:00:00.000Z');
const DAY_MS = 86_400_000;

function isoDaysFromNow(days: number): string {
  return new Date(NOW.getTime() + days * DAY_MS).toISOString();
}

function makeEventRow(
  overrides: Partial<EventRow> & {
    key: string;
    identity?: string;
    document?: Record<string, unknown>;
    documentJson?: string;
  },
): EventRow {
  const identity = overrides.identity ?? `urn:test:event:${overrides.key}`;
  const documentJson =
    overrides.documentJson ??
    JSON.stringify(
      overrides.document ?? {
        id: identity,
        title: `Event ${overrides.key}`,
        url: `https://example.org/events/${overrides.key}`,
        status: 'scheduled',
        starts_at: isoDaysFromNow(10),
      },
    );
  const stamp = overrides.entryUpdatedAt ?? isoDaysFromNow(-1);
  return {
    platform: overrides.platform ?? 'luma',
    sourceId: overrides.sourceId ?? 'citytech-1234',
    key: overrides.key,
    identity,
    lookupUrl:
      overrides.lookupUrl !== undefined
        ? overrides.lookupUrl
        : `https://example.org/events/${overrides.key}`,
    listingFingerprint: overrides.listingFingerprint ?? 'fp',
    documentJson,
    canonicalHash: overrides.canonicalHash ?? 'a'.repeat(64),
    publishedAt: overrides.publishedAt ?? stamp,
    entryUpdatedAt: stamp,
    docUpdatedAt: overrides.docUpdatedAt ?? stamp,
    lastResolvedAt: overrides.lastResolvedAt ?? stamp,
    lastSeenAt: overrides.lastSeenAt ?? stamp,
    provenanceJson: overrides.provenanceJson ?? null,
    retiredAt: overrides.retiredAt ?? null,
    createdAt: overrides.createdAt ?? stamp,
    updatedAt: overrides.updatedAt ?? stamp,
  };
}

test('resolveRetentionPolicy uses defaults and accepts only positive integers', () => {
  assert.deepEqual(resolveRetentionPolicy(), {
    maxEventsPerSource: DEFAULT_MAX_EVENTS_PER_SOURCE,
    pastEventRetentionDays: DEFAULT_PAST_EVENT_RETENTION_DAYS,
  });
  assert.deepEqual(
    resolveRetentionPolicy({
      maxEventsPerSource: 25,
      pastEventRetentionDays: 30,
    }),
    { maxEventsPerSource: 25, pastEventRetentionDays: 30 },
  );
  assert.deepEqual(
    resolveRetentionPolicy({
      maxEventsPerSource: 0,
      pastEventRetentionDays: -5,
    }),
    {
      maxEventsPerSource: DEFAULT_MAX_EVENTS_PER_SOURCE,
      pastEventRetentionDays: DEFAULT_PAST_EVENT_RETENTION_DAYS,
    },
  );
  assert.deepEqual(
    resolveRetentionPolicy({
      maxEventsPerSource: 12.5,
      pastEventRetentionDays: Number.NaN,
    }),
    {
      maxEventsPerSource: DEFAULT_MAX_EVENTS_PER_SOURCE,
      pastEventRetentionDays: DEFAULT_PAST_EVENT_RETENTION_DAYS,
    },
  );
});

test('age pruning removes unlisted old past events without churning listed past events', () => {
  const oldUnlisted = makeEventRow({
    key: 'old-unlisted',
    entryUpdatedAt: isoDaysFromNow(-120),
    document: {
      starts_at: isoDaysFromNow(-120),
      ends_at: isoDaysFromNow(-119),
      status: 'scheduled',
    },
  });
  const oldListed = makeEventRow({
    key: 'old-listed',
    entryUpdatedAt: isoDaysFromNow(-120),
    document: {
      starts_at: isoDaysFromNow(-120),
      ends_at: isoDaysFromNow(-119),
      status: 'scheduled',
    },
  });
  const recentPastUnlisted = makeEventRow({
    key: 'recent-past-unlisted',
    entryUpdatedAt: isoDaysFromNow(-30),
    document: {
      starts_at: isoDaysFromNow(-30),
      ends_at: isoDaysFromNow(-29),
      status: 'scheduled',
    },
  });

  const policy = { maxEventsPerSource: 100, pastEventRetentionDays: 90 };
  const listedKeys = new Set(['old-listed']);
  const pruned = selectEventsToPrune(
    [oldUnlisted, oldListed, recentPastUnlisted],
    NOW,
    policy,
    listedKeys,
  );
  assert.deepEqual(
    pruned.map((row) => row.key),
    ['old-unlisted'],
  );
});

test('upcoming, ongoing, postponed, unparseable, and date-only same-day events are protected from age pruning', () => {
  const policy = { maxEventsPerSource: 100, pastEventRetentionDays: 30 };
  const rows = [
    makeEventRow({
      key: 'upcoming',
      entryUpdatedAt: isoDaysFromNow(-90),
      document: { starts_at: isoDaysFromNow(5), status: 'scheduled' },
    }),
    makeEventRow({
      key: 'ongoing',
      entryUpdatedAt: isoDaysFromNow(-90),
      document: {
        starts_at: isoDaysFromNow(-60),
        ends_at: isoDaysFromNow(1),
        status: 'scheduled',
      },
    }),
    makeEventRow({
      key: 'postponed',
      entryUpdatedAt: isoDaysFromNow(-90),
      document: {
        starts_at: isoDaysFromNow(-60),
        ends_at: isoDaysFromNow(-59),
        status: 'postponed',
      },
    }),
    makeEventRow({
      key: 'unparseable',
      entryUpdatedAt: isoDaysFromNow(-90),
      document: { starts_at: 'not-a-date', status: 'scheduled' },
    }),
    makeEventRow({
      key: 'bad-json',
      entryUpdatedAt: isoDaysFromNow(-90),
      documentJson: '{not json',
    }),
    makeEventRow({
      key: 'same-day-date-only',
      entryUpdatedAt: isoDaysFromNow(-90),
      document: { starts_at: '2026-12-01', status: 'scheduled' },
    }),
    makeEventRow({
      key: 'date-only-past-enough',
      entryUpdatedAt: isoDaysFromNow(-90),
      document: { starts_at: '2026-10-01', status: 'scheduled' },
    }),
  ];

  const pruned = selectEventsToPrune(rows, NOW, policy, new Set());
  assert.deepEqual(
    pruned.map((row) => row.key),
    ['date-only-past-enough'],
  );
});

test('recently cancelled events stay in the feed until entryUpdatedAt passes retention window', () => {
  const policy = { maxEventsPerSource: 100, pastEventRetentionDays: 90 };
  const recentlyCancelled = makeEventRow({
    key: 'recently-cancelled',
    entryUpdatedAt: isoDaysFromNow(-10),
    document: {
      starts_at: isoDaysFromNow(-150),
      ends_at: isoDaysFromNow(-149),
      status: 'cancelled',
    },
  });
  const longCancelled = makeEventRow({
    key: 'long-cancelled',
    entryUpdatedAt: isoDaysFromNow(-95),
    document: {
      starts_at: isoDaysFromNow(-150),
      ends_at: isoDaysFromNow(-149),
      status: 'cancelled',
    },
  });

  const pruned = selectEventsToPrune([recentlyCancelled, longCancelled], NOW, policy, new Set());
  assert.deepEqual(
    pruned.map((row) => row.key),
    ['long-cancelled'],
  );
});

test('hard cap evicts past unlisted events first with deterministic ordering', () => {
  const policy = { maxEventsPerSource: 3, pastEventRetentionDays: 90 };
  const unlistedPastOlder = makeEventRow({
    key: 'unlisted-past-older',
    entryUpdatedAt: isoDaysFromNow(-20),
    document: { starts_at: isoDaysFromNow(-40), status: 'scheduled' },
  });
  const unlistedPastNewer = makeEventRow({
    key: 'unlisted-past-newer',
    entryUpdatedAt: isoDaysFromNow(-10),
    document: { starts_at: isoDaysFromNow(-20), status: 'scheduled' },
  });
  const listedPast = makeEventRow({
    key: 'listed-past',
    entryUpdatedAt: isoDaysFromNow(-50),
    document: { starts_at: isoDaysFromNow(-50), status: 'scheduled' },
  });
  const unlistedUpcoming = makeEventRow({
    key: 'unlisted-upcoming',
    entryUpdatedAt: isoDaysFromNow(-5),
    document: { starts_at: isoDaysFromNow(5), status: 'scheduled' },
  });
  const listedUpcoming = makeEventRow({
    key: 'listed-upcoming',
    entryUpdatedAt: isoDaysFromNow(-60),
    document: { starts_at: isoDaysFromNow(10), status: 'scheduled' },
  });

  const pruned = selectEventsToPrune(
    [listedUpcoming, unlistedUpcoming, listedPast, unlistedPastNewer, unlistedPastOlder],
    NOW,
    policy,
    new Set(['listed-past', 'listed-upcoming']),
  );
  assert.deepEqual(
    pruned.map((row) => row.key),
    ['unlisted-past-older', 'unlisted-past-newer'],
  );

  // Tie-breaker checks: identity then key ascending.
  const tieA = makeEventRow({
    key: 'key-2',
    identity: 'urn:test:event:alpha',
    entryUpdatedAt: isoDaysFromNow(-10),
    document: { starts_at: isoDaysFromNow(-15), status: 'scheduled' },
  });
  const tieB = makeEventRow({
    key: 'key-1',
    identity: 'urn:test:event:beta',
    entryUpdatedAt: isoDaysFromNow(-10),
    document: { starts_at: isoDaysFromNow(-15), status: 'scheduled' },
  });
  const tiePruned = selectEventsToPrune(
    [tieB, tieA],
    NOW,
    { maxEventsPerSource: 1, pastEventRetentionDays: 90 },
    new Set(),
  );
  assert.deepEqual(
    tiePruned.map((row) => row.key),
    ['key-2'],
  );
});

test('BridgeStore.pruneEvents deletes event_lookups and events transactionally with foreign keys on', () => {
  const store = new BridgeStore(':memory:');
  try {
    const stamp = NOW.toISOString();
    const refA = {
      platform: 'luma' as const,
      sourceId: 'source-a',
      sourceUrl: 'https://luma.com/source-a',
      redirectPolicy: 'same-origin' as const,
    };
    const refB = {
      platform: 'luma' as const,
      sourceId: 'source-b',
      sourceUrl: 'https://luma.com/source-b',
      redirectPolicy: 'same-origin' as const,
    };
    store.ensureSource(refA, stamp);
    store.ensureSource(refB, stamp);

    const row1 = makeEventRow({
      platform: 'luma',
      sourceId: 'source-a',
      key: 'evt-1',
      lookupUrl: 'https://luma.com/evt-1',
    });
    const row2 = makeEventRow({
      platform: 'luma',
      sourceId: 'source-a',
      key: 'evt-2',
      lookupUrl: 'https://luma.com/evt-2',
    });
    store.insertEvent(row1);
    store.insertEvent(row2);
    // Add an alias lookup URL pointing at evt-1 to confirm lookup cleanup handles multiple aliases.
    store.updateEvent('luma', 'evt-1', 'source-a', {
      lookupUrl: 'https://luma.com/evt-1-alias',
      updatedAt: stamp,
    });
    // Cross-source lookup alias on same platform referencing evt-1.
    store.updateEvent('luma', 'evt-1', 'source-a', {
      lookupUrl: 'https://luma.com/evt-1-alias-2',
      updatedAt: stamp,
    });

    assert.equal(store.pruneEvents('luma', 'source-a', []), 0);
    assert.equal(store.pruneEvents('luma', 'source-a', ['missing-key']), 0);

    const deleted = store.pruneEvents('luma', 'source-a', ['evt-1', 'evt-1', 'missing-key']);
    assert.equal(deleted, 1);
    assert.equal(store.getEventByKey('luma', 'evt-1'), null);
    assert.equal(store.getEventLookup('luma', 'source-a', 'https://luma.com/evt-1'), null);
    assert.equal(store.getEventLookup('luma', 'source-a', 'https://luma.com/evt-1-alias'), null);
    assert.equal(store.getEventLookup('luma', 'source-a', 'https://luma.com/evt-1-alias-2'), null);
    assert.equal(store.findEventByUrl(['https://luma.com/evt-1-alias']), null);

    // Unrelated event stays intact.
    assert.ok(store.getEventByKey('luma', 'evt-2'));
    assert.ok(store.getEventLookup('luma', 'source-a', 'https://luma.com/evt-2'));

    // Passing a key owned by source-b into source-a's pruneEvents must NOT remove source-b's event or lookup.
    const rowB = makeEventRow({
      platform: 'luma',
      sourceId: 'source-b',
      key: 'evt-b',
      lookupUrl: 'https://luma.com/evt-b',
    });
    store.insertEvent(rowB);
    assert.equal(store.pruneEvents('luma', 'source-a', ['evt-b']), 0);
    assert.ok(store.getEventByKey('luma', 'evt-b'));
    assert.ok(store.getEventLookup('luma', 'source-b', 'https://luma.com/evt-b'));
  } finally {
    store.close();
  }
});

test('malformed ends_at falls back to starts_at and malformed entryUpdatedAt prevents age pruning', () => {
  const policy = { maxEventsPerSource: 100, pastEventRetentionDays: 30 };
  const malformedEndOldStart = makeEventRow({
    key: 'bad-end-old-start',
    entryUpdatedAt: isoDaysFromNow(-60),
    document: {
      starts_at: isoDaysFromNow(-60),
      ends_at: 'not-a-timestamp',
      status: 'scheduled',
    },
  });
  const malformedEndFutureStart = makeEventRow({
    key: 'bad-end-future-start',
    entryUpdatedAt: isoDaysFromNow(-60),
    document: {
      starts_at: isoDaysFromNow(10),
      ends_at: 'not-a-timestamp',
      status: 'scheduled',
    },
  });
  const malformedEntryUpdated = makeEventRow({
    key: 'bad-entry-updated',
    entryUpdatedAt: 'not-a-date',
    document: {
      starts_at: isoDaysFromNow(-120),
      ends_at: isoDaysFromNow(-119),
      status: 'scheduled',
    },
  });

  const pruned = selectEventsToPrune(
    [malformedEndOldStart, malformedEndFutureStart, malformedEntryUpdated],
    NOW,
    policy,
    new Set(),
  );
  assert.deepEqual(
    pruned.map((row) => row.key),
    ['bad-end-old-start'],
  );
});
