import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { eventId, validateSafe } from '@openajang/core';
import { parseAtomFeed } from '@openajang/feeds/pure';
import { buildArchiveFeed, FH_NAMESPACE } from '../src/archive.js';
import { buildFeed, EVENT_TTL_MS, eventJsonFor, LISTING_TTL_MS } from '../src/build.js';
import { MemoryCache } from '../src/cache.js';
import { EventReconciler } from '../src/events.js';
import { icsEventId } from '../src/identity.js';
import { matchSource } from '../src/discover/index.js';
import type { DiscoverFetch } from '../src/discover/types.js';
import { BridgeError } from '../src/errors.js';
import { BridgeStore } from '../src/store.js';

const fixturesDir = path.resolve(import.meta.dirname, 'fixtures');
const fixture = (name: string) => fs.readFileSync(path.join(fixturesDir, name), 'utf-8');
const BASE = 'https://bridge.example';
const START = '2026-11-03T12:00:00.000Z';

type Route = { body: string; contentType?: string; finalUrl?: string; error?: Error };

function makeFetcher(
  routes: Map<string, Route | (() => Route)>,
  requests: string[] = [],
): DiscoverFetch {
  return async (url) => {
    requests.push(url);
    const route = routes.get(url);
    if (!route) throw new Error(`No fixture route for ${url}`);
    const resolved = typeof route === 'function' ? route() : route;
    if (resolved.error) throw resolved.error;
    return {
      html: resolved.body,
      finalUrl: resolved.finalUrl ?? url,
      contentType: resolved.contentType ?? 'text/html; charset=utf-8',
    };
  };
}

function makeClock(start = START) {
  let current = new Date(start);
  return {
    now: () => new Date(current.getTime()),
    advance(ms: number) {
      current = new Date(current.getTime() + ms);
    },
    set(value: string) {
      current = new Date(value);
    },
  };
}

function lumaRoutes(options: { online?: string; calendar?: string; intro?: string } = {}) {
  const calendar =
    options.calendar ??
    fixture('luma-multi-event.html').replace(
      '"featured_items": [',
      '"upcoming": {"entries": [], "has_more": false}, "featured_items": [',
    );
  return new Map<string, Route>([
    ['https://luma.com/citytech', { body: calendar }],
    [
      'https://luma.com/citytech-intro',
      { body: options.intro ?? fixture('luma-realistic-offline.html') },
    ],
    [
      'https://luma.com/citytech-advanced',
      { body: options.online ?? fixture('luma-realistic-online.html') },
    ],
  ]);
}

test('buildFeed resolves a Luma calendar into a deterministic Atom feed', async () => {
  const store = new BridgeStore(':memory:');
  const clock = makeClock();
  const requests: string[] = [];
  const routes = lumaRoutes();
  const deps = {
    store,
    publicBaseUrl: BASE,
    now: clock.now,
    fetchPage: makeFetcher(routes, requests),
  };

  const first = await buildFeed('https://lu.ma/citytech', deps);
  assert.equal(first.kind, 'feed');
  if (first.kind !== 'feed') return;
  assert.equal(first.source.platform, 'luma');
  assert.equal(first.source.title, 'City Tech Community');
  assert.equal(first.source.feedId, `urn:lintas:feed:luma:${first.source.sourceId}`);
  assert.equal(first.source.feedUrl, `${BASE}/feeds/luma/${first.source.sourceId}.atom`);
  assert.equal(first.entries.length, 2);
  assert.equal(first.updated, '2026-11-03T12:00:00Z');
  assert.match(first.etag, /^"[0-9a-f]{64}"$/);
  assert.equal(first.lastModified, 'Tue, 03 Nov 2026 12:00:00 GMT');
  assert.equal(requests.length, 3);

  const parsed = parseAtomFeed(first.xml, { feedUrl: first.source.feedUrl });
  assert.equal(parsed.id, first.source.feedId);
  assert.equal(parsed.title, 'City Tech Community');
  assert.equal(
    parsed.subtitle,
    'Unofficial OpenAjang feed converted from https://luma.com/citytech by lintas',
  );
  assert.equal(parsed.updated, '2026-11-03T12:00:00Z');
  assert.equal(parsed.author?.name, 'lintas');
  assert.equal(parsed.selfUrl, first.source.feedUrl);
  assert.equal(parsed.alternateUrl, 'https://luma.com/citytech');
  assert.equal(parsed.entries.length, 2);
  const ids = parsed.entries.map((entry) => entry.id).sort();
  assert.deepEqual(ids, [
    'https://luma.com/event/evt-synthetic-offline-01',
    'https://luma.com/event/evt-synthetic-online-02',
  ]);
  for (const entry of parsed.entries) {
    assert.equal(entry.usable, true);
    assert.ok(entry.documentUrl?.startsWith(`${BASE}/events/luma/`));
    assert.ok(entry.documentUrl?.endsWith('.json'));
    assert.ok(entry.eventUrl?.startsWith('https://luma.com/'));
    assert.match(entry.summary ?? '', /When: .*Where: /);
    assert.ok(entry.published);
  }

  const rows = store.getEventsForSource('luma', first.source.sourceId);
  assert.equal(rows.length, 2);
  for (const row of rows) {
    const doc = JSON.parse(row.documentJson) as Record<string, unknown>;
    const validation = validateSafe(doc);
    assert.equal(validation.valid, true);
    assert.equal(eventId(validation.event!), row.identity);
    assert.equal(doc.updated_at, START);
    assert.equal(row.docUpdatedAt, START);
    assert.equal(row.publishedAt, START);
    assert.equal(row.canonicalHash.length, 64);
    assert.deepEqual((doc.publisher as { name: string }).name, 'lintas');
    assert.equal(row.listingFingerprint !== null, true);
    const provenance = JSON.parse(row.provenanceJson ?? 'null') as Record<string, unknown>;
    assert.ok(String(provenance.suppliedUrl).startsWith('https://luma.com/citytech-'));
    assert.equal(provenance.sourceHost, 'luma.com');
    assert.equal(provenance.documentUrl, `${BASE}/events/luma/${row.key}.json`);
    assert.ok(provenance.retrievedAt);
    const json = eventJsonFor(store, 'luma', row.key);
    assert.equal(json.kind, 'found');
    if (json.kind !== 'found') return;
    assert.equal(
      eventId(JSON.parse(json.documentJson)),
      parsed.entries.find((e) => e.id === row.identity)?.id,
    );
    assert.match(json.etag, /^"[0-9a-f]{64}"$/);
    assert.equal(json.lastModified, 'Tue, 03 Nov 2026 12:00:00 GMT');
  }

  // Unchanged rebuild within 15 minutes does not fetch or advance anything.
  const second = await buildFeed('https://lu.ma/citytech', deps);
  assert.equal(second.kind, 'feed');
  if (second.kind !== 'feed') return;
  assert.equal(second.xml, first.xml);
  assert.equal(second.etag, first.etag);
  assert.equal(second.lastModified, first.lastModified);
  assert.equal(second.updated, first.updated);
  assert.equal(requests.length, 3);
  store.close();
});

test('freshness re-reads listings every 15 minutes and events every 6 hours', async () => {
  const store = new BridgeStore(':memory:');
  const clock = makeClock();
  const requests: string[] = [];
  const routes = lumaRoutes();
  const deps = {
    store,
    publicBaseUrl: BASE,
    now: clock.now,
    fetchPage: makeFetcher(routes, requests),
  };

  const first = await buildFeed('https://lu.ma/citytech', deps);
  assert.equal(first.kind, 'feed');
  if (first.kind !== 'feed') return;
  assert.equal(requests.length, 3);

  // Listing refresh is due after 15 minutes, but event pages are still fresh.
  clock.advance(LISTING_TTL_MS + 60_000);
  const listingRefresh = await buildFeed('https://lu.ma/citytech', deps);
  assert.equal(listingRefresh.kind, 'feed');
  if (listingRefresh.kind !== 'feed') return;
  assert.equal(requests.length, 4);
  assert.equal(requests[3], 'https://luma.com/citytech');
  assert.equal(listingRefresh.xml, first.xml);
  assert.equal(listingRefresh.etag, first.etag);
  assert.equal(listingRefresh.updated, first.updated);

  // Event re-resolution is due after six hours from the first resolution.
  clock.set(new Date(Date.parse(START) + EVENT_TTL_MS + 60_000).toISOString());
  const eventRefresh = await buildFeed('https://lu.ma/citytech', deps);
  assert.equal(eventRefresh.kind, 'feed');
  if (eventRefresh.kind !== 'feed') return;
  assert.equal(requests.length, 7);
  assert.equal(eventRefresh.xml, first.xml);
  assert.equal(eventRefresh.etag, first.etag);
  assert.equal(eventRefresh.updated, first.updated);

  for (const row of store.getEventsForSource('luma', first.source.sourceId)) {
    assert.equal(row.docUpdatedAt, START);
    assert.equal(row.entryUpdatedAt, START);
  }
  store.close();
});

