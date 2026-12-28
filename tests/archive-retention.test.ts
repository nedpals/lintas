import assert from 'node:assert/strict';
import test from 'node:test';
import { eventId, validateSafe, type OpenAjangEvent } from '@openajang/core';
import { parseAtomFeed, type ParsedAtomEntry } from '@openajang/feeds/pure';
import * as cheerio from 'cheerio';
import { createApp } from '../src/api/app.js';
import { buildFeed, EVENT_TTL_MS, LISTING_TTL_MS } from '../src/build.js';
import { matchSource } from '../src/discover/index.js';
import type { Discoverer, DiscoveredUrlItem, SourceRef } from '../src/discover/types.js';
import type { RetentionPolicy } from '../src/retention.js';
import type { ConversionResult } from '../src/resolver/types.js';
import { BridgeStore } from '../src/store.js';

const BASE = 'https://lintas.example';
const DAY_MS = 86_400_000;
const FH_NS = 'http://purl.org/syndication/history/1.0';
const SOURCE_URL = 'https://luma.com/archive-test';

interface SyntheticEventSpec {
  slug: string;
  id?: string;
  title: string;
  startsAt: string;
  endsAt?: string;
  status?: 'scheduled' | 'cancelled' | 'postponed';
  description?: string;
  fingerprint?: string;
}

interface ParsedArchiveMeta {
  feedId: string;
  hasFhNamespace: boolean;
  hasArchiveElement: boolean;
  selfUrl: string | null;
  currentUrl: string | null;
  prevArchiveUrl: string | null;
  nextArchiveUrl: string | null;
}

interface ConsumerState {
  currentUrl: string;
  etag: string | null;
  lastModified: string | null;
  entriesById: Map<string, ParsedAtomEntry>;
  documentsById: Map<string, OpenAjangEvent>;
}

function makeEventDocument(spec: SyntheticEventSpec): OpenAjangEvent {
  const url = `https://luma.com/events/${spec.slug}`;
  return {
    $schema: 'https://openajang.nedpals.xyz/schema/v0.1/event.schema.json',
    openajang: '0.1',
    type: 'event',
    id: spec.id ?? `urn:test:event:${spec.slug}`,
    title: spec.title,
    url,
    status: spec.status ?? 'scheduled',
    starts_at: spec.startsAt,
    ...(spec.endsAt ? { ends_at: spec.endsAt } : {}),
    timezone: 'UTC',
    ...(spec.description ? { description: spec.description } : {}),
    location: {
      type: 'physical',
      physical: {
        name: 'Community Hall',
        address: {
          city: 'Davao City',
          country: 'PH',
        },
      },
    },
    organizer: {
      name: 'Archive Test Collective',
      url: SOURCE_URL,
    },
    publisher: {
      name: 'lintas',
    },
  } as OpenAjangEvent;
}

function makeConversionResult(
  url: string,
  event: OpenAjangEvent,
  nowIso: string,
): ConversionResult {
  return {
    format: 'openajang-resolver-result',
    version: 1,
    outcome: 'ready',
    event,
    sources: [
      {
        suppliedUrl: url,
        finalUrl: url,
        platform: 'luma',
        kind: 'event',
        retrievedAt: nowIso,
        outcome: 'retrieved',
      },
    ],
    evidence: [],
    issues: [],
    modelRuns: [],
    sourceRelationship: 'source-linked',
  };
}

function makeHarness(
  options: { start?: string; retention?: Partial<RetentionPolicy>; apiKeys?: string[] } = {},
) {
  const store = new BridgeStore(':memory:');
  let current = new Date(options.start ?? '2026-12-01T12:00:00.000Z');
  let listingEvents: SyntheticEventSpec[] = [];
  const eventCatalog = new Map<string, SyntheticEventSpec>();
  const failingUrls = new Set<string>();
  const sourceRef = matchSource(SOURCE_URL);

  const syntheticDiscoverer: Discoverer = {
    platform: 'luma',
    match(url) {
      if (url.hostname === 'luma.com') {
        return sourceRef;
      }
      return null;
    },
    async discover({ source }) {
      const items: DiscoveredUrlItem[] = listingEvents.map((spec) => ({
        kind: 'url',
        url: `https://luma.com/events/${spec.slug}`,
        fingerprint:
          spec.fingerprint ??
          `${spec.id ?? spec.slug}|${spec.title}|${spec.status ?? 'scheduled'}|${spec.startsAt}|${spec.description ?? ''}`,
      }));
      return {
        kind: 'events',
        title: 'Archive Test Feed',
        htmlUrl: source.sourceUrl,
        items,
        warnings: [],
      };
    },
  };

  const resolve = async (url: string): Promise<ConversionResult> => {
    if (failingUrls.has(url)) {
      throw new Error(`Simulated upstream failure for ${url}`);
    }
    const spec = eventCatalog.get(url);
    if (!spec) {
      throw new Error(`Unknown event URL: ${url}`);
    }
    return makeConversionResult(url, makeEventDocument(spec), current.toISOString());
  };

  const app = createApp({
    store,
    publicBaseUrl: BASE,
    now: () => new Date(current.getTime()),
    discoverers: [syntheticDiscoverer],
    resolve,
    retention: options.retention,
    apiKeys: options.apiKeys ?? [],
    cacheOptions: { ttlMs: 60_000 },
  });

  const setEvents = (events: SyntheticEventSpec[], listed: SyntheticEventSpec[] = events) => {
    listingEvents = [...listed];
    for (const spec of events) {
      eventCatalog.set(`https://luma.com/events/${spec.slug}`, spec);
    }
  };

  const putEvent = (spec: SyntheticEventSpec, includeInListing = true) => {
    const url = `https://luma.com/events/${spec.slug}`;
    eventCatalog.set(url, spec);
    if (includeInListing) {
      const index = listingEvents.findIndex((item) => item.slug === spec.slug);
      if (index === -1) listingEvents.push(spec);
      else listingEvents[index] = spec;
    }
  };

  const removeFromListing = (...slugs: string[]) => {
    const removed = new Set(slugs);
    listingEvents = listingEvents.filter((item) => !removed.has(item.slug));
  };

  const refresh = async (force = true) => {
    const result = await buildFeed(SOURCE_URL, {
      store,
      publicBaseUrl: BASE,
      now: () => new Date(current.getTime()),
      discoverers: [syntheticDiscoverer],
      resolve,
      retention: options.retention,
      force,
    });
    assert.equal(result.kind, 'feed');
    return result;
  };

  const feedPath = `/feeds/luma/${sourceRef.sourceId}.atom`;
  const archivePath = (seq: number) => `/feeds/luma/${sourceRef.sourceId}/archive/${seq}.atom`;

  return {
    app,
    store,
    sourceRef,
    feedPath,
    feedUrl: `${BASE}${feedPath}`,
    archivePath,
    archiveUrl: (seq: number) => `${BASE}${archivePath(seq)}`,
    now: () => new Date(current.getTime()),
    advance: (ms: number) => {
      current = new Date(current.getTime() + ms);
    },
    setEvents,
    putEvent,
    removeFromListing,
    failUrl: (slug: string) => failingUrls.add(`https://luma.com/events/${slug}`),
    clearFailure: (slug: string) => failingUrls.delete(`https://luma.com/events/${slug}`),
    refresh,
  };
}

