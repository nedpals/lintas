import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  DEFAULT_ARCHIVE_ENABLED,
  DEFAULT_ARCHIVE_MAX_EVENTS_PER_SOURCE,
  DEFAULT_MAX_EVENTS_PER_SOURCE,
  DEFAULT_MAX_FEED_BYTES,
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

test('resolveRetentionPolicy uses opt-in defaults and accepts only positive integers', () => {
  assert.equal(DEFAULT_PAST_EVENT_RETENTION_DAYS, null);
  assert.equal(DEFAULT_ARCHIVE_ENABLED, false);
  assert.equal(DEFAULT_ARCHIVE_MAX_EVENTS_PER_SOURCE, 1000);
  assert.equal(DEFAULT_MAX_FEED_BYTES, 2 * 1024 * 1024);

  assert.deepEqual(resolveRetentionPolicy(), {
    maxEventsPerSource: DEFAULT_MAX_EVENTS_PER_SOURCE,
    pastEventRetentionDays: null,
    archiveEnabled: false,
    maxStoredEventsPerSource: DEFAULT_MAX_EVENTS_PER_SOURCE,
    archivePageSize: DEFAULT_MAX_EVENTS_PER_SOURCE,
    maxFeedBytes: DEFAULT_MAX_FEED_BYTES,
  });
  assert.deepEqual(
    resolveRetentionPolicy({
      maxEventsPerSource: 25,
      pastEventRetentionDays: 30,
    }),
    {
      maxEventsPerSource: 25,
      pastEventRetentionDays: 30,
      archiveEnabled: false,
      maxStoredEventsPerSource: 25,
      archivePageSize: 25,
      maxFeedBytes: DEFAULT_MAX_FEED_BYTES,
    },
  );
  assert.deepEqual(
    resolveRetentionPolicy({
      maxEventsPerSource: 25,
      archiveEnabled: true,
    }),
    {
      maxEventsPerSource: 25,
      pastEventRetentionDays: null,
      archiveEnabled: true,
      maxStoredEventsPerSource: DEFAULT_ARCHIVE_MAX_EVENTS_PER_SOURCE,
      archivePageSize: 25,
      maxFeedBytes: DEFAULT_MAX_FEED_BYTES,
    },
  );
  // maxStoredEventsPerSource clamps to at least maxEventsPerSource.
  assert.deepEqual(
    resolveRetentionPolicy({
      maxEventsPerSource: 50,
      archiveEnabled: true,
      maxStoredEventsPerSource: 10,
      archivePageSize: 20,
      maxFeedBytes: 64_000,
    }),
    {
      maxEventsPerSource: 50,
      pastEventRetentionDays: null,
      archiveEnabled: true,
      maxStoredEventsPerSource: 50,
      archivePageSize: 20,
      maxFeedBytes: 64_000,
    },
  );
  assert.deepEqual(
    resolveRetentionPolicy({
      maxEventsPerSource: 1500,
      archiveEnabled: true,
    }),
    {
      maxEventsPerSource: 1500,
      pastEventRetentionDays: null,
      archiveEnabled: true,
      maxStoredEventsPerSource: 1500,
      archivePageSize: 1500,
      maxFeedBytes: DEFAULT_MAX_FEED_BYTES,
    },
  );
  assert.deepEqual(
    resolveRetentionPolicy({
      maxEventsPerSource: 0,
      pastEventRetentionDays: -5,
      maxStoredEventsPerSource: 0,
      archivePageSize: -1,
      maxFeedBytes: 1.5,
    }),
    {
      maxEventsPerSource: DEFAULT_MAX_EVENTS_PER_SOURCE,
      pastEventRetentionDays: null,
      archiveEnabled: false,
      maxStoredEventsPerSource: DEFAULT_MAX_EVENTS_PER_SOURCE,
      archivePageSize: DEFAULT_MAX_EVENTS_PER_SOURCE,
      maxFeedBytes: DEFAULT_MAX_FEED_BYTES,
    },
  );
  assert.deepEqual(
    resolveRetentionPolicy({
      maxEventsPerSource: 12.5,
      pastEventRetentionDays: Number.NaN,
    }),
    {
      maxEventsPerSource: DEFAULT_MAX_EVENTS_PER_SOURCE,
      pastEventRetentionDays: null,
      archiveEnabled: false,
      maxStoredEventsPerSource: DEFAULT_MAX_EVENTS_PER_SOURCE,
      archivePageSize: DEFAULT_MAX_EVENTS_PER_SOURCE,
      maxFeedBytes: DEFAULT_MAX_FEED_BYTES,
    },
  );
  assert.equal(resolveRetentionPolicy({ pastEventRetentionDays: 0 }).pastEventRetentionDays, null);
  assert.equal(
    resolveRetentionPolicy({ pastEventRetentionDays: null }).pastEventRetentionDays,
    null,
  );
});