test('material changes advance entry updated and document updated_at while preserving identity', async () => {
  const store = new BridgeStore(':memory:');
  const clock = makeClock();
  const originalRoutes = lumaRoutes();
  const changedRoutes = lumaRoutes({
    online: fixture('luma-realistic-online.html').replace(
      '"name": "Global Web Standards Forum"',
      '"name": "Global Web Standards Forum 2027"',
    ),
  });
  const deps = {
    store,
    publicBaseUrl: BASE,
    now: clock.now,
    fetchPage: makeFetcher(originalRoutes),
  };

  const first = await buildFeed('https://lu.ma/citytech', deps);
  assert.equal(first.kind, 'feed');
  if (first.kind !== 'feed') return;
  const before = first.entries.find((entry) => entry.id.endsWith('evt-synthetic-online-02'));
  const beforeUntouched = first.entries.find((entry) =>
    entry.id.endsWith('evt-synthetic-offline-01'),
  );
  assert.ok(before && beforeUntouched);
  assert.equal(before.title, 'Global Web Standards Forum');

  clock.advance(60 * 60 * 1000);
  const changed = await buildFeed('https://lu.ma/citytech', {
    ...deps,
    fetchPage: makeFetcher(changedRoutes),
    force: true,
  });
  assert.equal(changed.kind, 'feed');
  if (changed.kind !== 'feed') return;
  const after = changed.entries.find((entry) => entry.id === before.id);
  const untouched = changed.entries.find((entry) => entry.id.endsWith('evt-synthetic-offline-01'));
  assert.ok(after && untouched);
  assert.equal(after.title, 'Global Web Standards Forum 2027');
  assert.equal(after.id, before.id);
  assert.equal(after.published, before.published);
  assert.ok(Date.parse(after.updated) > Date.parse(before.updated));
  const docAfter = after.document as unknown as Record<string, unknown>;
  assert.equal(docAfter.updated_at, new Date(Date.parse(START) + 60 * 60 * 1000).toISOString());
  assert.equal(changed.entries[0]?.id, before.id);
  assert.equal(untouched.updated, beforeUntouched.updated);
  assert.equal(untouched.published, beforeUntouched.published);
  const untouchedRow = store
    .getEventsForSource('luma', first.source.sourceId)
    .find((row) => row.identity.endsWith('evt-synthetic-offline-01'));
  assert.equal(untouchedRow?.docUpdatedAt, START);
  assert.notEqual(changed.etag, first.etag);
  assert.ok(Date.parse(changed.updated) > Date.parse(first.updated));
  store.close();
});

test('same-second material changes advance entry updated and Last-Modified', async () => {
  const store = new BridgeStore(':memory:');
  const clock = makeClock('2026-11-03T12:00:00.400Z');
  const changedRoutes = lumaRoutes({
    online: fixture('luma-realistic-online.html').replace(
      '"name": "Global Web Standards Forum"',
      '"name": "Global Web Standards Forum 2027"',
    ),
  });
  const deps = {
    store,
    publicBaseUrl: BASE,
    now: clock.now,
    fetchPage: makeFetcher(lumaRoutes()),
  };
  const first = await buildFeed('https://lu.ma/citytech', deps);
  assert.equal(first.kind, 'feed');
  if (first.kind !== 'feed') return;
  const before = first.entries.find((entry) => entry.id.endsWith('evt-synthetic-online-02'));
  assert.ok(before);
  assert.equal(before.updated, '2026-11-03T12:00:00Z');

  clock.set('2026-11-03T12:00:00.700Z');
  const changed = await buildFeed('https://lu.ma/citytech', {
    ...deps,
    fetchPage: makeFetcher(changedRoutes),
    force: true,
  });
  assert.equal(changed.kind, 'feed');
  if (changed.kind !== 'feed') return;
  const after = changed.entries.find((entry) => entry.id === before.id);
  assert.ok(after);
  assert.equal(after.updated, '2026-11-03T12:00:01Z');
  assert.equal(after.published, before.published);
  assert.equal(changed.updated, '2026-11-03T12:00:01Z');
  assert.equal(changed.lastModified, 'Tue, 03 Nov 2026 12:00:01 GMT');
  assert.equal(
    (after.document as unknown as Record<string, unknown>).updated_at,
    '2026-11-03T12:00:01.000Z',
  );
  assert.notEqual(changed.etag, first.etag);
  store.close();
});

test('feed updated advances when another entry changes within the same second', async () => {
  const store = new BridgeStore(':memory:');
  const clock = makeClock('2026-11-03T12:00:00.400Z');
  const firstDeps = {
    store,
    publicBaseUrl: BASE,
    now: clock.now,
    fetchPage: makeFetcher(lumaRoutes()),
  };
  const first = await buildFeed('https://lu.ma/citytech', firstDeps);
  assert.equal(first.kind, 'feed');
  if (first.kind !== 'feed') return;
  assert.equal(first.updated, '2026-11-03T12:00:00Z');

  clock.set('2026-11-03T12:00:00.500Z');
  const onlineChanged = lumaRoutes({
    online: fixture('luma-realistic-online.html').replace(
      '"name": "Global Web Standards Forum"',
      '"name": "Global Web Standards Forum 2027"',
    ),
  });
  const second = await buildFeed('https://lu.ma/citytech', {
    ...firstDeps,
    fetchPage: makeFetcher(onlineChanged),
    force: true,
  });
  assert.equal(second.kind, 'feed');
  if (second.kind !== 'feed') return;
  assert.equal(second.updated, '2026-11-03T12:00:01Z');
  const a = second.entries.find((entry) => entry.id.endsWith('evt-synthetic-online-02'));
  const bBefore = second.entries.find((entry) => entry.id.endsWith('evt-synthetic-offline-01'));
  assert.equal(a?.updated, '2026-11-03T12:00:01Z');
  assert.equal(bBefore?.updated, '2026-11-03T12:00:00Z');

  clock.set('2026-11-03T12:00:00.900Z');
  const introChanged = lumaRoutes({
    online: fixture('luma-realistic-online.html').replace(
      '"name": "Global Web Standards Forum"',
      '"name": "Global Web Standards Forum 2027"',
    ),
    intro: fixture('luma-realistic-offline.html').replace(
      '"name": "TypeScript Tech Meetup 2026"',
      '"name": "TypeScript Tech Meetup 2027"',
    ),
  });
  const third = await buildFeed('https://lu.ma/citytech', {
    ...firstDeps,
    fetchPage: makeFetcher(introChanged),
    force: true,
  });
  assert.equal(third.kind, 'feed');
  if (third.kind !== 'feed') return;
  const aAfter = third.entries.find((entry) => entry.id === a?.id);
  const bAfter = third.entries.find((entry) => entry.id === bBefore?.id);
  assert.equal(aAfter?.updated, '2026-11-03T12:00:01Z');
  assert.equal(bAfter?.updated, '2026-11-03T12:00:01Z');
  assert.ok(Date.parse(bAfter?.updated ?? '') > Date.parse(bBefore?.updated ?? ''));
  assert.equal(third.updated, '2026-11-03T12:00:02Z');
  assert.equal(third.lastModified, 'Tue, 03 Nov 2026 12:00:02 GMT');
  assert.notEqual(third.etag, second.etag);
  store.close();
});

test('a new event created within the same second advances feed updated', async () => {
  const store = new BridgeStore(':memory:');
  const clock = makeClock('2026-11-03T12:00:00.400Z');
  const onlyIntro = lumaRoutes();
  onlyIntro.set('https://luma.com/citytech', {
    body: fixture('luma-multi-event.html')
      .replace(/\s*,\s*\{\s*"event": \{\s*"api_id": "evt-multi-02"[\s\S]*?\}\s*\}/, '')
      .replace(
        '"featured_items": [',
        '"upcoming": {"entries": [], "has_more": false}, "featured_items": [',
      ),
  });
  const deps = {
    store,
    publicBaseUrl: BASE,
    now: clock.now,
    fetchPage: makeFetcher(onlyIntro),
  };
  const first = await buildFeed('https://lu.ma/citytech', deps);
  assert.equal(first.kind, 'feed');
  if (first.kind !== 'feed') return;
  assert.equal(first.entries.length, 1);
  assert.equal(first.updated, '2026-11-03T12:00:00Z');

  clock.set('2026-11-03T12:00:00.500Z');
  const second = await buildFeed('https://lu.ma/citytech', {
    ...deps,
    fetchPage: makeFetcher(lumaRoutes()),
    force: true,
  });
  assert.equal(second.kind, 'feed');
  if (second.kind !== 'feed') return;
  assert.equal(second.entries.length, 2);
  assert.equal(second.updated, '2026-11-03T12:00:01Z');
  assert.equal(second.lastModified, 'Tue, 03 Nov 2026 12:00:01 GMT');
  store.close();
});