function parseRfc5005Meta(xml: string): ParsedArchiveMeta {
  const $ = cheerio.load(xml, { xmlMode: true });
  const feed = $('feed').first();
  const relHref = (rel: string): string | null => {
    const href = feed.children(`link[rel="${rel}"]`).attr('href');
    return href ?? null;
  };
  const fhAttr = feed.attr('xmlns:fh') ?? null;
  const hasArchiveElement = feed.children('fh\\:archive').length > 0;
  return {
    feedId: feed.children('id').first().text(),
    hasFhNamespace: fhAttr === FH_NS,
    hasArchiveElement,
    selfUrl: relHref('self'),
    currentUrl: relHref('current'),
    prevArchiveUrl: relHref('prev-archive'),
    nextArchiveUrl: relHref('next-archive'),
  };
}

function mergeNewest(map: Map<string, ParsedAtomEntry>, entry: ParsedAtomEntry): void {
  const existing = map.get(entry.id);
  if (!existing) {
    map.set(entry.id, entry);
    return;
  }
  const existingMs = Date.parse(existing.updated ?? '');
  const nextMs = Date.parse(entry.updated ?? '');
  if (nextMs >= existingMs) {
    map.set(entry.id, entry);
  }
}

/**
 * Independent RFC 5005 + OpenAjang Atom consumer.
 * Uses only standard HTTP GET, conditional validators, parseAtomFeed,
 * standard Atom link relations (prev-archive, next-archive, current), and
 * typed application/vnd.openajang+json alternate links.
 */
async function backfillConsumer(
  app: ReturnType<typeof createApp>,
  startFeedUrl: string,
  options: { maxPages?: number } = {},
): Promise<{
  state: ConsumerState;
  fetchedUrls: string[];
  archiveMetas: Array<{
    url: string;
    meta: ParsedArchiveMeta;
    etag: string | null;
    lastModified: string | null;
  }>;
  currentMeta: ParsedArchiveMeta;
}> {
  const maxPages = options.maxPages ?? 20;
  const fetchedUrls: string[] = [];
  const visited = new Set<string>();
  const entriesById = new Map<string, ParsedAtomEntry>();
  const archiveMetas: Array<{
    url: string;
    meta: ParsedArchiveMeta;
    etag: string | null;
    lastModified: string | null;
  }> = [];

  const firstResp = await app.request(startFeedUrl);
  fetchedUrls.push(startFeedUrl);
  assert.equal(firstResp.status, 200, `expected 200 for current feed ${startFeedUrl}`);
  const currentXml = await firstResp.text();
  const currentMeta = parseRfc5005Meta(currentXml);
  assert.equal(currentMeta.hasArchiveElement, false, 'current feed must not declare <fh:archive/>');
  const parsedCurrent = parseAtomFeed(currentXml, { feedUrl: startFeedUrl });
  assert.deepEqual(
    parsedCurrent.issues,
    [],
    `current feed parse issues: ${JSON.stringify(parsedCurrent.issues)}`,
  );
  for (const entry of parsedCurrent.entries) {
    mergeNewest(entriesById, entry);
  }
  visited.add(startFeedUrl);

  let nextUrl = currentMeta.prevArchiveUrl;
  while (nextUrl) {
    assert.ok(!visited.has(nextUrl), `cycle detected while following prev-archive: ${nextUrl}`);
    assert.ok(archiveMetas.length < maxPages, `exceeded archive traversal budget (${maxPages})`);
    visited.add(nextUrl);

    const archiveResp = await app.request(nextUrl);
    fetchedUrls.push(nextUrl);
    assert.equal(archiveResp.status, 200, `expected 200 for archive ${nextUrl}`);
    assert.equal(archiveResp.headers.get('content-type'), 'application/atom+xml; charset=utf-8');
    const xml = await archiveResp.text();
    const meta = parseRfc5005Meta(xml);
    assert.equal(meta.hasFhNamespace, true, `archive ${nextUrl} must declare xmlns:fh`);
    assert.equal(meta.hasArchiveElement, true, `archive ${nextUrl} must contain <fh:archive/>`);
    assert.equal(meta.currentUrl, startFeedUrl, `archive ${nextUrl} current link mismatch`);
    assert.equal(meta.feedId, currentMeta.feedId, `archive ${nextUrl} must share feed <id>`);

    const parsed = parseAtomFeed(xml, { feedUrl: nextUrl });
    assert.deepEqual(
      parsed.issues,
      [],
      `archive parse issues for ${nextUrl}: ${JSON.stringify(parsed.issues)}`,
    );
    for (const entry of parsed.entries) {
      mergeNewest(entriesById, entry);
    }

    archiveMetas.push({
      url: nextUrl,
      meta,
      etag: archiveResp.headers.get('etag'),
      lastModified: archiveResp.headers.get('last-modified'),
    });
    nextUrl = meta.prevArchiveUrl;
  }

  // Hydrate every typed JSON link and verify effective Event IDs match.
  const documentsById = new Map<string, OpenAjangEvent>();
  for (const [id, entry] of entriesById.entries()) {
    assert.ok(entry.documentUrl, `entry ${id} is missing typed JSON documentUrl`);
    const docResp = await app.request(entry.documentUrl);
    fetchedUrls.push(entry.documentUrl);
    assert.equal(docResp.status, 200, `expected 200 for JSON document ${entry.documentUrl}`);
    assert.equal(
      docResp.headers.get('content-type'),
      'application/vnd.openajang+json; charset=utf-8',
    );
    const docJson = await docResp.json();
    const validated = validateSafe(docJson);
    assert.equal(validated.valid, true, `invalid OpenAjang JSON at ${entry.documentUrl}`);
    assert.equal(eventId(validated.event!), id, 'JSON document Event ID must match Atom entry id');
    documentsById.set(id, validated.event!);
  }

  return {
    state: {
      currentUrl: startFeedUrl,
      etag: firstResp.headers.get('etag'),
      lastModified: firstResp.headers.get('last-modified'),
      entriesById,
      documentsById,
    },
    fetchedUrls,
    archiveMetas,
    currentMeta,
  };
}