test('age pruning is disabled by default so sparse multi-year sources keep past events', () => {
  const veryOld = makeEventRow({
    key: 'very-old',
    entryUpdatedAt: isoDaysFromNow(-730),
    document: {
      starts_at: isoDaysFromNow(-730),
      ends_at: isoDaysFromNow(-729),
      status: 'scheduled',
    },
  });
  const pruned = selectEventsToPrune([veryOld], NOW, resolveRetentionPolicy(), new Set());
  assert.deepEqual(pruned, []);
});

test('hard cap enforces maxStoredEventsPerSource rather than maxEventsPerSource', () => {
  const policy = resolveRetentionPolicy({
    maxEventsPerSource: 2,
    archiveEnabled: true,
    maxStoredEventsPerSource: 4,
  });
  const rows = [1, 2, 3, 4, 5].map((index) =>
    makeEventRow({
      key: `evt-${index}`,
      entryUpdatedAt: isoDaysFromNow(-100 + index),
      document: {
        starts_at: isoDaysFromNow(-100 + index),
        ends_at: isoDaysFromNow(-99 + index),
        status: 'scheduled',
      },
    }),
  );
  const pruned = selectEventsToPrune(rows, NOW, policy, new Set());
  assert.deepEqual(
    pruned.map((row) => row.key),
    ['evt-1'],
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

test('BridgeStore archive persistence allocates monotonic seq and pruneEvents cleans archives transactionally', () => {
  const store = new BridgeStore(':memory:');
  try {
    const stamp = NOW.toISOString();
    const refA = {
      platform: 'luma' as const,
      sourceId: 'archive-a',
      sourceUrl: 'https://luma.com/archive-a',
      redirectPolicy: 'same-origin' as const,
    };
    const refB = {
      platform: 'luma' as const,
      sourceId: 'archive-b',
      sourceUrl: 'https://luma.com/archive-b',
      redirectPolicy: 'same-origin' as const,
    };
    const sourceA = store.ensureSource(refA, stamp);
    store.ensureSource(refB, stamp);
    assert.equal(sourceA.lastArchiveSeq, 0);

    const row1 = makeEventRow({
      platform: 'luma',
      sourceId: 'archive-a',
      key: 'a-1',
      entryUpdatedAt: isoDaysFromNow(-30),
    });
    const row2 = makeEventRow({
      platform: 'luma',
      sourceId: 'archive-a',
      key: 'a-2',
      entryUpdatedAt: isoDaysFromNow(-20),
    });
    const row3 = makeEventRow({
      platform: 'luma',
      sourceId: 'archive-a',
      key: 'a-3',
      entryUpdatedAt: isoDaysFromNow(-10),
    });
    const rowB = makeEventRow({
      platform: 'luma',
      sourceId: 'archive-b',
      key: 'b-1',
      entryUpdatedAt: isoDaysFromNow(-10),
    });
    store.insertEvent(row1);
    store.insertEvent(row2);
    store.insertEvent(row3);
    store.insertEvent(rowB);

    const makeWrite = (row: EventRow) => ({
      eventKey: row.key,
      eventId: row.identity,
      entryUpdatedAt: row.entryUpdatedAt,
      publishedAt: row.publishedAt,
      documentJson: row.documentJson,
      provenanceJson: row.provenanceJson,
      archivedAt: stamp,
    });

    // Allocate archive #1 (sealed) and archive #2 (open) for source A.
    const archives = store.syncSourceArchives('luma', 'archive-a', {
      newArchives: [
        {
          sealed: true,
          updatedAt: row1.entryUpdatedAt,
          createdAt: stamp,
          entries: [makeWrite(row1)],
        },
        {
          sealed: false,
          updatedAt: row2.entryUpdatedAt,
          createdAt: stamp,
          entries: [makeWrite(row2), makeWrite(row3)],
        },
      ],
    });
    assert.equal(archives.length, 2);
    assert.equal(archives[0]?.seq, 1);
    assert.equal(archives[0]?.sealed, true);
    assert.equal(archives[1]?.seq, 2);
    assert.equal(archives[1]?.sealed, false);
    assert.equal(store.getSource('luma', 'archive-a')?.lastArchiveSeq, 2);
    assert.equal(store.getArchive('luma', 'archive-a', 1)?.seq, 1);
    assert.equal(store.getArchive('luma', 'archive-a', 99), null);
    assert.equal(store.getArchiveEntries('luma', 'archive-a', 2).length, 2);
    assert.equal(store.getArchiveEntriesForSource('luma', 'archive-a').length, 3);

    // Also add an archive on source B to verify cross-source isolation.
    store.syncSourceArchives('luma', 'archive-b', {
      newArchives: [
        {
          sealed: false,
          updatedAt: rowB.entryUpdatedAt,
          createdAt: stamp,
          entries: [makeWrite(rowB)],
        },
      ],
    });

    // Pruning a-1 removes archive #1 (now empty) while keeping archive #2 intact.
    // Archive #2 also loses a-2 (partially pruned) and loses prev-archive #1, so its updated_at advances.
    // Passing b-1 (owned by source B) must NOT delete source B's event or archive.
    const archive2BeforePrune = store.getArchive('luma', 'archive-a', 2);
    assert.ok(archive2BeforePrune);
    const pruneStamp = isoDaysFromNow(-1);
    const deleted = store.pruneEvents('luma', 'archive-a', ['a-1', 'a-2', 'b-1'], pruneStamp);
    assert.equal(deleted, 2);
    assert.equal(store.getArchive('luma', 'archive-a', 1), null);
    const remainingArchives = store.listArchivesForSource('luma', 'archive-a');
    assert.equal(remainingArchives.length, 1);
    assert.equal(remainingArchives[0]?.seq, 2);
    assert.ok(
      Date.parse(remainingArchives[0]!.updatedAt) > Date.parse(archive2BeforePrune.updatedAt),
      'partially pruned archive updatedAt must advance for Last-Modified correctness',
    );
    assert.deepEqual(
      store.getArchiveEntries('luma', 'archive-a', 2).map((entry) => entry.eventKey),
      ['a-3'],
    );
    assert.equal(store.getArchiveEntriesForSource('luma', 'archive-b').length, 1);

    // Creating a new archive allocates seq 3 (never reuses deleted seq 1).
    const afterAlloc = store.syncSourceArchives('luma', 'archive-a', {
      sealSeqs: [2],
      removeEventKeys: ['a-3'],
      newArchives: [],
      nowIso: stamp,
    });
    assert.equal(afterAlloc.length, 0);
    assert.equal(store.getSource('luma', 'archive-a')?.lastArchiveSeq, 2);

    const row4 = makeEventRow({
      platform: 'luma',
      sourceId: 'archive-a',
      key: 'a-4',
      entryUpdatedAt: isoDaysFromNow(-5),
    });
    const row5 = makeEventRow({
      platform: 'luma',
      sourceId: 'archive-a',
      key: 'a-5',
      entryUpdatedAt: isoDaysFromNow(-4),
    });
    store.insertEvent(row4);
    store.insertEvent(row5);
    const finalArchives = store.syncSourceArchives('luma', 'archive-a', {
      newArchives: [
        {
          sealed: true,
          updatedAt: row4.entryUpdatedAt,
          createdAt: stamp,
          entries: [makeWrite(row4)],
        },
      ],
      nowIso: stamp,
    });
    assert.equal(finalArchives.length, 1);
    assert.equal(finalArchives[0]?.seq, 3);
    assert.equal(store.getSource('luma', 'archive-a')?.lastArchiveSeq, 3);

    // Appending archive #4 advances archive #3 updatedAt because #3 gained a next-archive link.
    const seq3Before = store.getArchive('luma', 'archive-a', 3);
    assert.ok(seq3Before);
    const withSeq4 = store.syncSourceArchives('luma', 'archive-a', {
      newArchives: [
        {
          sealed: false,
          updatedAt: row5.entryUpdatedAt,
          createdAt: stamp,
          entries: [makeWrite(row5)],
        },
      ],
      nowIso: isoDaysFromNow(0),
    });
    assert.equal(withSeq4.length, 2);
    const seq3After = store.getArchive('luma', 'archive-a', 3);
    assert.ok(seq3After);
    assert.ok(
      Date.parse(seq3After.updatedAt) > Date.parse(seq3Before.updatedAt),
      'previous tip archive updatedAt must advance when it gains a next-archive link',
    );
  } finally {
    store.close();
  }
});

test('BridgeStore migrates legacy databases lacking last_archive_seq and archive tables', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lintas-migrate-'));
  const dbPath = path.join(tempDir, 'legacy.sqlite');
  try {
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      CREATE TABLE sources (
        platform TEXT NOT NULL,
        source_id TEXT NOT NULL,
        source_url TEXT NOT NULL,
        title TEXT NOT NULL,
        html_url TEXT,
        listing_fingerprint TEXT,
        listing_checked_at TEXT,
        feed_updated_at TEXT,
        external_feed_url TEXT,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (platform, source_id)
      );
      INSERT INTO sources (platform, source_id, source_url, title, created_at, updated_at)
      VALUES ('ics', 'legacy-1', 'https://example.org/legacy.ics', 'Legacy Cal', '${NOW.toISOString()}', '${NOW.toISOString()}');
    `);
    legacy.close();

    const store = new BridgeStore(dbPath);
    try {
      const source = store.getSource('ics', 'legacy-1');
      assert.ok(source);
      assert.equal(source.title, 'Legacy Cal');
      assert.equal(source.lastArchiveSeq, 0);
      assert.deepEqual(store.listArchivesForSource('ics', 'legacy-1'), []);
    } finally {
      store.close();
    }
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