test('a listing URL that changes Event ID retires the old event and publishes the new one', async () => {
  const store = new BridgeStore(':memory:');
  const clock = makeClock();
  const routes = new Map<string, Route>([
    [
      'https://luma.com/citytech',
      {
        body: fixture('luma-multi-event.html')
          .replace(/\s*,\s*\{\s*"event": \{\s*"api_id": "evt-multi-02"[\s\S]*?\}\s*\}/, '')
          .replace(
            '"featured_items": [',
            '"upcoming": {"entries": [], "has_more": false}, "featured_items": [',
          ),
      },
    ],
    ['https://luma.com/citytech-intro', { body: fixture('luma-realistic-offline.html') }],
  ]);
  const deps = {
    store,
    publicBaseUrl: BASE,
    now: clock.now,
    fetchPage: makeFetcher(routes),
  };
  const first = await buildFeed('https://lu.ma/citytech', deps);
  assert.equal(first.kind, 'feed');
  if (first.kind !== 'feed') return;
  assert.equal(first.entries.length, 1);
  const oldId = first.entries[0]?.id;
  const oldKey = first.entries[0]?.key;
  assert.ok(oldId && oldKey);

  routes.set('https://luma.com/citytech-intro', {
    body: fixture('luma-realistic-online.html'),
  });
  clock.advance(60_000);
  const second = await buildFeed('https://lu.ma/citytech', { ...deps, force: true });
  assert.equal(second.kind, 'feed');
  if (second.kind !== 'feed') return;
  assert.equal(second.entries.length, 1);
  assert.ok(!second.entries.some((entry) => entry.id === oldId));
  assert.ok(second.entries.some((entry) => entry.id.endsWith('evt-synthetic-online-02')));
  assert.ok(
    second.warnings.some((warning) => warning.includes('now resolves to a different Event ID')),
  );
  assert.equal(store.getEventsForSource('luma', first.source.sourceId).length, 1);
  const allRows = store.getEventsForSource('luma', first.source.sourceId, {
    includeRetired: true,
  });
  const oldRow = allRows.find((row) => row.identity === oldId);
  const newRow = allRows.find((row) => row.identity.endsWith('evt-synthetic-online-02'));
  assert.equal(oldRow?.lookupUrl, null);
  assert.ok(oldRow?.retiredAt !== null);
  assert.ok(oldRow?.provenanceJson !== null);
  assert.equal(newRow?.lookupUrl, 'https://luma.com/citytech-intro');
  assert.equal(newRow?.retiredAt, null);
  assert.equal(eventJsonFor(store, 'luma', oldKey).kind, 'gone');
  assert.equal(store.findEventByUrl([oldId]), null);

  const third = await buildFeed('https://lu.ma/citytech', { ...deps, force: true });
  assert.equal(third.kind, 'feed');
  if (third.kind !== 'feed') return;
  assert.equal(third.entries.length, 1);
  assert.ok(
    !third.warnings.some((warning) => warning.includes('now resolves to a different Event ID')),
  );
  store.close();
});

test('upstream updated_at-only changes do not count as material', async () => {
  const store = new BridgeStore(':memory:');
  const clock = makeClock();
  const deps = (routes: Map<string, Route>) => ({
    store,
    publicBaseUrl: BASE,
    now: clock.now,
    fetchPage: makeFetcher(routes),
  });

  const first = await buildFeed('https://lu.ma/citytech', deps(lumaRoutes()));
  assert.equal(first.kind, 'feed');
  if (first.kind !== 'feed') return;

  clock.advance(60_000);
  const changedOnlyStamp = fixture('luma-realistic-online.html').replace(
    '"updated_at": "2026-10-25T14:00:00.000Z"',
    '"updated_at": "2026-11-03T11:59:00.000Z"',
  );
  const second = await buildFeed('https://lu.ma/citytech', {
    ...deps(lumaRoutes({ online: changedOnlyStamp })),
    force: true,
  });
  assert.equal(second.kind, 'feed');
  if (second.kind !== 'feed') return;
  assert.equal(second.xml, first.xml);
  assert.equal(second.etag, first.etag);
  assert.equal(second.updated, first.updated);
  store.close();
});

test('cancellation stays in the feed with a visible label and never removes the entry', async () => {
  const store = new BridgeStore(':memory:');
  const clock = makeClock();
  const cancelled = fixture('luma-realistic-online.html').replace(
    '"name": "Global Web Standards Forum",',
    '"name": "Global Web Standards Forum",\n              "is_canceled": true,',
  );
  const routes = lumaRoutes({ online: cancelled });
  const deps = {
    store,
    publicBaseUrl: BASE,
    now: clock.now,
    fetchPage: makeFetcher(routes),
  };

  const first = await buildFeed('https://lu.ma/citytech', deps);
  assert.equal(first.kind, 'feed');
  if (first.kind !== 'feed') return;
  const entryId = first.entries.find((entry) => entry.id.endsWith('evt-synthetic-online-02'))?.id;
  assert.ok(entryId);

  clock.advance(60_000);
  const cancelledResult = await buildFeed('https://lu.ma/citytech', { ...deps, force: true });
  assert.equal(cancelledResult.kind, 'feed');
  if (cancelledResult.kind !== 'feed') return;
  const entry = cancelledResult.entries.find((item) => item.id === entryId);
  assert.ok(entry);
  assert.equal(entry.status, 'cancelled');
  assert.match(entry.title, /^Cancelled: /);
  assert.match(entry.summary, /^CANCELLED\./);

  const parsed = parseAtomFeed(cancelledResult.xml, { feedUrl: cancelledResult.source.feedUrl });
  assert.equal(parsed.entries.length, 2);
  const parsedEntry = parsed.entries.find((item) => item.id === entryId);
  assert.match(parsedEntry?.title ?? '', /^Cancelled: /);
  store.close();
});

test('events missing from a later listing stay in the feed and refresh after 6 hours', async () => {
  const store = new BridgeStore(':memory:');
  const clock = makeClock();
  const routes = lumaRoutes();
  const requests: string[] = [];
  const deps = {
    store,
    publicBaseUrl: BASE,
    now: clock.now,
    fetchPage: makeFetcher(routes, requests),
  };
  const first = await buildFeed('https://lu.ma/citytech', deps);
  assert.equal(first.kind, 'feed');
  if (first.kind !== 'feed') return;
  const onlineId = 'https://luma.com/event/evt-synthetic-online-02';
  const before = first.entries.find((entry) => entry.id === onlineId);
  assert.ok(before);
  const rowBefore = store.getEventByIdentity('luma', first.source.sourceId, onlineId);
  assert.ok(rowBefore);

  const onlyIntro = fixture('luma-multi-event.html')
    .replace(/\s*,\s*\{\s*"event": \{\s*"api_id": "evt-multi-02"[\s\S]*?\}\s*\}/, '')
    .replace(
      '"featured_items": [',
      '"upcoming": {"entries": [], "has_more": false}, "featured_items": [',
    );
  routes.set('https://luma.com/citytech', { body: onlyIntro });
  clock.advance(LISTING_TTL_MS + 60_000);
  const beforeRetained = requests.length;
  const second = await buildFeed('https://lu.ma/citytech', deps);
  assert.equal(second.kind, 'feed');
  if (second.kind !== 'feed') return;
  assert.equal(second.entries.length, 2);
  assert.equal(second.xml, first.xml);
  assert.equal(second.etag, first.etag);
  // Listing was re-read, but the retained event page was not due before 6 hours.
  assert.equal(requests.length, beforeRetained + 1);
  assert.equal(requests.at(-1), 'https://luma.com/citytech');

  routes.set('https://luma.com/citytech-advanced', {
    body: fixture('luma-realistic-online.html').replace(
      '"name": "Global Web Standards Forum",',
      '"name": "Global Web Standards Forum",\n              "is_canceled": true,',
    ),
  });
  clock.set(new Date(Date.parse(START) + EVENT_TTL_MS + 2 * 60_000).toISOString());
  const third = await buildFeed('https://lu.ma/citytech', deps);
  assert.equal(third.kind, 'feed');
  if (third.kind !== 'feed') return;
  const after = third.entries.find((entry) => entry.id === onlineId);
  assert.ok(after);
  assert.equal(after.status, 'cancelled');
  assert.match(after.title, /^Cancelled: /);
  assert.ok(Date.parse(after.updated) > Date.parse(before.updated));
  assert.equal(after.published, before.published);
  assert.equal(requests.at(-1), 'https://luma.com/citytech-advanced');
  const rowAfter = store.getEventByIdentity('luma', first.source.sourceId, onlineId);
  assert.ok(rowAfter);
  assert.equal(rowAfter.lastSeenAt, rowBefore.lastSeenAt);
  store.close();
});