async function pollIncrementalConsumer(
  app: ReturnType<typeof createApp>,
  state: ConsumerState,
): Promise<{ status: number; fetchedUrls: string[]; updatedCount: number }> {
  const headers: Record<string, string> = {};
  if (state.etag) headers['If-None-Match'] = state.etag;
  else if (state.lastModified) headers['If-Modified-Since'] = state.lastModified;

  const fetchedUrls = [state.currentUrl];
  const resp = await app.request(state.currentUrl, { headers });
  if (resp.status === 304) {
    return { status: 304, fetchedUrls, updatedCount: 0 };
  }
  assert.equal(resp.status, 200);
  const xml = await resp.text();
  const parsed = parseAtomFeed(xml, { feedUrl: state.currentUrl });
  assert.deepEqual(parsed.issues, []);

  let updatedCount = 0;
  for (const entry of parsed.entries) {
    const prev = state.entriesById.get(entry.id);
    if (!prev || prev.updated !== entry.updated) {
      mergeNewest(state.entriesById, entry);
      if (entry.documentUrl) {
        const docResp = await app.request(entry.documentUrl);
        fetchedUrls.push(entry.documentUrl);
        assert.equal(docResp.status, 200);
        const validated = validateSafe(await docResp.json());
        assert.equal(validated.valid, true);
        state.documentsById.set(entry.id, validated.event!);
      }
      updatedCount += 1;
    }
  }
  state.etag = resp.headers.get('etag');
  state.lastModified = resp.headers.get('last-modified');
  return { status: 200, fetchedUrls, updatedCount };
}

test('1. sparse multi-year source keeps all events by default without 90-day pruning', async () => {
  const h = makeHarness({ start: '2026-12-01T12:00:00.000Z' });
  const events: SyntheticEventSpec[] = [
    {
      slug: 'evt-2022',
      title: 'Summit 2022',
      startsAt: '2022-03-10T10:00:00Z',
      endsAt: '2022-03-10T12:00:00Z',
    },
    {
      slug: 'evt-2023',
      title: 'Summit 2023',
      startsAt: '2023-05-14T10:00:00Z',
      endsAt: '2023-05-14T12:00:00Z',
    },
    {
      slug: 'evt-2024',
      title: 'Summit 2024',
      startsAt: '2024-07-20T10:00:00Z',
      endsAt: '2024-07-20T12:00:00Z',
    },
    {
      slug: 'evt-2025',
      title: 'Summit 2025',
      startsAt: '2025-09-01T10:00:00Z',
      endsAt: '2025-09-01T12:00:00Z',
    },
    {
      slug: 'evt-2026',
      title: 'Summit 2026',
      startsAt: '2026-12-20T10:00:00Z',
      endsAt: '2026-12-20T12:00:00Z',
    },
  ];
  h.setEvents(events);

  await h.refresh(true);

  // Advance well past 90 days and drop older events from the upstream listing.
  h.advance(200 * DAY_MS);
  h.removeFromListing('evt-2022', 'evt-2023', 'evt-2024', 'evt-2025');
  await h.refresh(true);

  const backfill = await backfillConsumer(h.app, h.feedUrl);
  assert.equal(backfill.archiveMetas.length, 0);
  assert.equal(backfill.state.entriesById.size, 5);
  for (const spec of events) {
    assert.ok(backfill.state.documentsById.has(`urn:test:event:${spec.slug}`));
  }
});

