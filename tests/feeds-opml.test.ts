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

function createStore(): BridgeStore {
  return new BridgeStore(':memory:');
}

test('listPublicFeeds excludes sources delegating to a native external feed', () => {
  const store = createStore();
  try {
    const convertedRef = matchSource('https://example.org/calendar.ics');
    const nativeRef = matchSource('https://webdavao.org');
    const whitespaceRef = matchSource('https://example.org/whitespace.ics');

    store.ensureSource(convertedRef, START);
    store.updateSource(convertedRef.platform, convertedRef.sourceId, {
      title: 'Converted Calendar',
      htmlUrl: 'https://example.org/calendar',
      externalFeedUrl: null,
      updatedAt: START,
    });

    store.ensureSource(nativeRef, START);
    store.updateSource(nativeRef.platform, nativeRef.sourceId, {
      title: 'WebDavao',
      htmlUrl: 'https://webdavao.org/',
      externalFeedUrl: 'https://webdavao.org/events.atom',
      updatedAt: START,
    });

    store.ensureSource(whitespaceRef, START);
    store.updateSource(whitespaceRef.platform, whitespaceRef.sourceId, {
      title: 'Whitespace Feed',
      htmlUrl: null,
      externalFeedUrl: '   \t  ',
      updatedAt: START,
    });

    const feeds = listPublicFeeds(store, BASE);
    assert.deepEqual(
      feeds.map((feed) => feed.sourceUrl),
      ['https://example.org/calendar.ics', 'https://example.org/whitespace.ics'],
    );
    assert.ok(feeds.every((feed) => !feed.feedUrl.includes(nativeRef.sourceId)));

    const xml = renderFeedsOpml(feeds);
    const $ = cheerio.load(xml, { xmlMode: true });
    const outlines = $('opml > body > outline').toArray();
    assert.equal(outlines.length, 2);
    assert.equal(
      $(outlines[0]).attr('xmlUrl'),
      `${BASE}/feeds/${convertedRef.platform}/${convertedRef.sourceId}.atom`,
    );
    assert.equal($(outlines[0]).attr('htmlUrl'), 'https://example.org/calendar');
    assert.equal(
      $(outlines[1]).attr('xmlUrl'),
      `${BASE}/feeds/${whitespaceRef.platform}/${whitespaceRef.sourceId}.atom`,
    );
    assert.equal($(outlines[1]).attr('htmlUrl'), undefined);
    assert.equal(xml.includes(nativeRef.sourceId), false);
    assert.equal(xml.includes('webdavao.org/events.atom'), false);
  } finally {
    store.close();
  }
});

test('a source reappears in listPublicFeeds and OPML when its externalFeedUrl is cleared', () => {
  const store = createStore();
  try {
    const ref = matchSource('https://webdavao.org');
    store.ensureSource(ref, START);
    store.updateSource(ref.platform, ref.sourceId, {
      title: 'WebDavao',
      htmlUrl: 'https://webdavao.org/',
      externalFeedUrl: 'https://webdavao.org/events.atom',
      updatedAt: START,
    });

    assert.equal(listPublicFeeds(store, BASE).length, 0);
    assert.equal(
      cheerio.load(renderFeedsOpml(listPublicFeeds(store, BASE)), { xmlMode: true })('outline')
        .length,
      0,
    );

    store.updateSource(ref.platform, ref.sourceId, {
      externalFeedUrl: null,
      updatedAt: '2026-11-03T13:00:00.000Z',
    });

    const feeds = listPublicFeeds(store, BASE);
    assert.equal(feeds.length, 1);
    assert.equal(feeds[0]?.feedUrl, `${BASE}/feeds/${ref.platform}/${ref.sourceId}.atom`);
    assert.equal(feeds[0]?.role, 'converter');
    assert.equal(feeds[0]?.unofficial, true);

    const $ = cheerio.load(renderFeedsOpml(feeds), { xmlMode: true });
    assert.equal($('opml > body > outline').length, 1);
    assert.equal($('opml > body > outline').attr('xmlUrl'), feeds[0]?.feedUrl);
  } finally {
    store.close();
  }
});