test('discovery and resolution failures retain the last stored feed', async () => {
  const store = new BridgeStore(':memory:');
  const clock = makeClock();
  const routes = lumaRoutes();
  const deps = {
    store,
    publicBaseUrl: BASE,
    now: clock.now,
    fetchPage: makeFetcher(routes),
  };
  const first = await buildFeed('https://lu.ma/citytech', deps);
  assert.equal(first.kind, 'feed');
  if (first.kind !== 'feed') return;

  routes.set('https://luma.com/citytech', { body: '', error: new Error('upstream down') });
  clock.advance(LISTING_TTL_MS + 60_000);
  const stale = await buildFeed('https://lu.ma/citytech', deps);
  assert.equal(stale.kind, 'feed');
  if (stale.kind !== 'feed') return;
  assert.equal(stale.xml, first.xml);
  assert.equal(stale.etag, first.etag);
  assert.ok(stale.warnings.some((warning) => warning.includes('upstream down')));

  routes.set('https://luma.com/citytech', { body: fixture('luma-multi-event.html') });
  routes.set('https://luma.com/citytech-advanced', { body: '', error: new Error('page down') });
  clock.set(new Date(Date.parse(START) + EVENT_TTL_MS + 2 * 60_000).toISOString());
  const resolveFailed = await buildFeed('https://lu.ma/citytech', { ...deps, force: true });
  assert.equal(resolveFailed.kind, 'feed');
  if (resolveFailed.kind !== 'feed') return;
  assert.equal(resolveFailed.entries.length, 2);
  assert.equal(resolveFailed.etag, first.etag);
  store.close();
});

test('a brand new source with a discovery failure keeps returning the error until retry is due', async () => {
  const store = new BridgeStore(':memory:');
  const clock = makeClock();
  const fetcher = makeFetcher(
    new Map([['https://luma.com/citytech', { body: '', error: new Error('down') }]]),
  );
  const deps = { store, publicBaseUrl: BASE, fetchPage: fetcher, now: clock.now };
  await assert.rejects(
    () => buildFeed('https://lu.ma/citytech', deps),
    (error: unknown) => error instanceof BridgeError && error.message.includes('down'),
  );
  clock.advance(60_000);
  await assert.rejects(
    () => buildFeed('https://lu.ma/citytech', deps),
    (error: unknown) => error instanceof BridgeError && error.status === 502,
  );
  store.close();
});

test('ICS sources become inline documents with stable IDs and material revisions', async () => {
  const store = new BridgeStore(':memory:');
  const clock = makeClock();
  let icsBody = fixture('ics-bridge-multi.ics');
  const routes = new Map<string, Route>([
    ['https://example.org/calendar/events.ics', { body: icsBody, contentType: 'text/calendar' }],
  ]);
  const deps = {
    store,
    publicBaseUrl: BASE,
    now: clock.now,
    fetchPage: makeFetcher(routes),
  };

  const first = await buildFeed('https://example.org/calendar/events.ics', deps);
  assert.equal(first.kind, 'feed');
  if (first.kind !== 'feed') return;
  assert.equal(first.source.platform, 'ics');
  assert.equal(first.source.title, 'Example Community Calendar');
  assert.equal(first.source.htmlUrl, null);
  assert.equal(first.entries.length, 2);
  assert.equal(first.warnings.length, 2);
  const sourceRef = matchSource('https://example.org/calendar/events.ics');
  const firstEntry = first.entries.find(
    (entry) =>
      entry.id === icsEventId(sourceRef.sourceUrl, 'evt-2026-community-meetup@example.org'),
  );
  assert.ok(firstEntry);
  assert.equal(firstEntry.status, 'scheduled');
  const cancelled = first.entries.find((entry) => entry.status === 'cancelled');
  assert.ok(cancelled);
  assert.match(cancelled.title, /^Cancelled: /);

  const parsed = parseAtomFeed(first.xml, { feedUrl: first.source.feedUrl });
  assert.equal(parsed.alternateUrl, undefined);
  assert.equal(parsed.entries.length, 2);
  for (const entry of parsed.entries) {
    assert.ok(entry.documentUrl?.startsWith(`${BASE}/events/ics/`));
    const key = entry
      .documentUrl!.split('/')
      .at(-1)!
      .replace(/\.json$/, '');
    const json = eventJsonFor(store, 'ics', key);
    assert.equal(json.kind, 'found');
    if (json.kind !== 'found') return;
    const doc = JSON.parse(json.documentJson) as Record<string, unknown>;
    assert.equal(eventId(validateSafe(doc).event!), entry.id);
  }

  const second = await buildFeed('https://example.org/calendar/events.ics', deps);
  assert.equal(second.kind, 'feed');
  if (second.kind !== 'feed') return;
  assert.equal(second.xml, first.xml);
  assert.equal(second.etag, first.etag);
  for (const row of store.getEventsForSource('ics', first.source.sourceId)) {
    assert.equal(row.docUpdatedAt, START);
  }

  icsBody = icsBody.replace(
    'SUMMARY:Community Meetup\\, Autumn Edition',
    'SUMMARY:Community Meetup\\, Spring Edition',
  );
  routes.set('https://example.org/calendar/events.ics', {
    body: icsBody,
    contentType: 'text/calendar',
  });
  clock.advance(LISTING_TTL_MS + 60_000);
  const revised = await buildFeed('https://example.org/calendar/events.ics', deps);
  assert.equal(revised.kind, 'feed');
  if (revised.kind !== 'feed') return;
  const revisedEntry = revised.entries.find((entry) => entry.id === firstEntry.id);
  assert.ok(revisedEntry);
  assert.equal(revisedEntry.title, 'Community Meetup, Spring Edition');
  assert.ok(Date.parse(revisedEntry.updated) > Date.parse(firstEntry.updated));
  assert.notEqual(revised.etag, first.etag);
  const row = store.getEventByIdentity('ics', first.source.sourceId, firstEntry.id);
  assert.ok(row);
  const provenance = JSON.parse(row.provenanceJson ?? 'null') as Record<string, unknown>;
  assert.equal(provenance.sourceHost, 'example.org');
  assert.equal(provenance.platform, 'ics');
  assert.equal(provenance.documentUrl, `${BASE}/events/ics/${row.key}.json`);
  assert.equal(new Date(row.docUpdatedAt).toISOString().slice(0, 19) + 'Z', revisedEntry.updated);
  assert.equal(row.publishedAt, START);
  store.close();
});

test('two listing URLs that resolve to one event do not re-resolve on later refreshes', async () => {
  const store = new BridgeStore(':memory:');
  const clock = makeClock();
  const calendar = fixture('luma-multi-event.html').replace(
    '"url": "citytech-advanced"',
    '"url": "citytech-alias"',
  );
  const routes = new Map<string, Route>([
    ['https://luma.com/citytech', { body: calendar }],
    ['https://luma.com/citytech-intro', { body: fixture('luma-realistic-offline.html') }],
    ['https://luma.com/citytech-alias', { body: fixture('luma-realistic-offline.html') }],
  ]);
  const requests: string[] = [];
  const deps = {
    store,
    publicBaseUrl: BASE,
    now: clock.now,
    fetchPage: makeFetcher(routes, requests),
  };

  const first = await buildFeed('https://lu.ma/citytech', deps);
  assert.equal(first.kind, 'feed');
  if (first.kind !== 'feed') return;
  assert.equal(first.entries.length, 1);
  assert.equal(requests.length, 3);

  clock.advance(LISTING_TTL_MS + 60_000);
  const second = await buildFeed('https://lu.ma/citytech', deps);
  assert.equal(second.kind, 'feed');
  if (second.kind !== 'feed') return;
  assert.equal(second.xml, first.xml);
  // Only the listing page was fetched; neither alias triggered another resolve.
  assert.equal(requests.length, 4);
  store.close();
});

test('website discovery surfaces a use-theirs notice for /events.atom publishers', async () => {
  const store = new BridgeStore(':memory:');
  const clock = makeClock();
  let calls = 0;
  const fetcher: DiscoverFetch = async (url) => {
    calls += 1;
    assert.equal(url, 'https://events.example.org/events');
    return {
      html: fixture('website-external-feed.html'),
      finalUrl: url,
      contentType: 'text/html',
    };
  };
  const deps = { store, publicBaseUrl: BASE, now: clock.now, fetchPage: fetcher };
  const result = await buildFeed('https://events.example.org/events', deps);
  assert.equal(result.kind, 'external-feed');
  if (result.kind !== 'external-feed') return;
  assert.equal(result.feedUrl, 'https://events.example.org/events.atom');
  assert.equal(result.title, 'Example Community Events');

  const again = await buildFeed('https://events.example.org/events', deps);
  assert.equal(again.kind, 'external-feed');
  assert.equal(calls, 1);
  const stored = store.listSources();
  assert.equal(stored[0]?.externalFeedUrl, 'https://events.example.org/events.atom');
  store.close();
});

test('a stored external feed notice survives a later discovery failure', async () => {
  const store = new BridgeStore(':memory:');
  const clock = makeClock();
  let fail = false;
  const fetcher: DiscoverFetch = async (url) => {
    if (fail) throw new Error('page down');
    return {
      html: fixture('website-external-feed.html'),
      finalUrl: url,
      contentType: 'text/html',
    };
  };
  const deps = { store, publicBaseUrl: BASE, now: clock.now, fetchPage: fetcher };
  const first = await buildFeed('https://events.example.org/events', deps);
  assert.equal(first.kind, 'external-feed');
  if (first.kind !== 'external-feed') return;
  fail = true;
  clock.advance(LISTING_TTL_MS + 60_000);
  const second = await buildFeed('https://events.example.org/events', deps);
  assert.equal(second.kind, 'external-feed');
  if (second.kind !== 'external-feed') return;
  assert.equal(second.feedUrl, first.feedUrl);
  store.close();
});