test('2 & 3. archive backfill, validators, HEAD, CORS, and routine incremental polling', async () => {
  const h = makeHarness({
    start: '2026-01-01T12:00:00.000Z',
    retention: {
      maxEventsPerSource: 2,
      archiveEnabled: true,
      archivePageSize: 2,
      maxStoredEventsPerSource: 20,
    },
  });

  // Publish in waves so entryUpdatedAt order is deterministic.
  h.setEvents([
    {
      slug: 'e1',
      title: 'Event 1',
      startsAt: '2026-01-10T10:00:00Z',
      endsAt: '2026-01-10T12:00:00Z',
    },
    {
      slug: 'e2',
      title: 'Event 2',
      startsAt: '2026-01-11T10:00:00Z',
      endsAt: '2026-01-11T12:00:00Z',
    },
  ]);
  await h.refresh(true);

  h.advance(DAY_MS);
  h.putEvent({
    slug: 'e3',
    title: 'Event 3',
    startsAt: '2026-02-10T10:00:00Z',
    endsAt: '2026-02-10T12:00:00Z',
  });
  h.putEvent({
    slug: 'e4',
    title: 'Event 4',
    startsAt: '2026-02-11T10:00:00Z',
    endsAt: '2026-02-11T12:00:00Z',
  });
  await h.refresh(true);

  h.advance(DAY_MS);
  h.putEvent({
    slug: 'e5',
    title: 'Event 5',
    startsAt: '2026-06-10T10:00:00Z',
    endsAt: '2026-06-10T12:00:00Z',
  });
  h.putEvent({
    slug: 'e6',
    title: 'Event 6',
    startsAt: '2026-06-11T10:00:00Z',
    endsAt: '2026-06-11T12:00:00Z',
  });
  await h.refresh(true);

  h.advance(DAY_MS);
  h.putEvent({
    slug: 'e7',
    title: 'Event 7',
    startsAt: '2026-12-10T10:00:00Z',
    endsAt: '2026-12-10T12:00:00Z',
  });
  await h.refresh(true);

  const backfill = await backfillConsumer(h.app, h.feedUrl);
  assert.equal(backfill.state.entriesById.size, 7);
  assert.equal(backfill.state.documentsById.size, 7);
  assert.ok(backfill.archiveMetas.length >= 2);

  // Verify bidirectional prev-archive / next-archive chain integrity.
  for (let i = 0; i < backfill.archiveMetas.length; i += 1) {
    const current = backfill.archiveMetas[i]!;
    const older = backfill.archiveMetas[i + 1];
    const newer = backfill.archiveMetas[i - 1];
    assert.equal(current.meta.prevArchiveUrl, older?.url ?? null);
    assert.equal(current.meta.nextArchiveUrl, newer?.url ?? null);
  }

  // Verify CORS, HEAD, ETag 304, and If-Modified-Since 304 on an archive route.
  const firstArchive = backfill.archiveMetas[0]!;
  assert.ok(firstArchive.etag && firstArchive.lastModified);

  const corsResp = await h.app.request(firstArchive.url, {
    headers: { Origin: 'https://reader.example' },
  });
  assert.equal(corsResp.status, 200);
  assert.equal(corsResp.headers.get('access-control-allow-origin'), '*');

  const headResp = await h.app.request(firstArchive.url, { method: 'HEAD' });
  assert.equal(headResp.status, 200);
  assert.equal(await headResp.text(), '');
  assert.equal(headResp.headers.get('etag'), firstArchive.etag);

  const notModEtag = await h.app.request(firstArchive.url, {
    headers: { 'If-None-Match': firstArchive.etag },
  });
  assert.equal(notModEtag.status, 304);
  assert.equal(await notModEtag.text(), '');

  const notModDate = await h.app.request(firstArchive.url, {
    headers: { 'If-Modified-Since': firstArchive.lastModified },
  });
  assert.equal(notModDate.status, 304);

  // Routine incremental refresh: unchanged returns 304 with zero archive fetches.
  const unchanged = await pollIncrementalConsumer(h.app, backfill.state);
  assert.equal(unchanged.status, 304);
  assert.deepEqual(unchanged.fetchedUrls, [h.feedUrl]);

  // Publish one new event; incremental poll fetches only current feed + new JSON, never archives.
  h.advance(LISTING_TTL_MS + 60_000);
  h.putEvent({
    slug: 'e8',
    title: 'Event 8',
    startsAt: '2026-12-20T10:00:00Z',
    endsAt: '2026-12-20T12:00:00Z',
  });
  const updated = await pollIncrementalConsumer(h.app, backfill.state);
  assert.equal(updated.status, 200);
  assert.equal(updated.updatedCount, 1);
  assert.ok(updated.fetchedUrls.every((url) => !url.includes('/archive/')));
  assert.ok(backfill.state.documentsById.has('urn:test:event:e8'));
});

