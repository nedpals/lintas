import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { SCHEMA_ID, type OpenAjangEvent } from '@openajang/core';
import { parseAtomFeed } from '@openajang/feeds/pure';
import { createApp } from '../src/api/app.js';
import { SERVICE_AUTHOR } from '../src/identity.js';
import { matchSource } from '../src/discover/index.js';
import type { DiscoverFetch } from '../src/discover/types.js';
import { parseBevy } from '../src/resolver/providers/bevy/parser.js';
import { parseIcs } from '../src/resolver/providers/ics/parser.js';
import { parseWebsite } from '../src/resolver/providers/website/parser.js';
import type { ConversionResult } from '../src/resolver/types.js';
import { resolveSingleEvent } from '../src/resolve-api.js';
import { BridgeStore } from '../src/store.js';

const BASE = 'https://bridge.example';
const LISTING_URL = 'https://organizer.example/events';
const EVENT_PAGE_URL = 'https://organizer.example/events/summit-2026';
const NATIVE_DOC_URL = 'https://organizer.example/events/summit-2026.openajang.json';
const START = '2026-11-03T12:00:00.000Z';

function makeClock(start = START) {
  let current = new Date(start);
  return {
    now: () => new Date(current.getTime()),
    advance(ms: number) {
      current = new Date(current.getTime() + ms);
    },
  };
}

function makeListingHtml(eventHref = EVENT_PAGE_URL): string {
  return `<!DOCTYPE html><html><head><title>Organizer Events</title></head><body><a href="${eventHref}">Summit 2026</a></body></html>`;
}

function makeConvertedResult(url: string): ConversionResult {
  const event = {
    $schema: SCHEMA_ID,
    openajang: '0.1' as const,
    type: 'event' as const,
    id: `${url}#event`,
    url,
    title: 'Summit 2026',
    status: 'scheduled' as const,
    starts_at: '2026-12-10T09:00:00+08:00',
    location: { type: 'physical' as const, physical: { name: 'Main Hall' } },
    organizer: { name: 'Organizer Org' },
    publisher: { name: SERVICE_AUTHOR },
    updated_at: START,
  } as OpenAjangEvent;
  return {
    format: 'openajang-resolver-result',
    version: 1,
    outcome: 'ready',
    event,
    sources: [
      {
        suppliedUrl: url,
        finalUrl: url,
        platform: 'website',
        kind: 'event',
        retrievedAt: START,
        outcome: 'retrieved',
      },
    ],
    evidence: [
      {
        path: '/title',
        sourceIndex: 0,
        locator: 'script[type="application/ld+json"][0]#.name',
        excerpt: 'Summit 2026',
        method: 'structured',
      },
    ],
    issues: [],
    modelRuns: [],
    sourceRelationship: 'unverified',
  };
}

function makeNativeResult(
  url: string,
  options: {
    status?: 'scheduled' | 'cancelled';
    sourceRelationship?: 'source-linked' | 'unverified';
    documentUrl?: string;
    retrievedAt?: string;
    updatedAt?: string;
    title?: string;
  } = {},
): ConversionResult {
  const status = options.status ?? 'scheduled';
  const sourceRelationship = options.sourceRelationship ?? 'source-linked';
  const documentUrl = options.documentUrl ?? NATIVE_DOC_URL;
  const retrievedAt = options.retrievedAt ?? START;
  const updatedAt = options.updatedAt ?? '2026-11-01T08:00:00Z';
  const event = {
    $schema: SCHEMA_ID,
    openajang: '0.1' as const,
    type: 'event' as const,
    url,
    title: options.title ?? 'Summit 2026',
    status,
    starts_at: '2026-12-10T09:00:00+08:00',
    location: { type: 'physical' as const, physical: { name: 'Main Hall' } },
    organizer: { name: 'Organizer Org' },
    publisher: { name: 'Organizer Org', url: 'https://organizer.example' },
    updated_at: updatedAt,
  } as OpenAjangEvent;
  return {
    format: 'openajang-resolver-result',
    version: 1,
    outcome: 'ready',
    event,
    sources: [
      {
        suppliedUrl: url,
        finalUrl: url,
        platform: 'native',
        kind: 'event',
        retrievedAt,
        outcome: 'retrieved',
      },
    ],
    evidence: [
      {
        path: '/title',
        sourceIndex: 0,
        locator: `${documentUrl}#/title`,
        excerpt: event.title,
        method: 'structured',
      },
    ],
    issues: [],
    modelRuns: [],
    sourceRelationship,
    nativeProvenance: {
      suppliedUrl: url,
      finalFetchedUrl: url,
      documentUrl,
      declaredEventUrl: url,
      retrievedAt,
      sourceHost: 'organizer.example',
      redirectHistory: [],
      viaDiscovery: true,
      contentType: 'application/vnd.openajang+json',
      validators: {},
    },
  };
}