test('buildFeed for a Meetup source emits stable Atom XML, valid JSON docs, and ignores DTSTAMP churn', async () => {
  const store = new BridgeStore(':memory:');
  const clock = makeClock();
  const icalBase = fixture('meetup-gdg-london.ics');
  const eventPhysical = fixture('meetup-event-physical.html');
  const eventSecond = fixture('meetup-event-online.html')
    .replaceAll('317944800', '317400112')
    .replaceAll('digital-nomad', 'gdglondon')
    .replaceAll('Remote Founders Coffee Chat', 'Flutter Winter Workshop');

  const routes = new Map<string, Route>([
    [
      'https://www.meetup.com/gdg-london/events/ical/',
      { body: icalBase, contentType: 'text/calendar; charset=utf-8' },
    ],
    [
      'https://www.meetup.com/gdglondon/events/',
      { body: '<html><head><title>GDG London</title></head><body></body></html>' },
    ],
    ['https://www.meetup.com/gdglondon/events/317386955/', { body: eventPhysical }],
    ['https://www.meetup.com/gdglondon/events/317400112/', { body: eventSecond }],
  ]);

  const deps = {
    store,
    publicBaseUrl: BASE,
    now: clock.now,
    fetchPage: makeFetcher(routes),
  };

  const first = await buildFeed('https://www.meetup.com/gdg-london/events/ical/', deps);
  assert.equal(first.kind, 'feed');
  if (first.kind !== 'feed') return;
  assert.equal(first.source.platform, 'meetup');
  assert.equal(first.source.title, 'GDG London');
  assert.equal(first.entries.length, 2);

  const parsed = parseAtomFeed(first.xml, { feedUrl: first.source.feedUrl });
  assert.equal(parsed.entries.length, 2);
  assert.deepEqual(parsed.entries.map((entry) => entry.id).sort(), [
    'urn:lintas:meetup:event:317386955',
    'urn:lintas:meetup:event:317400112',
  ]);

  for (const row of store.getEventsForSource('meetup', first.source.sourceId)) {
    const doc = JSON.parse(row.documentJson) as Record<string, unknown>;
    const validation = validateSafe(doc);
    assert.equal(validation.valid, true);
    assert.equal(eventId(validation.event!), row.identity);
    assert.match(row.identity, /^urn:lintas:meetup:event:\d+$/);
    const provenance = JSON.parse(row.provenanceJson ?? 'null') as Record<string, unknown>;
    assert.equal(provenance.platform, 'meetup');
  }

  // DTSTAMP-only change in iCal keeps XML, ETag, and updated identical.
  routes.set('https://www.meetup.com/gdg-london/events/ical/', {
    body: icalBase.replaceAll('DTSTAMP:20261103T120000Z', 'DTSTAMP:20261226T080000Z'),
    contentType: 'text/calendar; charset=utf-8',
  });
  clock.advance(LISTING_TTL_MS + 60_000);
  const unchanged = await buildFeed('https://www.meetup.com/gdg-london/events/ical/', {
    ...deps,
    force: true,
  });
  assert.equal(unchanged.kind, 'feed');
  if (unchanged.kind !== 'feed') return;
  assert.equal(unchanged.xml, first.xml);
  assert.equal(unchanged.etag, first.etag);
  assert.equal(unchanged.updated, first.updated);

  // Material title change advances updated while keeping the immutable URN ID.
  routes.set('https://www.meetup.com/gdglondon/events/317386955/', {
    body: eventPhysical.replaceAll('Build with AI London', 'Build with AI London 2027'),
  });
  clock.advance(60 * 60 * 1000);
  const changed = await buildFeed('https://www.meetup.com/gdg-london/events/ical/', {
    ...deps,
    force: true,
  });
  assert.equal(changed.kind, 'feed');
  if (changed.kind !== 'feed') return;
  const before = first.entries.find((entry) => entry.id === 'urn:lintas:meetup:event:317386955');
  const after = changed.entries.find((entry) => entry.id === 'urn:lintas:meetup:event:317386955');
  assert.ok(before && after);
  assert.equal(after.title, 'Build with AI London 2027');
  assert.equal(after.id, before.id);
  assert.ok(Date.parse(after.updated) > Date.parse(before.updated));
  assert.notEqual(changed.etag, first.etag);
  store.close();
});

test('buildFeed for a quiet Meetup group merges past events from /events/ HTML when iCal is empty', async () => {
  const store = new BridgeStore(':memory:');
  const clock = makeClock();
  const emptyIcs = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Meetup//Meetup Calendar 1.0//EN',
    'X-ORIGINAL-URL:https://www.meetup.com/durianpy/events/ical/',
    'END:VCALENDAR',
  ].join('\n');

  const eventPast = fixture('meetup-event-physical.html')
    .replaceAll('317386955', '315627147')
    .replaceAll('gdg-london', 'durianpy')
    .replaceAll('Build with AI London', 'DurianPy October Python Night')
    .replace('"status": "ACTIVE"', '"status": "PAST"');
  const eventActive = fixture('meetup-event-physical.html')
    .replaceAll('gdg-london', 'durianpy')
    .replaceAll('Build with AI London', 'DurianPy November Meetup');

  const routes = new Map<string, Route>([
    [
      'https://www.meetup.com/durianpy/events/ical/',
      { body: emptyIcs, contentType: 'text/calendar; charset=utf-8' },
    ],
    ['https://www.meetup.com/durianpy/events/', { body: fixture('meetup-durianpy-events.html') }],
    ['https://www.meetup.com/durianpy/events/315627147/', { body: eventPast }],
    ['https://www.meetup.com/durianpy/events/317386955/', { body: eventActive }],
  ]);

  const result = await buildFeed('https://www.meetup.com/durianpy/', {
    store,
    publicBaseUrl: BASE,
    now: clock.now,
    fetchPage: makeFetcher(routes),
  });
  assert.equal(result.kind, 'feed');
  if (result.kind !== 'feed') return;
  assert.equal(result.source.platform, 'meetup');
  assert.equal(result.source.title, 'DurianPy - Davao Python User Group');
  assert.equal(result.entries.length, 2);
  assert.deepEqual(result.entries.map((entry) => entry.id).sort(), [
    'urn:lintas:meetup:event:315627147',
    'urn:lintas:meetup:event:317386955',
  ]);
  store.close();
});