test('4. late correction and cancellation of an archived past event keeps sealed archive immutable', async () => {
  const h = makeHarness({
    start: '2026-01-01T12:00:00.000Z',
    retention: {
      maxEventsPerSource: 2,
      archiveEnabled: true,
      archivePageSize: 2,
      maxStoredEventsPerSource: 20,
    },
  });

  h.setEvents([
    {
      slug: 'old-1',
      title: 'Old Session 1',
      startsAt: '2026-01-10T10:00:00Z',
      endsAt: '2026-01-10T12:00:00Z',
    },
    {
      slug: 'old-2',
      title: 'Old Session 2',
      startsAt: '2026-01-11T10:00:00Z',
      endsAt: '2026-01-11T12:00:00Z',
    },
  ]);
  await h.refresh(true);

  h.advance(DAY_MS);
  h.putEvent({
    slug: 'mid-1',
    title: 'Mid Session 1',
    startsAt: '2026-05-10T10:00:00Z',
    endsAt: '2026-05-10T12:00:00Z',
  });
  h.putEvent({
    slug: 'mid-2',
    title: 'Mid Session 2',
    startsAt: '2026-05-11T10:00:00Z',
    endsAt: '2026-05-11T12:00:00Z',
  });
  await h.refresh(true);

  h.advance(DAY_MS);
  h.putEvent({
    slug: 'new-1',
    title: 'New Session 1',
    startsAt: '2026-09-10T10:00:00Z',
    endsAt: '2026-09-10T12:00:00Z',
  });
  await h.refresh(true);

  // Capture sealed archive 1 before the late cancellation.
  const initialBackfill = await backfillConsumer(h.app, h.feedUrl);
  const archive1Before = await h.app.request(h.archiveUrl(1));
  assert.equal(archive1Before.status, 200);
  const archive1EtagBefore = archive1Before.headers.get('etag');
  const archive1XmlBefore = await archive1Before.text();
  assert.match(archive1XmlBefore, /Old Session 1/);
  assert.doesNotMatch(archive1XmlBefore, /Cancelled: Old Session 1/);

  // Late cancellation of old-1 (already in sealed archive 1).
  h.advance(EVENT_TTL_MS + 60_000);
  h.putEvent({
    slug: 'old-1',
    title: 'Old Session 1',
    startsAt: '2026-01-10T10:00:00Z',
    endsAt: '2026-01-10T12:00:00Z',
    status: 'cancelled',
    description: 'Cancelled due to weather.',
  });
  await h.refresh(true);

  // Current feed surfaces the cancellation at the top.
  const currentResp = await h.app.request(h.feedUrl);
  const currentParsed = parseAtomFeed(await currentResp.text(), { feedUrl: h.feedUrl });
  assert.equal(currentParsed.entries[0]?.id, 'urn:test:event:old-1');
  assert.match(currentParsed.entries[0]?.title ?? '', /^Cancelled: Old Session 1/);
  assert.match(currentParsed.entries[0]?.summary ?? '', /^CANCELLED\./);

  // Sealed archive 1 remains byte-identical and returns 304 on its previous ETag.
  assert.ok(archive1EtagBefore);
  const archive1NotMod = await h.app.request(h.archiveUrl(1), {
    headers: { 'If-None-Match': archive1EtagBefore },
  });
  assert.equal(archive1NotMod.status, 304);
  const archive1After = await h.app.request(h.archiveUrl(1));
  assert.equal(await archive1After.text(), archive1XmlBefore);

  // Incremental consumer resolves cancelled status from current feed alone.
  const incremental = await pollIncrementalConsumer(h.app, initialBackfill.state);
  assert.equal(incremental.status, 200);
  assert.ok(incremental.fetchedUrls.every((url) => !url.includes('/archive/')));
  assert.equal(
    initialBackfill.state.documentsById.get('urn:test:event:old-1')?.status,
    'cancelled',
  );

  // Newly subscribing consumer backfilling current + archives also resolves cancelled status.
  const freshBackfill = await backfillConsumer(h.app, h.feedUrl);
  assert.equal(freshBackfill.state.documentsById.get('urn:test:event:old-1')?.status, 'cancelled');
});

test('5. tight maxFeedBytes trims current feed and archives overflow for backfill recovery', async () => {
  const h = makeHarness({
    start: '2026-06-01T12:00:00.000Z',
    retention: {
      maxEventsPerSource: 10,
      archiveEnabled: true,
      archivePageSize: 10,
      maxStoredEventsPerSource: 20,
      maxFeedBytes: 2200,
    },
  });

  const events: SyntheticEventSpec[] = [1, 2, 3, 4].map((index) => ({
    slug: `big-${index}`,
    title: `Verbose Community Workshop #${index}`,
    startsAt: `2026-06-0${index}T10:00:00Z`,
    endsAt: `2026-06-0${index}T12:00:00Z`,
    description: `Workshop ${index} details `.repeat(12),
  }));
  h.setEvents(events);
  const built = await h.refresh(true);
  assert.ok(Buffer.byteLength(built.xml, 'utf8') <= 2200);
  assert.ok(built.entries.length < 4, 'expected byte budget to trim oldest entries');
  assert.ok(built.warnings.some((warning) => /maxFeedBytes/.test(warning)));

  const backfill = await backfillConsumer(h.app, h.feedUrl);
  assert.ok(backfill.archiveMetas.length >= 1);
  assert.equal(backfill.state.entriesById.size, 4);
  for (const spec of events) {
    assert.ok(backfill.state.documentsById.has(`urn:test:event:${spec.slug}`));
  }
});

test('6. upstream disappearance and resolve failure retain last valid document without cancelling', async () => {
  const h = makeHarness({
    start: '2026-06-01T12:00:00.000Z',
    retention: {
      maxEventsPerSource: 2,
      archiveEnabled: true,
      archivePageSize: 2,
      maxStoredEventsPerSource: 20,
    },
  });

  h.setEvents([
    {
      slug: 'gone-1',
      title: 'Disappearing Event',
      startsAt: '2026-06-10T10:00:00Z',
      endsAt: '2026-06-10T12:00:00Z',
    },
    {
      slug: 'stay-1',
      title: 'Staying Event',
      startsAt: '2026-06-11T10:00:00Z',
      endsAt: '2026-06-11T12:00:00Z',
    },
  ]);
  await h.refresh(true);

  h.advance(EVENT_TTL_MS + 60_000);
  h.removeFromListing('gone-1');
  h.failUrl('gone-1');
  const refreshed = await h.refresh(true);
  assert.ok(refreshed.warnings.some((w) => w.includes('gone-1')));

  const backfill = await backfillConsumer(h.app, h.feedUrl);
  const doc = backfill.state.documentsById.get('urn:test:event:gone-1');
  assert.ok(doc, 'missing upstream event should remain retained');
  assert.equal(
    doc.status,
    'scheduled',
    'upstream disappearance must not rewrite status to cancelled',
  );
  assert.equal(backfill.state.entriesById.size, 2);
});

