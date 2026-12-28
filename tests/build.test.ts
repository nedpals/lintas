import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { eventId, validateSafe } from '@openajang/core';
import { parseAtomFeed } from '@openajang/feeds/pure';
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