test('EventReconciler preserves provenance and lookup ownership on rejected revisions and enforces lintas publisher', () => {
  const store = new BridgeStore(':memory:');
  try {
    const source = matchSource('https://lu.ma/citytech');
    store.ensureSource(source, START);
    const reconciler = new EventReconciler({
      store,
      source,
      baseUrl: BASE,
      nowDate: new Date(START),
      nowIso: START,
    });

    const baseDoc = {
      $schema: 'https://openajang.nedpals.xyz/schema/v0.1/event.schema.json',
      openajang: '0.1',
      type: 'event',
      id: 'https://luma.com/event/evt-a',
      title: 'Event A',
      url: 'https://luma.com/event-a',
      status: 'scheduled',
      starts_at: '2026-11-10T10:00:00Z',
      timezone: 'UTC',
      location: {
        type: 'physical',
        physical: {
          name: 'Room 1',
          address: {
            city: 'Davao City',
            country: 'PH',
          },
        },
      },
      organizer: { name: 'Community Org' },
      publisher: { name: 'Original Organizer' },
    };
    const otherDoc = {
      ...baseDoc,
      id: 'https://luma.com/event/evt-b',
      title: 'Event B',
      url: 'https://luma.com/event-b',
    };

    const createdA = reconciler.observe({
      document: baseDoc,
      provenance: {
        suppliedUrl: 'https://luma.com/event-a',
        finalUrl: 'https://luma.com/event-a',
        documentUrl: null,
        sourceHost: 'luma.com',
        retrievedAt: START,
        platform: 'luma',
        kind: 'event',
        outcome: 'retrieved',
        redirectHistory: [],
        viaDiscovery: true,
        relationshipWarnings: [],
      },
      lookup: { url: 'https://luma.com/event-a', fingerprint: 'fp-a' },
      seenInListing: true,
      label: 'https://luma.com/event-a',
    });
    assert.equal(createdA.kind, 'created');

    const createdB = reconciler.observe({
      document: otherDoc,
      provenance: {
        suppliedUrl: 'https://luma.com/event-b',
        finalUrl: 'https://luma.com/event-b',
        documentUrl: null,
        sourceHost: 'luma.com',
        retrievedAt: START,
        platform: 'luma',
        kind: 'event',
        outcome: 'retrieved',
        redirectHistory: [],
        viaDiscovery: true,
        relationshipWarnings: [],
      },
      lookup: { url: 'https://luma.com/event-b', fingerprint: 'fp-b' },
      seenInListing: true,
      label: 'https://luma.com/event-b',
    });
    assert.equal(createdB.kind, 'created');

    const beforeA = store.getEventByIdentity(source.platform, source.sourceId, baseDoc.id);
    const beforeB = store.getEventByIdentity(source.platform, source.sourceId, otherDoc.id);
    assert.ok(beforeA && beforeB);
    assert.equal(
      (JSON.parse(beforeA.documentJson) as { publisher: { name: string } }).publisher.name,
      'lintas',
    );

    // Invalid revision targeting event A via event B's lookup URL must not detach B or overwrite A's provenance.
    const invalidRevision = reconciler.observe({
      document: {
        ...baseDoc,
        title: 'Invalid Updated Title',
        starts_at: 'not-a-valid-date',
      },
      provenance: {
        suppliedUrl: 'https://luma.com/event-b',
        finalUrl: 'https://luma.com/event-b',
        documentUrl: null,
        sourceHost: 'bad.example',
        retrievedAt: '2026-11-04T00:00:00.000Z',
        platform: 'luma',
        kind: 'event',
        outcome: 'retrieved',
        redirectHistory: [],
        viaDiscovery: true,
        relationshipWarnings: [],
      },
      lookup: { url: 'https://luma.com/event-b', fingerprint: 'fp-b-bad' },
      seenInListing: true,
      label: 'https://luma.com/event-b',
    });
    assert.equal(invalidRevision.kind, 'rejected');

    const afterA = store.getEventByIdentity(source.platform, source.sourceId, baseDoc.id);
    const afterB = store.getEventByIdentity(source.platform, source.sourceId, otherDoc.id);
    assert.equal(afterA?.provenanceJson, beforeA.provenanceJson);
    assert.equal(afterA?.documentJson, beforeA.documentJson);
    assert.equal(afterB?.lookupUrl, 'https://luma.com/event-b');
    assert.equal(
      store.getEventLookup(source.platform, source.sourceId, 'https://luma.com/event-b')?.event.key,
      beforeB.key,
    );

    // Hosted documents always set publisher to lintas regardless of upstream publisher.
    const legacyDoc = {
      ...baseDoc,
      id: 'https://luma.com/event/evt-legacy',
      publisher: { name: 'legacy-publisher' },
    };
    const createdLegacy = reconciler.observe({
      document: legacyDoc,
      provenance: {
        suppliedUrl: 'https://luma.com/event-legacy',
        finalUrl: 'https://luma.com/event-legacy',
        documentUrl: null,
        sourceHost: 'luma.com',
        retrievedAt: START,
        platform: 'luma',
        kind: 'event',
        outcome: 'retrieved',
        redirectHistory: [],
        viaDiscovery: true,
        relationshipWarnings: [],
      },
      seenInListing: true,
      label: 'https://luma.com/event-legacy',
    });
    assert.equal(createdLegacy.kind, 'created');
    const legacyRow = store.getEventByIdentity(source.platform, source.sourceId, legacyDoc.id);
    assert.equal(
      (JSON.parse(legacyRow!.documentJson) as { publisher: { name: string } }).publisher.name,
      'lintas',
    );
  } finally {
    store.close();
  }
});

test('failed forced refresh deletes any stale MemoryCache entry', async () => {
  const store = new BridgeStore(':memory:');
  try {
    const cache = new MemoryCache<Awaited<ReturnType<typeof buildFeed>>>({ ttlMs: 60_000 });
    const source = matchSource('https://lu.ma/citytech');
    const cacheKey = `${BASE}|${source.platform}|${source.sourceId}`;
    cache.set(cacheKey, {
      kind: 'external-feed',
      source: {
        platform: source.platform,
        sourceId: source.sourceId,
        sourceUrl: source.sourceUrl,
        title: 'Stale cached feed',
        htmlUrl: null,
        feedId: `urn:lintas:feed:${source.platform}:${source.sourceId}`,
        feedPath: `/feeds/${source.platform}/${source.sourceId}.atom`,
        feedUrl: `${BASE}/feeds/${source.platform}/${source.sourceId}.atom`,
      },
      feedUrl: 'https://stale.example/events.atom',
      title: 'Stale cached feed',
      htmlUrl: null,
    });

    await assert.rejects(
      () =>
        buildFeed('https://lu.ma/citytech', {
          store,
          publicBaseUrl: BASE,
          cache,
          force: true,
          fetchPage: async () => {
            throw new Error('upstream down');
          },
        }),
      (error: unknown) => error instanceof BridgeError && error.status === 502,
    );
    assert.equal(cache.get(cacheKey), undefined);
  } finally {
    store.close();
  }
});

test('retention pruning advances feedUpdatedAt, ETag, and Last-Modified while unchanged refresh stays identical', async () => {
  const store = new BridgeStore(':memory:');
  try {
    const clock = makeClock('2026-11-03T12:00:00.000Z');
    const makeCalendar = (includeOld: boolean) =>
      [
        'BEGIN:VCALENDAR',
        'VERSION:2.0',
        'PRODID:-//Test//Retention//EN',
        'X-WR-CALNAME:Retention Test Calendar',
        ...(includeOld
          ? [
              'BEGIN:VEVENT',
              'UID:evt-old@example.org',
              'DTSTAMP:20261103T120000Z',
              'DTSTART:20261001T100000Z',
              'DTEND:20261001T120000Z',
              'SUMMARY:Old Event',
              'LOCATION:Hall A, Davao City, PH',
              'ORGANIZER;CN=Community:mailto:org@example.org',
              'URL:https://example.org/events/old',
              'END:VEVENT',
            ]
          : []),
        'BEGIN:VEVENT',
        'UID:evt-future@example.org',
        'DTSTAMP:20261103T120000Z',
        'DTSTART:20270601T100000Z',
        'DTEND:20270601T120000Z',
        'SUMMARY:Future Event',
        'LOCATION:Hall B, Davao City, PH',
        'ORGANIZER;CN=Community:mailto:org@example.org',
        'URL:https://example.org/events/future',
        'END:VEVENT',
        'END:VCALENDAR',
      ].join('\r\n');

    let ics = makeCalendar(true);
    const deps = {
      store,
      publicBaseUrl: BASE,
      now: clock.now,
      retention: { maxEventsPerSource: 100, pastEventRetentionDays: 30 },
      fetchPage: async (url: string) => ({
        html: ics,
        finalUrl: url,
        contentType: 'text/calendar',
      }),
    };

    const first = await buildFeed('https://example.org/retention.ics', deps);
    assert.equal(first.kind, 'feed');
    if (first.kind !== 'feed') return;
    assert.equal(first.entries.length, 2);

    // Unchanged refresh within retention keeps byte-identical XML, ETag, and Last-Modified.
    clock.advance(LISTING_TTL_MS + 60_000);
    const unchanged = await buildFeed('https://example.org/retention.ics', deps);
    assert.equal(unchanged.kind, 'feed');
    if (unchanged.kind !== 'feed') return;
    assert.equal(unchanged.entries.length, 2);
    assert.equal(unchanged.xml, first.xml);
    assert.equal(unchanged.etag, first.etag);
    assert.equal(unchanged.lastModified, first.lastModified);

    // Drop the old event from upstream and advance past the 30-day retention window.
    ics = makeCalendar(false);
    clock.advance(45 * 86_400_000);
    const pruned = await buildFeed('https://example.org/retention.ics', deps);
    assert.equal(pruned.kind, 'feed');
    if (pruned.kind !== 'feed') return;
    assert.equal(pruned.entries.length, 1);
    assert.equal(pruned.entries[0]?.title, 'Future Event');
    assert.ok(Date.parse(pruned.updated) > Date.parse(first.updated));
    assert.notEqual(pruned.etag, first.etag);
    assert.notEqual(pruned.lastModified, first.lastModified);
    assert.equal(store.getEventsForSource('ics', pruned.source.sourceId).length, 1);

    // A rediscovered event that is immediately evicted does not change the published feed.
    ics = makeCalendar(true);
    clock.advance(LISTING_TTL_MS + 60_000);
    const capped = await buildFeed('https://example.org/retention.ics', {
      ...deps,
      retention: { ...deps.retention, maxEventsPerSource: 1 },
    });
    assert.equal(capped.kind, 'feed');
    if (capped.kind !== 'feed') return;
    assert.equal(capped.xml, pruned.xml);
    assert.equal(capped.etag, pruned.etag);
    assert.equal(capped.lastModified, pruned.lastModified);
  } finally {
    store.close();
  }
});

interface SyntheticIcsEvent {
  uid: string;
  start: string;
  end: string;
  summary: string;
  status?: 'CONFIRMED' | 'CANCELLED';
  description?: string;
}

function makeIcsCalendar(name: string, events: readonly SyntheticIcsEvent[]): string {
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Test//Archive//EN',
    `X-WR-CALNAME:${name}`,
  ];
  for (const event of events) {
    lines.push(
      'BEGIN:VEVENT',
      `UID:${event.uid}`,
      'DTSTAMP:20261103T120000Z',
      `DTSTART:${event.start}`,
      `DTEND:${event.end}`,
      `SUMMARY:${event.summary}`,
      ...(event.status ? [`STATUS:${event.status}`] : []),
      ...(event.description ? [`DESCRIPTION:${event.description}`] : []),
      'LOCATION:Hall A, Davao City, PH',
      'ORGANIZER;CN=Community:mailto:org@example.org',
      `URL:https://example.org/events/${encodeURIComponent(event.uid)}`,
      'END:VEVENT',
    );
  }
  lines.push('END:VCALENDAR');
  return lines.join('\r\n');
}