test('retired converted row leaves feed, serves 410 over 304 on GET/HEAD, survives cancellation, and can be revived', async () => {
  const store = new BridgeStore(':memory:');
  const clock = makeClock();
  const ref = matchSource(LISTING_URL);
  const feedPath = `/feeds/${ref.platform}/${ref.sourceId}.atom`;
  let currentListing = makeListingHtml(EVENT_PAGE_URL);
  let resolveImpl: (url: string) => Promise<ConversionResult> = async (url) =>
    makeConvertedResult(url);

  const fetchPage: DiscoverFetch = async (url) => {
    if (url === LISTING_URL) {
      return { html: currentListing, finalUrl: LISTING_URL, contentType: 'text/html' };
    }
    throw new Error(`Unexpected fetch ${url}`);
  };

  const app = createApp({
    store,
    publicBaseUrl: BASE,
    now: clock.now,
    fetchPage,
    resolve: (url) => resolveImpl(url),
    apiKeys: ['secret'],
  });

  try {
    store.ensureSource(ref, clock.now().toISOString());

    // Phase 1: listing resolves to converted event A (id: EVENT_PAGE_URL#event, scheduled).
    const firstFeed = await app.request(`${BASE}${feedPath}`);
    assert.equal(firstFeed.status, 200);
    const parsed1 = parseAtomFeed(await firstFeed.text(), { feedUrl: `${BASE}${feedPath}` });
    assert.equal(parsed1.entries.length, 1);
    const oldEntry = parsed1.entries[0]!;
    assert.equal(oldEntry.id, `${EVENT_PAGE_URL}#event`);
    assert.ok(oldEntry.documentUrl?.startsWith(`${BASE}/events/website/`));
    const oldJsonPath = new URL(oldEntry.documentUrl!).pathname;
    const oldKey = oldJsonPath
      .split('/')
      .at(-1)!
      .replace(/\.json$/, '');

    const oldDocRes = await app.request(`${BASE}${oldJsonPath}`);
    assert.equal(oldDocRes.status, 200);
    const oldEtag = oldDocRes.headers.get('etag');
    const oldLastModified = oldDocRes.headers.get('last-modified');
    assert.ok(oldEtag && oldLastModified);

    // Phase 2: listing URL now resolves to a native source-linked document with ID B (= EVENT_PAGE_URL).
    clock.advance(60_000);
    resolveImpl = async (url) =>
      makeNativeResult(url, {
        status: 'scheduled',
        sourceRelationship: 'source-linked',
        retrievedAt: clock.now().toISOString(),
      });
    const refreshNative = await app.request(`${BASE}/admin/refresh`, {
      method: 'POST',
      headers: { authorization: 'Bearer secret', 'content-type': 'application/json' },
      body: JSON.stringify({ source: LISTING_URL }),
    });
    assert.equal(refreshNative.status, 200);

    const secondFeed = await app.request(`${BASE}${feedPath}`);
    assert.equal(secondFeed.status, 200);
    const parsed2 = parseAtomFeed(await secondFeed.text(), { feedUrl: `${BASE}${feedPath}` });
    assert.equal(parsed2.entries.length, 1);
    const nativeEntry = parsed2.entries[0]!;
    assert.equal(nativeEntry.id, EVENT_PAGE_URL);
    assert.equal(nativeEntry.documentUrl, NATIVE_DOC_URL);

    // Old converted URL serves 410 Gone (never 304) even with matching ETag/Last-Modified.
    const goneGet = await app.request(`${BASE}${oldJsonPath}`, {
      headers: { 'If-None-Match': oldEtag, 'If-Modified-Since': oldLastModified },
    });
    assert.equal(goneGet.status, 410);
    const goneBody = (await goneGet.json()) as { error: { code: string; message: string } };
    assert.equal(goneBody.error.code, 'ERR_EVENT_GONE');

    const goneHead = await app.request(`${BASE}${oldJsonPath}`, {
      method: 'HEAD',
      headers: { 'If-None-Match': oldEtag },
    });
    assert.equal(goneHead.status, 410);
    assert.equal(await goneHead.text(), '');

    // Unknown key still returns 404.
    const notFound = await app.request(`${BASE}/events/website/missing-key-000000.json`);
    assert.equal(notFound.status, 404);

    // SQLite row and provenance history remain intact for audit.
    const retiredRow = store.getEventByKey('website', oldKey);
    assert.ok(retiredRow);
    assert.ok(retiredRow.retiredAt !== null);
    assert.equal(retiredRow.lookupUrl, null);
    assert.ok(retiredRow.documentJson.length > 0);
    assert.ok(retiredRow.provenanceJson !== null);

    // Retired row is excluded from active store queries and /api/resolve store lookup.
    assert.equal(store.getEventsForSource(ref.platform, ref.sourceId).length, 1);
    assert.equal(
      store.getEventsForSource(ref.platform, ref.sourceId, { includeRetired: true }).length,
      2,
    );
    assert.equal(store.findEventByUrl([`${EVENT_PAGE_URL}#event`]), null);

    // Phase 3: native event B is cancelled -> NO frozen scheduled ghost for A remains.
    clock.advance(60_000);
    resolveImpl = async (url) =>
      makeNativeResult(url, {
        status: 'cancelled',
        sourceRelationship: 'source-linked',
        retrievedAt: clock.now().toISOString(),
      });
    const refreshCancel = await app.request(`${BASE}/admin/refresh`, {
      method: 'POST',
      headers: { authorization: 'Bearer secret', 'content-type': 'application/json' },
      body: JSON.stringify({ source: LISTING_URL }),
    });
    assert.equal(refreshCancel.status, 200);

    const thirdFeed = await app.request(`${BASE}${feedPath}`);
    assert.equal(thirdFeed.status, 200);
    const parsed3 = parseAtomFeed(await thirdFeed.text(), { feedUrl: `${BASE}${feedPath}` });
    assert.equal(parsed3.entries.length, 1);
    assert.equal(parsed3.entries[0]?.id, EVENT_PAGE_URL);
    assert.match(parsed3.entries[0]?.title ?? '', /^Cancelled: /);

    // Phase 4: previously retired identity A is observed again directly -> cleanly revived.
    const otherUrl = 'https://organizer.example/events/summit-2026-legacy';
    currentListing = `${makeListingHtml(EVENT_PAGE_URL)}<a href="${otherUrl}">Legacy</a>`;
    clock.advance(60_000);
    resolveImpl = async (url) => {
      if (url === otherUrl) {
        const res = makeConvertedResult(EVENT_PAGE_URL);
        return res;
      }
      return makeNativeResult(url, {
        status: 'cancelled',
        sourceRelationship: 'source-linked',
        retrievedAt: clock.now().toISOString(),
      });
    };
    const refreshRevive = await app.request(`${BASE}/admin/refresh`, {
      method: 'POST',
      headers: { authorization: 'Bearer secret', 'content-type': 'application/json' },
      body: JSON.stringify({ source: LISTING_URL }),
    });
    assert.equal(refreshRevive.status, 200);

    const revivedRow = store.getEventByKey('website', oldKey);
    assert.equal(revivedRow?.retiredAt, null);
    const revivedRes = await app.request(`${BASE}${oldJsonPath}`);
    assert.equal(revivedRes.status, 200);

    const fourthFeed = await app.request(`${BASE}${feedPath}`);
    const parsed4 = parseAtomFeed(await fourthFeed.text(), { feedUrl: `${BASE}${feedPath}` });
    assert.equal(parsed4.entries.length, 2);
    assert.ok(parsed4.entries.some((entry) => entry.id === `${EVENT_PAGE_URL}#event`));
  } finally {
    store.close();
  }
});

