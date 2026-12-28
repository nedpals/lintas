import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import * as cheerio from 'cheerio';
import { createApp } from '../src/api/app.js';
import { matchSource } from '../src/discover/index.js';
import type { DiscoverFetch } from '../src/discover/types.js';
import { listPublicFeeds, renderFeedsOpml } from '../src/feeds-api.js';
import { BridgeStore } from '../src/store.js';

const fixturesDir = path.resolve(import.meta.dirname, 'fixtures');
const fixture = (name: string) => fs.readFileSync(path.join(fixturesDir, name), 'utf-8');
const BASE = 'https://lintas.example';
const START = '2026-11-03T12:00:00.000Z';

const SAMPLE_ICS = [
  'BEGIN:VCALENDAR',
  'VERSION:2.0',
  'PRODID:-//Test//OPML//EN',
  'X-WR-CALNAME:Converted Meetup Calendar',
  'BEGIN:VEVENT',
  'UID:opml-1@example.org',
  'DTSTAMP:20261103T120000Z',
  'DTSTART:20261215T100000Z',
  'DTEND:20261215T120000Z',
  'SUMMARY:Converted Event',
  'LOCATION:Hall A, Davao City, PH',
  'ORGANIZER;CN=Community:mailto:org@example.org',
  'URL:https://example.org/events/opml-1',
  'END:VEVENT',
  'END:VCALENDAR',
].join('\r\n');

test('listPublicFeeds skips sources with a non-empty externalFeedUrl and restores them when cleared', () => {
  const store = new BridgeStore(':memory:');
  try {
    const converted = matchSource('https://example.org/calendar.ics');
    const native = matchSource('https://webdavao.org');
    const whitespace = matchSource('https://example.org/whitespace.ics');

    for (const [ref, title, externalFeedUrl] of [
      [converted, 'Converted Calendar', null],
      [native, 'WebDavao', 'https://webdavao.org/events.atom'],
      [whitespace, 'Whitespace Feed', '  \t '],
    ] as const) {
      store.ensureSource(ref, START);
      store.updateSource(ref.platform, ref.sourceId, { title, externalFeedUrl, updatedAt: START });
    }

    const feeds = listPublicFeeds(store, BASE);
    assert.deepEqual(
      feeds.map((f) => f.sourceUrl),
      ['https://example.org/calendar.ics', 'https://example.org/whitespace.ics'],
    );
    assert.equal(renderFeedsOpml(feeds).includes(native.sourceId), false);

    store.updateSource(native.platform, native.sourceId, {
      externalFeedUrl: null,
      updatedAt: '2026-11-03T13:00:00.000Z',
    });
    assert.ok(listPublicFeeds(store, BASE).some((f) => f.sourceId === native.sourceId));
  } finally {
    store.close();
  }
});

test('previewing a native /events.atom site preserves redirects while excluding it from /feeds.opml and /api/feeds', async () => {
  const store = new BridgeStore(':memory:');
  try {
    const routes = new Map<string, { body: string; contentType?: string }>([
      ['https://events.example.org/events', { body: fixture('website-external-feed.html') }],
      [
        'https://example.org/calendar.ics',
        { body: SAMPLE_ICS, contentType: 'text/calendar; charset=utf-8' },
      ],
    ]);
    const fetchPage: DiscoverFetch = async (url) => {
      const route = routes.get(url);
      if (!route) throw new Error(`No fixture route for ${url}`);
      return {
        html: route.body,
        finalUrl: url,
        contentType: route.contentType ?? 'text/html; charset=utf-8',
      };
    };

    const app = createApp({
      store,
      publicBaseUrl: BASE,
      now: () => new Date(START),
      fetchPage,
      cacheOptions: { ttlMs: 60_000 },
    });

    const nativeRef = matchSource('https://events.example.org/events');
    const convertedRef = matchSource('https://example.org/calendar.ics');

    const preview = await app.request(
      `${BASE}/?url=${encodeURIComponent('https://events.example.org/events')}`,
    );
    assert.equal(preview.status, 200);
    assert.match(await preview.text(), /Use theirs instead/);
    assert.equal(
      (await app.request(`${BASE}/?url=${encodeURIComponent('https://example.org/calendar.ics')}`))
        .status,
      200,
    );

    const shortRedirect = await app.request(
      `${BASE}/feed/${encodeURIComponent('https://events.example.org/events')}`,
    );
    assert.equal(shortRedirect.status, 301);
    const nativeRedirect = await app.request(shortRedirect.headers.get('location')!);
    assert.equal(nativeRedirect.status, 302);
    assert.equal(nativeRedirect.headers.get('location'), 'https://events.example.org/events.atom');

    const admin = (await (await app.request(`${BASE}/admin/sources`)).json()) as {
      sources: Array<{ sourceId: string; externalFeedUrl: string | null }>;
    };
    assert.equal(
      admin.sources.find((s) => s.sourceId === nativeRef.sourceId)?.externalFeedUrl,
      'https://events.example.org/events.atom',
    );

    const api = (await (await app.request(`${BASE}/api/feeds`)).json()) as {
      count: number;
      feeds: Array<{ id: string }>;
    };
    assert.deepEqual(
      api.feeds.map((f) => f.id),
      [`${convertedRef.platform}/${convertedRef.sourceId}`],
    );

    const xml = await (await app.request(`${BASE}/feeds.opml`)).text();
    const outlines = cheerio.load(xml, { xmlMode: true })('opml > body > outline').toArray();
    assert.equal(outlines.length, 1);
    assert.equal(xml.includes(nativeRef.sourceId), false);
  } finally {
    store.close();
  }
});