test('sparse multi-year source retains old past events by default without age pruning', async () => {
  const store = new BridgeStore(':memory:');
  try {
    const clock = makeClock('2026-11-03T12:00:00.000Z');
    let ics = makeIcsCalendar('Sparse Multi-Year', [
      {
        uid: 'evt-2023@example.org',
        start: '20230501T100000Z',
        end: '20230501T120000Z',
        summary: 'Annual Gathering 2023',
      },
      {
        uid: 'evt-2026@example.org',
        start: '20261110T100000Z',
        end: '20261110T120000Z',
        summary: 'Annual Gathering 2026',
      },
    ]);
    const deps = {
      store,
      publicBaseUrl: BASE,
      now: clock.now,
      fetchPage: async (url: string) => ({
        html: ics,
        finalUrl: url,
        contentType: 'text/calendar',
      }),
    };

    const first = await buildFeed('https://example.org/sparse.ics', deps);
    assert.equal(first.kind, 'feed');
    if (first.kind !== 'feed') return;
    assert.equal(first.entries.length, 2);

    // Drop the 2023 event from upstream and jump 400 days forward; default policy disables age pruning.
    ics = makeIcsCalendar('Sparse Multi-Year', [
      {
        uid: 'evt-2026@example.org',
        start: '20261110T100000Z',
        end: '20261110T120000Z',
        summary: 'Annual Gathering 2026',
      },
    ]);
    clock.advance(400 * 86_400_000);
    const later = await buildFeed('https://example.org/sparse.ics', deps);
    assert.equal(later.kind, 'feed');
    if (later.kind !== 'feed') return;
    assert.equal(later.entries.length, 2);
    assert.ok(later.entries.some((entry) => entry.title === 'Annual Gathering 2023'));
    assert.equal(later.xml.includes('fh:archive'), false);
    assert.equal(later.xml.includes('prev-archive'), false);
  } finally {
    store.close();
  }
});

test('archiveEnabled emits valid RFC 5005 archives, keeps sealed archives immutable on cancellation, and avoids dangling links', async () => {
  const store = new BridgeStore(':memory:');
  try {
    const clock = makeClock('2026-11-01T12:00:00.000Z');
    const sourceUrl = 'https://example.org/archive-cal.ics';
    const events: SyntheticIcsEvent[] = [];
    let ics = '';
    const retention = {
      maxEventsPerSource: 2,
      archiveEnabled: true,
      archivePageSize: 2,
      maxStoredEventsPerSource: 20,
    };
    const deps = {
      store,
      publicBaseUrl: BASE,
      now: clock.now,
      retention,
      fetchPage: async (url: string) => ({
        html: ics,
        finalUrl: url,
        contentType: 'text/calendar',
      }),
    };

    const addEvent = (index: number, daysAhead: number, overrides?: Partial<SyntheticIcsEvent>) => {
      const start = new Date(Date.parse('2027-01-01T10:00:00Z') + daysAhead * 86_400_000);
      const end = new Date(start.getTime() + 2 * 3_600_000);
      const fmt = (d: Date) => `${d.toISOString().replace(/[-:]/g, '').slice(0, 15)}Z`;
      events.push({
        uid: `evt-${index}@example.org`,
        start: fmt(start),
        end: fmt(end),
        summary: `Archive Event ${index}`,
        ...overrides,
      });
      ics = makeIcsCalendar('Archive Test Calendar', events);
    };

    // Add 6 events in distinct steps so overflow fills Archive #1 (sealed, 2), Archive #2 (sealed, 2), and Current (2).
    addEvent(1, 1);
    clock.advance(60_000);
    await buildFeed(sourceUrl, { ...deps, force: true });

    addEvent(2, 2);
    clock.advance(60_000);
    await buildFeed(sourceUrl, { ...deps, force: true });

    addEvent(3, 3);
    clock.advance(60_000);
    await buildFeed(sourceUrl, { ...deps, force: true });

    addEvent(4, 4);
    clock.advance(60_000);
    await buildFeed(sourceUrl, { ...deps, force: true });

    addEvent(5, 5);
    clock.advance(60_000);
    await buildFeed(sourceUrl, { ...deps, force: true });

    addEvent(6, 6);
    clock.advance(60_000);
    const current = await buildFeed(sourceUrl, { ...deps, force: true });
    assert.equal(current.kind, 'feed');
    if (current.kind !== 'feed') return;

    assert.equal(current.entries.length, 2);
    assert.deepEqual(
      current.entries.map((entry) => entry.title),
      ['Archive Event 6', 'Archive Event 5'],
    );
    assert.equal(current.xml.includes('xmlns:fh='), false);
    assert.equal(current.xml.includes('<fh:archive/>'), false);
    assert.equal(current.archiveCount, 2);
    assert.equal(
      current.prevArchiveUrl,
      `${BASE}/feeds/ics/${current.source.sourceId}/archive/2.atom`,
    );
    assert.ok(
      current.xml.includes(
        `<link rel="prev-archive" type="application/atom+xml" href="${current.prevArchiveUrl}"/>`,
      ),
    );

    // parseAtomFeed parses current feed with zero errors and zero warnings.
    const parsedCurrent = parseAtomFeed(current.xml, { feedUrl: current.source.feedUrl });
    assert.equal(parsedCurrent.issues.length, 0);
    assert.equal(parsedCurrent.entries.length, 2);

    // Serving stored events (not due) keeps prev-archive link and exact XML.
    const cachedServe = await buildFeed(sourceUrl, deps);
    assert.equal(cachedServe.kind, 'feed');
    if (cachedServe.kind !== 'feed') return;
    assert.equal(cachedServe.xml, current.xml);
    assert.equal(cachedServe.prevArchiveUrl, current.prevArchiveUrl);

    // buildArchiveFeed returns not_found when archiveEnabled is false or seq is missing.
    assert.equal(
      buildArchiveFeed(store, 'ics', current.source.sourceId, 1, BASE, { archiveEnabled: false })
        .kind,
      'not_found',
    );
    assert.equal(
      buildArchiveFeed(store, 'ics', current.source.sourceId, 99, BASE, retention).kind,
      'not_found',
    );

    const archive1 = buildArchiveFeed(store, 'ics', current.source.sourceId, 1, BASE, retention);
    const archive2 = buildArchiveFeed(store, 'ics', current.source.sourceId, 2, BASE, retention);
    assert.equal(archive1.kind, 'archive');
    assert.equal(archive2.kind, 'archive');
    if (archive1.kind !== 'archive' || archive2.kind !== 'archive') return;

    assert.equal(archive1.sealed, true);
    assert.equal(archive2.sealed, true);
    assert.equal(archive1.prevArchiveUrl, null);
    assert.equal(archive1.nextArchiveUrl, archive2.archiveUrl);
    assert.equal(archive2.prevArchiveUrl, archive1.archiveUrl);
    assert.equal(archive2.nextArchiveUrl, null); // Never points to current.
    assert.ok(archive1.xml.includes(`xmlns:fh="${FH_NAMESPACE}"`));
    assert.ok(archive1.xml.includes('<fh:archive/>'));
    assert.ok(
      archive1.xml.includes(
        `<link rel="current" type="application/atom+xml" href="${current.source.feedUrl}"/>`,
      ),
    );
    assert.ok(
      archive1.xml.includes(
        `<link rel="next-archive" type="application/atom+xml" href="${archive2.archiveUrl}"/>`,
      ),
    );
    assert.ok(
      archive2.xml.includes(
        `<link rel="prev-archive" type="application/atom+xml" href="${archive1.archiveUrl}"/>`,
      ),
    );
    assert.equal(archive2.xml.includes('rel="next-archive"'), false);

    // Both archives share the logical feed id and parse cleanly with ZERO errors/warnings.
    const parsedA1 = parseAtomFeed(archive1.xml, { feedUrl: archive1.archiveUrl });
    const parsedA2 = parseAtomFeed(archive2.xml, { feedUrl: archive2.archiveUrl });
    assert.equal(parsedA1.issues.length, 0);
    assert.equal(parsedA2.issues.length, 0);
    assert.equal(parsedA1.id, current.source.feedId);
    assert.equal(parsedA2.id, current.source.feedId);
    assert.deepEqual(
      archive1.entries.map((entry) => entry.title),
      ['Archive Event 2', 'Archive Event 1'],
    );
    assert.deepEqual(
      archive2.entries.map((entry) => entry.title),
      ['Archive Event 4', 'Archive Event 3'],
    );

    // Every archived entry's hosted JSON resolves via eventJsonFor.
    for (const entry of [...archive1.entries, ...archive2.entries]) {
      const json = eventJsonFor(store, 'ics', entry.key);
      assert.equal(json.kind, 'found');
    }

    // Repeated read is byte-identical.
    const archive1Repeat = buildArchiveFeed(
      store,
      'ics',
      current.source.sourceId,
      1,
      BASE,
      retention,
    );
    assert.equal(archive1Repeat.kind, 'archive');
    if (archive1Repeat.kind === 'archive') {
      assert.equal(archive1Repeat.xml, archive1.xml);
      assert.equal(archive1Repeat.etag, archive1.etag);
      assert.equal(archive1Repeat.lastModified, archive1.lastModified);
    }

    // Late cancellation of Archive Event 1 brings it back to the top of the current feed
    // while sealed Archive #1 stays byte-identical!
    events[0] = { ...events[0]!, status: 'CANCELLED' };
    ics = makeIcsCalendar('Archive Test Calendar', events);
    clock.advance(60_000);
    const afterCancel = await buildFeed(sourceUrl, { ...deps, force: true });
    assert.equal(afterCancel.kind, 'feed');
    if (afterCancel.kind !== 'feed') return;
    assert.equal(afterCancel.entries[0]?.title, 'Cancelled: Archive Event 1');
    assert.equal(afterCancel.entries[0]?.status, 'cancelled');
    assert.match(afterCancel.entries[0]?.summary ?? '', /^CANCELLED\./);
    const cancelledJson = eventJsonFor(store, 'ics', afterCancel.entries[0]!.key);
    assert.equal(cancelledJson.kind, 'found');
    if (cancelledJson.kind === 'found') {
      assert.equal(cancelledJson.document.status, 'cancelled');
    }

    const archive1AfterCancel = buildArchiveFeed(
      store,
      'ics',
      current.source.sourceId,
      1,
      BASE,
      retention,
    );
    assert.equal(archive1AfterCancel.kind, 'archive');
    if (archive1AfterCancel.kind === 'archive') {
      assert.equal(archive1AfterCancel.xml, archive1.xml);
      assert.equal(archive1AfterCancel.etag, archive1.etag);
    }

    // After cancelling Event 1, Event 5 overflowed from current into Archive #3 (open, 1 entry)
    // while sealed Archive #1 (Events 1 & 2) stayed byte-identical!
    const archive3AfterCancel = buildArchiveFeed(
      store,
      'ics',
      current.source.sourceId,
      3,
      BASE,
      retention,
    );
    assert.equal(archive3AfterCancel.kind, 'archive');
    if (archive3AfterCancel.kind === 'archive') {
      assert.equal(archive3AfterCancel.sealed, false);
      assert.deepEqual(
        archive3AfterCancel.entries.map((entry) => entry.title),
        ['Archive Event 5'],
      );
    }

    // Prune Archive Event 1 and 2 via opt-in age retention + dropping them from upstream:
    // Archive #1 is deleted, Archive #2 has no dangling prev-archive link, and Archive #3 stays intact.
    const keptEvents = events.slice(2);
    ics = makeIcsCalendar('Archive Test Calendar', keptEvents);
    clock.advance(400 * 86_400_000);
    const afterPrune = await buildFeed(sourceUrl, {
      ...deps,
      retention: { ...retention, pastEventRetentionDays: 30 },
      force: true,
    });
    assert.equal(afterPrune.kind, 'feed');
    if (afterPrune.kind !== 'feed') return;
    assert.equal(
      buildArchiveFeed(store, 'ics', current.source.sourceId, 1, BASE, retention).kind,
      'not_found',
    );
    const archive2AfterPrune = buildArchiveFeed(
      store,
      'ics',
      current.source.sourceId,
      2,
      BASE,
      retention,
    );
    assert.equal(archive2AfterPrune.kind, 'archive');
    if (archive2AfterPrune.kind === 'archive') {
      assert.equal(archive2AfterPrune.prevArchiveUrl, null);
      assert.equal(archive2AfterPrune.xml.includes('rel="prev-archive"'), false);
    }

    // Push two new events: Event 6 fills & seals Archive #3, Event 7 overflows into Archive #4 (monotonic seq, never reusing 1).
    addEvent(7, 7);
    clock.advance(60_000);
    await buildFeed(sourceUrl, { ...deps, force: true });
    addEvent(8, 8);
    clock.advance(60_000);
    const finalFeed = await buildFeed(sourceUrl, { ...deps, force: true });
    assert.equal(finalFeed.kind, 'feed');
    if (finalFeed.kind !== 'feed') return;
    assert.equal(
      finalFeed.prevArchiveUrl,
      `${BASE}/feeds/ics/${current.source.sourceId}/archive/4.atom`,
    );
    const archive4 = buildArchiveFeed(store, 'ics', current.source.sourceId, 4, BASE, retention);
    assert.equal(archive4.kind, 'archive');
    if (archive4.kind === 'archive') {
      assert.equal(
        archive4.prevArchiveUrl,
        `${BASE}/feeds/ics/${current.source.sourceId}/archive/3.atom`,
      );
      assert.equal(archive4.nextArchiveUrl, null);
    }
  } finally {
    store.close();
  }
});