test('source-linked native links directly to origin, bridge-hosted copy owns publisher/updated_at, and resolveSingleEvent avoids contradictory downgrade', async () => {
  const store = new BridgeStore(':memory:');
  const clock = makeClock();
  const ref = matchSource(LISTING_URL);
  const feedPath = `/feeds/${ref.platform}/${ref.sourceId}.atom`;
  const unverifiedUrl = 'https://organizer.example/events/unverified-talk';
  const unverifiedDocUrl = 'https://other-host.example/unverified.openajang.json';

  const fetchPage: DiscoverFetch = async (url) => {
    if (url === LISTING_URL) {
      return {
        html: `<html><head><title>Org</title></head><body><a href="${EVENT_PAGE_URL}">Native</a><a href="${unverifiedUrl}">Unverified</a></body></html>`,
        finalUrl: LISTING_URL,
        contentType: 'text/html',
      };
    }
    throw new Error(`Unexpected fetch ${url}`);
  };

  let liveResolveCalls = 0;
  const resolve = async (url: string): Promise<ConversionResult> => {
    liveResolveCalls += 1;
    if (url === EVENT_PAGE_URL) {
      return makeNativeResult(url, {
        sourceRelationship: 'source-linked',
        documentUrl: NATIVE_DOC_URL,
        updatedAt: '2026-10-15T10:00:00Z',
        retrievedAt: clock.now().toISOString(),
      });
    }
    return makeNativeResult(url, {
      sourceRelationship: 'unverified',
      documentUrl: unverifiedDocUrl,
      title: 'Unverified Talk',
      updatedAt: '2026-10-15T10:00:00Z',
      retrievedAt: clock.now().toISOString(),
    });
  };

  const app = createApp({
    store,
    publicBaseUrl: BASE,
    now: clock.now,
    fetchPage,
    resolve,
  });

  try {
    store.ensureSource(ref, clock.now().toISOString());
    const feedRes = await app.request(`${BASE}${feedPath}`);
    assert.equal(feedRes.status, 200);
    const parsed = parseAtomFeed(await feedRes.text(), { feedUrl: `${BASE}${feedPath}` });
    assert.equal(parsed.entries.length, 2);

    const linkedEntry = parsed.entries.find((entry) => entry.id === EVENT_PAGE_URL);
    const unverifiedEntry = parsed.entries.find((entry) => entry.id === unverifiedUrl);
    assert.ok(linkedEntry && unverifiedEntry);

    // source-linked native entry links directly to the organizer's origin Document URL.
    assert.equal(linkedEntry.documentUrl, NATIVE_DOC_URL);
    // unverified entry stays routed through bridge-hosted document URL.
    assert.ok(unverifiedEntry.documentUrl?.startsWith(`${BASE}/events/website/`));

    // Bridge-hosted copies ALWAYS own publisher and bridge-managed updated_at.
    for (const row of store.getEventsForSource(ref.platform, ref.sourceId)) {
      const hostedRes = await app.request(`${BASE}/events/${ref.platform}/${row.key}.json`);
      assert.equal(hostedRes.status, 200);
      const hostedDoc = (await hostedRes.json()) as {
        publisher: { name: string };
        updated_at: string;
      };
      assert.deepEqual(hostedDoc.publisher, { name: SERVICE_AUTHOR });
      assert.equal(hostedDoc.updated_at, START);
    }

    // resolveSingleEvent does NOT downgrade a stored source-linked native row to bridge publisher.
    const callsBefore = liveResolveCalls;
    const resolved = await resolveSingleEvent(EVENT_PAGE_URL, {
      store,
      publicBaseUrl: BASE,
      now: clock.now,
      resolve,
    });
    assert.equal(liveResolveCalls, callsBefore + 1);
    assert.equal(resolved.outcome, 'ready');
    assert.equal(resolved.bridge.hostedDocumentUrl, null);
    assert.equal(resolved.bridge.feedUrl, `${BASE}${feedPath}`);
    if (resolved.outcome === 'ready') {
      assert.equal(resolved.sourceRelationship, 'source-linked');
      assert.equal(resolved.nativeProvenance?.documentUrl, NATIVE_DOC_URL);
      assert.equal(resolved.event.publisher.name, 'Organizer Org');
      assert.equal(resolved.event.updated_at, '2026-10-15T10:00:00Z');
    }
  } finally {
    store.close();
  }
});