test('listPublicFeeds sorts deterministically and renderFeedsOpml escapes XML and handles empty lists', () => {
  const store = createStore();
  try {
    const emptyXml = renderFeedsOpml([], 'Feeds & <More> "OPML"');
    const emptyDoc = cheerio.load(emptyXml, { xmlMode: true });
    assert.equal(emptyDoc('opml > head > title').text(), 'Feeds & <More> "OPML"');
    assert.equal(emptyDoc('opml > body > outline').length, 0);

    const zebraRef = matchSource('https://example.org/zebra.ics');
    const alphaWebsiteRef = matchSource('https://alpha.example.org/events');
    const alphaIcsRef = matchSource('https://example.org/alpha.ics');

    store.ensureSource(zebraRef, START);
    store.updateSource(zebraRef.platform, zebraRef.sourceId, {
      title: 'Zebra & Friends',
      htmlUrl: null,
      updatedAt: '2026-11-03T12:03:00.000Z',
    });

    store.ensureSource(alphaWebsiteRef, START);
    store.updateSource(alphaWebsiteRef.platform, alphaWebsiteRef.sourceId, {
      title: 'Alpha <Events> "2026"',
      htmlUrl: 'https://alpha.example.org/events?a=1&b=2',
      updatedAt: '2026-11-03T12:01:00.000Z',
    });

    store.ensureSource(alphaIcsRef, START);
    store.updateSource(alphaIcsRef.platform, alphaIcsRef.sourceId, {
      title: 'Alpha <Events> "2026"',
      htmlUrl: 'javascript:alert(1)',
      updatedAt: '2026-11-03T12:02:00.000Z',
    });

    const feeds = listPublicFeeds(store, BASE);
    assert.deepEqual(
      feeds.map((feed) => feed.id),
      [
        `${alphaIcsRef.platform}/${alphaIcsRef.sourceId}`,
        `${alphaWebsiteRef.platform}/${alphaWebsiteRef.sourceId}`,
        `${zebraRef.platform}/${zebraRef.sourceId}`,
      ],
    );

    const xml = renderFeedsOpml(feeds);
    assert.match(xml, /Alpha &lt;Events&gt; &quot;2026&quot;/);
    assert.match(xml, /Zebra &amp; Friends/);
    assert.match(xml, /htmlUrl="https:\/\/alpha\.example\.org\/events\?a=1&amp;b=2"/);

    const $ = cheerio.load(xml, { xmlMode: true });
    const outlines = $('opml > body > outline').toArray();
    assert.equal(outlines.length, 3);
    assert.equal($(outlines[0]).attr('text'), 'Alpha <Events> "2026"');
    assert.equal($(outlines[0]).attr('htmlUrl'), undefined);
    assert.equal($(outlines[1]).attr('htmlUrl'), 'https://alpha.example.org/events?a=1&b=2');
    assert.equal($(outlines[2]).attr('text'), 'Zebra & Friends');
    assert.equal($(outlines[2]).attr('htmlUrl'), undefined);
  } finally {
    store.close();
  }
});

test('previewing and redirecting a native /events.atom site excludes its redirect URL from /feeds.opml and /api/feeds', async () => {
  const store = createStore();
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

    // Preview both the native feed site and the converted ICS source.
    const nativePreview = await app.request(
      `${BASE}/?url=${encodeURIComponent('https://events.example.org/events')}`,
    );
    assert.equal(nativePreview.status, 200);
    const nativeHtml = await nativePreview.text();
    assert.match(nativeHtml, /Use theirs instead/);
    assert.match(nativeHtml, /https:\/\/events\.example\.org\/events\.atom/);

    const convertedPreview = await app.request(
      `${BASE}/?url=${encodeURIComponent('https://example.org/calendar.ics')}`,
    );
    assert.equal(convertedPreview.status, 200);

    // /feed/<encoded> -> 301 -> /feeds/website/<id>.atom -> 302 -> native feed still works.
    const shortRedirect = await app.request(
      `${BASE}/feed/${encodeURIComponent('https://events.example.org/events')}`,
    );
    assert.equal(shortRedirect.status, 301);
    const canonicalFeedUrl = `${BASE}/feeds/${nativeRef.platform}/${nativeRef.sourceId}.atom`;
    assert.equal(shortRedirect.headers.get('location'), canonicalFeedUrl);

    const nativeRedirect = await app.request(canonicalFeedUrl);
    assert.equal(nativeRedirect.status, 302);
    assert.equal(nativeRedirect.headers.get('location'), 'https://events.example.org/events.atom');

    // /admin/sources still exposes the native-feed source with externalFeedUrl.
    const adminRes = await app.request(`${BASE}/admin/sources`);
    assert.equal(adminRes.status, 200);
    const adminBody = (await adminRes.json()) as {
      sources: Array<{ sourceId: string; externalFeedUrl: string | null }>;
    };
    const nativeAdminSource = adminBody.sources.find((s) => s.sourceId === nativeRef.sourceId);
    assert.ok(nativeAdminSource);
    assert.equal(nativeAdminSource.externalFeedUrl, 'https://events.example.org/events.atom');

    // /api/feeds lists only the converted source.
    const apiRes = await app.request(`${BASE}/api/feeds`);
    assert.equal(apiRes.status, 200);
    const apiBody = (await apiRes.json()) as {
      count: number;
      feeds: Array<{ id: string; feedUrl: string }>;
    };
    assert.equal(apiBody.count, 1);
    assert.equal(apiBody.feeds[0]?.id, `${convertedRef.platform}/${convertedRef.sourceId}`);
    assert.equal(
      apiBody.feeds[0]?.feedUrl,
      `${BASE}/feeds/${convertedRef.platform}/${convertedRef.sourceId}.atom`,
    );

    // /feeds.opml contains only the converted source and omits the native redirect URL.
    const opmlRes = await app.request(`${BASE}/feeds.opml`);
    assert.equal(opmlRes.status, 200);
    const xml = await opmlRes.text();
    const $ = cheerio.load(xml, { xmlMode: true });
    const outlines = $('opml > body > outline').toArray();
    assert.equal(outlines.length, 1);
    assert.equal(
      $(outlines[0]).attr('xmlUrl'),
      `${BASE}/feeds/${convertedRef.platform}/${convertedRef.sourceId}.atom`,
    );
    assert.equal(xml.includes(nativeRef.sourceId), false);
    assert.equal(xml.includes('events.example.org/events.atom'), false);
  } finally {
    store.close();
  }
});