test('maxFeedBytes trims oldest entries from current feed with warning and archives them when enabled', async () => {
  const store = new BridgeStore(':memory:');
  try {
    const clock = makeClock('2026-11-01T12:00:00.000Z');
    const sourceUrl = 'https://example.org/byte-limit.ics';
    const events: SyntheticIcsEvent[] = [1, 2, 3, 4].map((index) => ({
      uid: `byte-${index}@example.org`,
      start: `20270${index}01T100000Z`,
      end: `20270${index}01T120000Z`,
      summary: `Byte Limited Event ${index}`,
      description: 'X'.repeat(400),
    }));
    const ics = makeIcsCalendar('Byte Limited Calendar', events);
    const deps = {
      store,
      publicBaseUrl: BASE,
      now: clock.now,
      fetchPage: async (url: string) => ({
        html: ics,
        finalUrl: url,
        contentType: 'text/calendar',
      }),
    };

    // First build unbounded to measure actual document size.
    const full = await buildFeed(sourceUrl, deps);
    assert.equal(full.kind, 'feed');
    if (full.kind !== 'feed') return;
    assert.equal(full.entries.length, 4);
    const fullBytes = Buffer.byteLength(full.xml, 'utf8');
    // Smaller than the full 4-entry feed, yet large enough to hold at least 1 entry plus RFC 5005 links.
    const tightLimit = Math.floor(fullBytes * 0.72);

    clock.advance(60_000);
    const bounded = await buildFeed(sourceUrl, {
      ...deps,
      force: true,
      retention: {
        maxEventsPerSource: 10,
        archiveEnabled: true,
        archivePageSize: 10,
        maxFeedBytes: tightLimit,
      },
    });
    assert.equal(bounded.kind, 'feed');
    if (bounded.kind !== 'feed') return;
    assert.ok(Buffer.byteLength(bounded.xml, 'utf8') <= tightLimit);
    assert.ok(bounded.entries.length > 0 && bounded.entries.length < 4);
    assert.ok(bounded.warnings.some((warning) => warning.includes('maxFeedBytes')));
    assert.ok(bounded.prevArchiveUrl);

    // Every trimmed entry is archived across bounded RFC 5005 archive pages <= tightLimit.
    const archives = store.listArchivesForSource('ics', bounded.source.sourceId);
    assert.ok(archives.length >= 1);
    const archivedKeys = new Set<string>();
    for (const row of archives) {
      const page = buildArchiveFeed(store, 'ics', bounded.source.sourceId, row.seq, BASE, {
        archiveEnabled: true,
        maxFeedBytes: tightLimit,
      });
      assert.equal(page.kind, 'archive');
      if (page.kind !== 'archive') return;
      assert.ok(Buffer.byteLength(page.xml, 'utf8') <= tightLimit);
      const parsedArchive = parseAtomFeed(page.xml, { feedUrl: page.archiveUrl });
      assert.equal(parsedArchive.issues.length, 0);
      for (const entry of page.entries) {
        assert.equal(archivedKeys.has(entry.key), false);
        archivedKeys.add(entry.key);
      }
    }
    assert.equal(archivedKeys.size, 4 - bounded.entries.length);
  } finally {
    store.close();
  }
});

test('external native feed source never creates archives and buildArchiveFeed returns not_found', async () => {
  const store = new BridgeStore(':memory:');
  try {
    const clock = makeClock();
    const result = await buildFeed('https://events.example.org/events', {
      store,
      publicBaseUrl: BASE,
      now: clock.now,
      retention: { archiveEnabled: true },
      fetchPage: async (url) => ({
        html: fixture('website-external-feed.html'),
        finalUrl: url,
        contentType: 'text/html',
      }),
    });
    assert.equal(result.kind, 'external-feed');
    assert.deepEqual(
      store.listArchivesForSource(result.source.platform, result.source.sourceId),
      [],
    );
    assert.equal(
      buildArchiveFeed(store, result.source.platform, result.source.sourceId, 1, BASE, {
        archiveEnabled: true,
      }).kind,
      'not_found',
    );
  } finally {
    store.close();
  }
});