test('7. opt-in pastEventRetentionDays prunes old archives (404) while superseded identities stay 410', async () => {
  const h2 = makeHarness({
    start: '2026-01-01T12:00:00.000Z',
    retention: {
      maxEventsPerSource: 2,
      archiveEnabled: true,
      archivePageSize: 2,
      maxStoredEventsPerSource: 20,
      pastEventRetentionDays: 90,
    },
  });

  // Wave 1 (day 0): will become sealed archive 1.
  h2.setEvents([
    {
      slug: 'a1',
      title: 'Archive One A',
      startsAt: '2026-01-05T10:00:00Z',
      endsAt: '2026-01-05T12:00:00Z',
    },
    {
      slug: 'a2',
      title: 'Archive One B',
      startsAt: '2026-01-06T10:00:00Z',
      endsAt: '2026-01-06T12:00:00Z',
    },
  ]);
  await h2.refresh(true);

  // Wave 2 (day 40): a1 & a2 still within 90 days -> archived into archive 1.
  h2.advance(40 * DAY_MS);
  h2.putEvent({
    slug: 'b1',
    title: 'Archive Two A',
    startsAt: '2026-03-01T10:00:00Z',
    endsAt: '2026-03-01T12:00:00Z',
  });
  h2.putEvent({
    slug: 'b2',
    title: 'Archive Two B',
    startsAt: '2026-03-02T10:00:00Z',
    endsAt: '2026-03-02T12:00:00Z',
  });
  await h2.refresh(true);

  // Wave 3 (day 80): b1 & b2 overflow into archive 2; also test superseded identity on slug 'swap'.
  h2.advance(40 * DAY_MS);
  h2.putEvent({
    slug: 'c1',
    title: 'Current A',
    startsAt: '2026-06-01T10:00:00Z',
    endsAt: '2026-06-01T12:00:00Z',
  });
  h2.putEvent({
    slug: 'swap',
    id: 'urn:test:event:swap-v1',
    title: 'Swap V1',
    startsAt: '2026-06-02T10:00:00Z',
    endsAt: '2026-06-02T12:00:00Z',
  });
  await h2.refresh(true);

  const beforeExpiry = await backfillConsumer(h2.app, h2.feedUrl);
  const a1DocUrl = beforeExpiry.state.entriesById.get('urn:test:event:a1')?.documentUrl;
  const swapV1DocUrl = beforeExpiry.state.entriesById.get('urn:test:event:swap-v1')?.documentUrl;
  assert.ok(a1DocUrl && swapV1DocUrl);
  assert.equal((await h2.app.request(h2.archiveUrl(1))).status, 200);
  assert.equal((await h2.app.request(h2.archiveUrl(2))).status, 200);

  // Retire swap-v1 by giving the same URL a new Event ID.
  h2.advance(1 * DAY_MS);
  h2.putEvent({
    slug: 'swap',
    id: 'urn:test:event:swap-v2',
    title: 'Swap V2',
    startsAt: '2026-06-02T10:00:00Z',
    endsAt: '2026-06-02T12:00:00Z',
  });
  // Unlist a1 & a2 and advance past 90 days from their end + entryUpdatedAt (day 0 -> day 100).
  h2.removeFromListing('a1', 'a2');
  h2.advance(20 * DAY_MS);
  await h2.refresh(true);

  // Archive 1 was emptied by opt-in age pruning and returns 404 (not 410).
  const expiredArchiveResp = await h2.app.request(h2.archiveUrl(1));
  assert.equal(expiredArchiveResp.status, 404);
  const prunedDocResp = await h2.app.request(a1DocUrl);
  assert.equal(prunedDocResp.status, 404);

  // Superseded identity continues to return 410 Gone.
  const retiredDocResp = await h2.app.request(swapV1DocUrl);
  assert.equal(retiredDocResp.status, 410);

  // Remaining archive chain stays unbroken and readable.
  const afterExpiry = await backfillConsumer(h2.app, h2.feedUrl);
  assert.equal(afterExpiry.state.documentsById.has('urn:test:event:a1'), false);
  assert.equal(afterExpiry.state.documentsById.has('urn:test:event:a2'), false);
  assert.equal(afterExpiry.state.documentsById.has('urn:test:event:b1'), true);
  assert.equal(afterExpiry.state.documentsById.has('urn:test:event:swap-v2'), true);
  assert.equal(afterExpiry.archiveMetas.at(-1)?.meta.prevArchiveUrl, null);
});