test('BridgeStore migrates legacy databases missing retired_at idempotently', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lintas-retire-migrate-'));
  const dbPath = path.join(dir, 'legacy.sqlite');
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
      CREATE TABLE events (
        platform TEXT NOT NULL,
        source_id TEXT NOT NULL,
        key TEXT NOT NULL,
        identity TEXT NOT NULL,
        lookup_url TEXT,
        listing_fingerprint TEXT,
        document_json TEXT NOT NULL,
        canonical_hash TEXT NOT NULL,
        published_at TEXT NOT NULL,
        entry_updated_at TEXT NOT NULL,
        doc_updated_at TEXT NOT NULL,
        last_resolved_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (platform, key),
        UNIQUE (platform, source_id, identity),
        FOREIGN KEY (platform, source_id) REFERENCES sources(platform, source_id)
      );
      CREATE TABLE event_lookups (
        platform TEXT NOT NULL,
        source_id TEXT NOT NULL,
        lookup_url TEXT NOT NULL,
        event_key TEXT NOT NULL,
        listing_fingerprint TEXT,
        PRIMARY KEY (platform, source_id, lookup_url),
        FOREIGN KEY (platform, event_key) REFERENCES events(platform, key)
      );
    `);
    legacy.close();

    const store = new BridgeStore(dbPath);
    store.close();
    const reopened = new BridgeStore(dbPath);
    reopened.close();

    const verifyDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const cols = verifyDb.prepare('PRAGMA table_info(events)').all() as Array<{ name: string }>;
      assert.ok(cols.some((col) => col.name === 'provenance_json'));
      assert.ok(cols.some((col) => col.name === 'retired_at'));
    } finally {
      verifyDb.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('converters omit redundant id when canonical public URL already serves as effective Event ID', () => {
  // schema.org: @id identical to canonical url -> omit id
  const schemaHtml = `<script type="application/ld+json">${JSON.stringify({
    '@context': 'https://schema.org',
    '@type': 'Event',
    '@id': 'https://events.example.org/conf-2026',
    url: 'https://events.example.org/conf-2026',
    name: 'Conf 2026',
    startDate: '2026-12-01T10:00:00Z',
    location: { '@type': 'Place', name: 'Hall' },
  })}</script>`;
  const web = parseWebsite(schemaHtml, 'https://events.example.org/conf-2026');
  assert.equal(web.candidate.url, 'https://events.example.org/conf-2026');
  assert.equal(web.candidate.id, undefined);

  // Bevy __NEXT_DATA__ omits id
  const bevyHtml = `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
    page: '/events/details/[eventslug]',
    props: {
      pageProps: {
        eventData: {
          title: 'Bevy Meetup',
          url: 'https://gdg.community.dev/events/details/gdg-davao-presents-meetup/',
          start_date_iso: '2026-12-01T10:00:00+08:00',
          audience_type: 'IN_PERSON',
          venue_name: 'Main Hall',
        },
      },
    },
  })}</script>`;
  const bevy = parseBevy(
    bevyHtml,
    'https://gdg.community.dev/events/details/gdg-davao-presents-meetup/',
  );
  assert.equal(
    bevy.candidate.url,
    'https://gdg.community.dev/events/details/gdg-davao-presents-meetup/',
  );
  assert.equal(bevy.candidate.id, undefined);

  // ICS parser omits id for opaque UIDs and uses canonical VEVENT URL
  const ics = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'BEGIN:VEVENT',
    'UID:opaque-123@example.org',
    'SUMMARY:ICS Meetup',
    'DTSTART:20261201T100000Z',
    'URL:https://example.org/events/ics-meetup',
    'LOCATION:Hall',
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n');
  const icsExt = parseIcs(ics, 'https://example.org/events.ics');
  assert.equal(icsExt.candidate.url, 'https://example.org/events/ics-meetup');
  assert.equal(icsExt.candidate.id, undefined);
});