test('8. archive-disabled default, native redirect, invalid paths, admin archiveCount, and OpenAPI', async () => {
  // Archive disabled (default).
  const disabled = makeHarness({
    retention: { maxEventsPerSource: 1, archiveEnabled: false },
  });
  disabled.setEvents([
    { slug: 'd1', title: 'D1', startsAt: '2026-12-10T10:00:00Z' },
    { slug: 'd2', title: 'D2', startsAt: '2026-12-11T10:00:00Z' },
  ]);
  await disabled.refresh(true);
  const feedResp = await disabled.app.request(disabled.feedUrl);
  assert.equal(feedResp.status, 200);
  const disabledMeta = parseRfc5005Meta(await feedResp.text());
  assert.equal(disabledMeta.prevArchiveUrl, null);
  assert.equal((await disabled.app.request(disabled.archiveUrl(1))).status, 404);

  // Website with native /events.atom still redirects 302 and returns 404 on archive route.
  const store = new BridgeStore(':memory:');
  const nativeSiteUrl = 'https://events.example.org/events';
  const nativeRef: SourceRef = matchSource(nativeSiteUrl);
  const nativeDiscoverer: Discoverer = {
    platform: 'website',
    match: () => nativeRef,
    async discover({ source }) {
      return {
        kind: 'external-feed',
        title: 'Native Feed Site',
        htmlUrl: source.sourceUrl,
        feedUrl: 'https://events.example.org/events.atom',
      };
    },
  };
  const nativeApp = createApp({
    store,
    publicBaseUrl: BASE,
    discoverers: [nativeDiscoverer],
    retention: { archiveEnabled: true, maxEventsPerSource: 2 },
  });
  await buildFeed(nativeSiteUrl, {
    store,
    publicBaseUrl: BASE,
    discoverers: [nativeDiscoverer],
    retention: { archiveEnabled: true, maxEventsPerSource: 2 },
  });
  const redirectResp = await nativeApp.request(`${BASE}/feeds/website/${nativeRef.sourceId}.atom`);
  assert.equal(redirectResp.status, 302);
  assert.equal(redirectResp.headers.get('location'), 'https://events.example.org/events.atom');
  const nativeArchiveResp = await nativeApp.request(
    `${BASE}/feeds/website/${nativeRef.sourceId}/archive/1.atom`,
  );
  assert.equal(nativeArchiveResp.status, 404);

  // Archive-enabled harness for invalid path checks, admin archiveCount, and OpenAPI.
  const enabled = makeHarness({
    start: '2026-01-01T12:00:00.000Z',
    apiKeys: ['admin-secret'],
    retention: { maxEventsPerSource: 2, archiveEnabled: true, archivePageSize: 2 },
  });
  enabled.setEvents([
    { slug: 'x1', title: 'X1', startsAt: '2026-01-10T10:00:00Z' },
    { slug: 'x2', title: 'X2', startsAt: '2026-01-11T10:00:00Z' },
    { slug: 'x3', title: 'X3', startsAt: '2026-01-12T10:00:00Z' },
  ]);
  await enabled.refresh(true);

  for (const invalidPath of [
    enabled.archivePath(0),
    `/feeds/luma/${enabled.sourceRef.sourceId}/archive/abc.atom`,
    `/feeds/luma/${enabled.sourceRef.sourceId}/archive/-1.atom`,
    `/feeds/luma/${enabled.sourceRef.sourceId}/archive/01.atom`,
    '/feeds/luma/unknown-source/archive/1.atom',
    '/feeds/notaplatform/abc/archive/1.atom',
  ]) {
    const resp = await enabled.app.request(`${BASE}${invalidPath}`);
    assert.equal(resp.status, 404, `expected 404 for ${invalidPath}`);
  }

  const adminSourcesResp = await enabled.app.request(`${BASE}/admin/sources`, {
    headers: { authorization: 'Bearer admin-secret' },
  });
  assert.equal(adminSourcesResp.status, 200);
  const adminSources = (await adminSourcesResp.json()) as {
    sources: Array<{ eventCount: number; archiveCount: number }>;
  };
  assert.equal(adminSources.sources[0]?.eventCount, 3);
  assert.equal(adminSources.sources[0]?.archiveCount, 1);

  const openApiResp = await enabled.app.request(`${BASE}/api/openapi.json`);
  assert.equal(openApiResp.status, 200);
  const openApi = (await openApiResp.json()) as {
    paths: Record<string, { get?: { responses?: Record<string, { description?: string }> } }>;
  };
  const archiveSpec = openApi.paths['/feeds/{platform}/{sourceId}/archive/{seq}.atom']?.get;
  assert.ok(archiveSpec, 'missing OpenAPI archive path');
  assert.ok(archiveSpec.responses?.['200']);
  assert.ok(archiveSpec.responses?.['304']);
  assert.ok(archiveSpec.responses?.['404']);
  assert.ok(archiveSpec.responses?.['429']);
  const event404 =
    openApi.paths['/events/{platform}/{key}.json']?.get?.responses?.['404']?.description ?? '';
  const event410 =
    openApi.paths['/events/{platform}/{key}.json']?.get?.responses?.['410']?.description ?? '';
  assert.match(event404, /retention|pruned/i);
  assert.match(event410, /retired|superseded/i);
});

test('9. partial archive prune advances Last-Modified, invalid legacy row is skipped, single oversized event stays archived, and tip revisions do not duplicate', async () => {
  // 9a. Partial prune advances Last-Modified so If-Modified-Since never returns stale 304.
  const partial = makeHarness({
    start: '2026-01-01T12:00:00.000Z',
    retention: {
      maxEventsPerSource: 1,
      archiveEnabled: true,
      archivePageSize: 2,
      maxStoredEventsPerSource: 20,
      pastEventRetentionDays: 90,
    },
  });
  partial.setEvents([
    { slug: 'p1', title: 'P1', startsAt: '2026-01-02T10:00:00Z', endsAt: '2026-01-02T12:00:00Z' },
  ]);
  await partial.refresh(true);
  partial.advance(50 * DAY_MS);
  partial.putEvent({
    slug: 'p2',
    title: 'P2',
    startsAt: '2026-02-25T10:00:00Z',
    endsAt: '2026-02-25T12:00:00Z',
  });
  await partial.refresh(true);
  partial.advance(1 * DAY_MS);
  partial.putEvent({
    slug: 'p3',
    title: 'P3',
    startsAt: '2026-03-01T10:00:00Z',
    endsAt: '2026-03-01T12:00:00Z',
  });
  await partial.refresh(true);

  const a1Before = await partial.app.request(partial.archiveUrl(1));
  assert.equal(a1Before.status, 200);
  const a1LastModBefore = a1Before.headers.get('last-modified');
  const a1EtagBefore = a1Before.headers.get('etag');
  assert.ok(a1LastModBefore && a1EtagBefore);

  // Drop p1 (past > 90 days) while keeping p2 (still < 90 days) in archive 1.
  partial.removeFromListing('p1');
  partial.advance(50 * DAY_MS);
  await partial.refresh(true);

  const a1AfterIms = await partial.app.request(partial.archiveUrl(1), {
    headers: { 'If-Modified-Since': a1LastModBefore },
  });
  assert.equal(a1AfterIms.status, 200, 'If-Modified-Since must not return stale 304 after prune');
  assert.notEqual(a1AfterIms.headers.get('etag'), a1EtagBefore);
  const a1Parsed = parseAtomFeed(await a1AfterIms.text(), { feedUrl: partial.archiveUrl(1) });
  assert.deepEqual(
    a1Parsed.entries.map((entry) => entry.id),
    ['urn:test:event:p2'],
  );

  // 9b. A malformed legacy document row in feed_archive_entries is skipped instead of returning 500.
  const storedEvents = partial.store.getEventsForSource('luma', partial.sourceRef.sourceId);
  const p3Row = storedEvents.find((row) => row.identity === 'urn:test:event:p3');
  assert.ok(p3Row);
  partial.store.syncSourceArchives('luma', partial.sourceRef.sourceId, {
    upsertEntries: [
      {
        archiveSeq: 1,
        eventKey: p3Row.key,
        eventId: p3Row.identity,
        entryUpdatedAt: p3Row.entryUpdatedAt,
        publishedAt: p3Row.publishedAt,
        documentJson: JSON.stringify({
          id: p3Row.identity,
          url: 'https://luma.com/events/p3',
          title: 'Invalid Legacy Event Missing Fields',
        }),
        provenanceJson: null,
        archivedAt: partial.now().toISOString(),
      },
    ],
    nowIso: partial.now().toISOString(),
  });
  const a1WithLegacy = await partial.app.request(partial.archiveUrl(1));
  assert.equal(a1WithLegacy.status, 200);
  const legacyParsed = parseAtomFeed(await a1WithLegacy.text(), {
    feedUrl: partial.archiveUrl(1),
  });
  assert.deepEqual(legacyParsed.issues, []);
  assert.deepEqual(
    legacyParsed.entries.map((entry) => entry.id),
    ['urn:test:event:p2'],
  );

  // 9c. A single event larger than maxFeedBytes stays on its own archive page rather than vanishing.
  const huge = makeHarness({
    start: '2026-06-01T12:00:00.000Z',
    retention: {
      maxEventsPerSource: 5,
      archiveEnabled: true,
      archivePageSize: 5,
      maxFeedBytes: 1100,
    },
  });
  huge.setEvents([
    {
      slug: 'oversized-single',
      title: 'Oversized Single Event',
      startsAt: '2026-06-15T10:00:00Z',
      endsAt: '2026-06-15T12:00:00Z',
      description: 'Very long description '.repeat(60),
    },
  ]);
  const hugeBuilt = await huge.refresh(true);
  assert.equal(hugeBuilt.entries.length, 0);
  assert.ok(hugeBuilt.warnings.some((warning) => /maxFeedBytes/.test(warning)));
  const hugeBackfill = await backfillConsumer(huge.app, huge.feedUrl);
  assert.equal(hugeBackfill.archiveMetas.length, 1);
  assert.ok(hugeBackfill.state.documentsById.has('urn:test:event:oversized-single'));

  // 9d. Revising an event that re-overflows into an open tip archive updates it in place (no duplicate Event IDs).
  const tipRev = makeHarness({
    start: '2026-01-01T12:00:00.000Z',
    retention: {
      maxEventsPerSource: 1,
      archiveEnabled: true,
      archivePageSize: 3,
      maxStoredEventsPerSource: 20,
    },
  });
  tipRev.setEvents([
    { slug: 'r1', title: 'R1 V1', startsAt: '2026-01-10T10:00:00Z' },
    { slug: 'r2', title: 'R2', startsAt: '2026-01-11T10:00:00Z' },
  ]);
  await tipRev.refresh(true);
  tipRev.advance(EVENT_TTL_MS + 60_000);
  tipRev.putEvent({
    slug: 'r1',
    title: 'R1 V2',
    startsAt: '2026-01-10T10:00:00Z',
    description: 'Updated details',
  });
  await tipRev.refresh(true);
  tipRev.advance(EVENT_TTL_MS + 60_000);
  tipRev.putEvent({
    slug: 'r3',
    title: 'R3',
    startsAt: '2026-01-12T10:00:00Z',
  });
  await tipRev.refresh(true);

  const tipResp = await tipRev.app.request(tipRev.archiveUrl(1));
  assert.equal(tipResp.status, 200);
  const tipParsed = parseAtomFeed(await tipResp.text(), { feedUrl: tipRev.archiveUrl(1) });
  assert.deepEqual(tipParsed.issues, []);
  const r1Entries = tipParsed.entries.filter((entry) => entry.id === 'urn:test:event:r1');
  assert.equal(r1Entries.length, 1, 'open tip archive must not contain duplicate Event IDs');
  assert.equal(r1Entries[0]?.title, 'R1 V2');
});
