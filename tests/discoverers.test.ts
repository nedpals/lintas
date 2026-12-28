import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  bevyDiscoverer,
  DEFAULT_DISCOVERERS,
  facebookDiscoverer,
  icsDiscoverer,
  lumaDiscoverer,
  matchListingUrl,
  matchSource,
  meetupDiscoverer,
  platformFromString,
  websiteDiscoverer,
} from '../src/discover/index.js';
import { createDiscoverFetch } from '../src/discover/fetch.js';
import { parseCalendarFeed, stripVolatileIcsLines } from '../src/discover/ical.js';
import { icsEventId } from '../src/identity.js';
import type { DiscoverContext, Discoverer, SourceRef } from '../src/discover/types.js';
import { BridgeError } from '../src/errors.js';

const fixturesDir = path.resolve(import.meta.dirname, 'fixtures');
const fixture = (name: string) => fs.readFileSync(path.join(fixturesDir, name), 'utf-8');

const now = () => new Date('2026-11-03T12:00:00Z');

function contextFor(
  source: SourceRef,
  body: string,
  options: { finalUrl?: string; contentType?: string; requests?: string[] } = {},
): DiscoverContext {
  return {
    source,
    now,
    fetchPage: async (url) => {
      options.requests?.push(url);
      return {
        html: body,
        finalUrl: options.finalUrl ?? source.sourceUrl,
        contentType: options.contentType ?? 'text/html; charset=utf-8',
      };
    },
  };
}

async function expectBridgeError(
  promise: Promise<unknown>,
  code: string,
  status?: number,
): Promise<BridgeError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof BridgeError, `expected BridgeError, got ${String(error)}`);
    assert.equal(error.code, code);
    if (status !== undefined) assert.equal(error.status, status);
    return error;
  }
  assert.fail('expected a BridgeError');
}

test('source matching picks the platform adapter and builds stable source ids', () => {
  const luma = matchSource('https://lu.ma/citytech/');
  assert.equal(luma.platform, 'luma');
  assert.equal(luma.sourceUrl, 'https://luma.com/citytech');
  assert.equal(matchSource('https://lu.ma/citytech').sourceId, luma.sourceId);

  const bevy = matchSource('https://gdg.community.dev/gdg-davao/');
  assert.equal(bevy.platform, 'bevy');
  assert.equal(bevy.sourceUrl, 'https://gdg.community.dev/gdg-davao');

  const facebook = matchSource('https://web.facebook.com/GDGDavao/events/');
  assert.equal(facebook.platform, 'facebook');
  assert.equal(facebook.sourceUrl, 'https://www.facebook.com/GDGDavao/events');

  const lumaUser = matchSource('https://lu.ma/user/webdavao/');
  assert.equal(lumaUser.platform, 'luma');
  assert.equal(lumaUser.sourceUrl, 'https://luma.com/user/webdavao');

  const profile = matchSource('https://www.facebook.com/profile.php?id=1000123&sk=events');
  assert.equal(profile.platform, 'facebook');

  const ics = matchSource('https://example.org/calendar/events.ics');
  assert.equal(ics.platform, 'ics');

  const website = matchSource('https://events.example.org/events');
  assert.equal(website.platform, 'website');

  assert.equal(platformFromString('luma'), 'luma');
  assert.equal(platformFromString('unknown'), null);
  assert.equal(platformFromString('toString'), null);
});

test('source matching rejects unsupported Luma and Facebook shapes', () => {
  assert.equal(matchListingUrl(new URL('https://lu.ma/e/abc'))?.platform, 'luma');
  assert.equal(
    matchListingUrl(new URL('https://www.facebook.com/events/123456789/'))?.platform,
    'website',
  );
  assert.equal(
    matchListingUrl(new URL('https://www.facebook.com/groups/demo/events'))?.platform,
    'website',
  );
  assert.equal(matchListingUrl(new URL('https://ace.atlassian.com/'))?.platform, 'website');

  assert.throws(
    () => matchSource('http://lu.ma/citytech'),
    (error: unknown) => error instanceof BridgeError && error.status === 400,
  );
  assert.throws(
    () => matchSource('https://user:pass@lu.ma/citytech'),
    (error: unknown) => error instanceof BridgeError && error.status === 400,
  );
  assert.throws(
    () => matchSource('https://127.0.0.1/events'),
    (error: unknown) => error instanceof BridgeError && error.status === 422,
  );
});

test('Luma calendar discovery reads featured items and paginates with the public API', async () => {
  const source = matchSource('https://lu.ma/citytech');
  const requests: string[] = [];
  const withPagination = fixture('luma-multi-event.html').replace(
    '"featured_items": [',
    '"upcoming": {"entries": [], "has_more": true, "next_cursor": "cursor-2"}, "featured_items": [',
  );
  const context: DiscoverContext = {
    source,
    now,
    fetchPage: async (url) => {
      requests.push(url);
      if (url.startsWith('https://api2.luma.com/')) {
        return {
          html: JSON.stringify({
            entries: [
              {
                event: {
                  api_id: 'evt-multi-03',
                  url: 'citytech-pagination',
                  name: 'Pagination Party',
                  start_at: '2026-12-15T10:00:00.000Z',
                },
              },
            ],
            has_more: false,
            next_cursor: null,
          }),
          finalUrl: url,
          contentType: 'application/json',
        };
      }
      return { html: withPagination, finalUrl: source.sourceUrl, contentType: 'text/html' };
    },
  };

  const result = await lumaDiscoverer.discover(context);
  assert.equal(result.kind, 'events');
  if (result.kind !== 'events') return;
  assert.equal(result.title, 'City Tech Community');
  assert.equal(result.htmlUrl, 'https://luma.com/citytech');
  assert.deepEqual(
    result.items.map((item) => (item.kind === 'url' ? item.url : item.identity)),
    [
      'https://luma.com/citytech-intro',
      'https://luma.com/citytech-advanced',
      'https://luma.com/citytech-pagination',
    ],
  );
  assert.equal(requests.filter((url) => url.startsWith('https://api2.luma.com/')).length, 1);
  const firstFingerprint = result.items[0]?.fingerprint;
  const again = await lumaDiscoverer.discover(context);
  assert.equal(again.kind === 'events' ? again.items[0]?.fingerprint : null, firstFingerprint);
});

test('Luma user profile discovery reads future and past hosted events', async () => {
  const source = matchSource('https://lu.ma/user/webdavao');
  const requests: string[] = [];
  const result = await lumaDiscoverer.discover({
    source,
    now,
    fetchPage: async (url) => {
      requests.push(url);
      if (url.startsWith('https://api2.luma.com/user/profile/events-hosting')) {
        const period = new URL(url).searchParams.get('period');
        return {
          html: JSON.stringify({
            entries:
              period === 'past'
                ? [
                    {
                      event: {
                        api_id: 'evt-webdavao-01',
                        url: 'webdavao-september-meetup',
                        name: 'WebDavao September Meetup',
                        start_at: '2026-09-19T04:00:00.000Z',
                        end_at: '2026-09-19T11:00:00.000Z',
                        timezone: 'Asia/Manila',
                        location_type: 'offline',
                      },
                    },
                  ]
                : [],
            has_more: false,
          }),
          finalUrl: url,
          contentType: 'application/json',
        };
      }
      return {
        html: fixture('luma-user-webdavao.html'),
        finalUrl: source.sourceUrl,
        contentType: 'text/html',
      };
    },
  });
  assert.equal(result.kind, 'events');
  if (result.kind !== 'events') return;
  assert.equal(result.title, 'WebDavao');
  assert.equal(result.htmlUrl, 'https://luma.com/user/webdavao');
  assert.deepEqual(
    result.items.map((item) => (item.kind === 'url' ? item.url : item.identity)),
    ['https://luma.com/webdavao-september-meetup'],
  );
  assert.equal(
    requests.some(
      (url) =>
        url.startsWith('https://api2.luma.com/user/profile/events-hosting') &&
        new URL(url).searchParams.get('user_api_id') === 'usr-webdavao-test' &&
        new URL(url).searchParams.get('period') === 'future',
    ),
    true,
  );
  assert.equal(
    requests.some((url) => new URL(url).searchParams.get('period') === 'past'),
    true,
  );
});

test('Luma discovery rejects a single event page', async () => {
  const source = matchSource('https://luma.com/ts-tech-meetup-2026');
  const context = contextFor(source, fixture('luma-realistic-offline.html'));
  await expectBridgeError(lumaDiscoverer.discover(context), 'ERR_NOT_A_LISTING', 422);
});

test('Luma discovery reports missing hydration as a discovery failure', async () => {
  const source = matchSource('https://luma.com/citytech');
  const context = contextFor(source, '<html><head><title>Luma</title></head><body></body></html>');
  await expectBridgeError(lumaDiscoverer.discover(context), 'ERR_DISCOVERY_FAILED', 502);
});

test('Bevy chapter discovery reads upcoming and past events and deduplicates', async () => {
  const source = matchSource('https://gdg.community.dev/gdg-davao/');
  const result = await bevyDiscoverer.discover(contextFor(source, fixture('bevy-chapter.html')));
  assert.equal(result.kind, 'events');
  if (result.kind !== 'events') return;
  assert.equal(result.title, 'GDG Davao');
  assert.equal(result.htmlUrl, 'https://gdg.community.dev/gdg-davao/');
  assert.equal(result.items.length, 3);
  assert.ok(
    result.items.every(
      (item) =>
        item.kind === 'url' && item.url.startsWith('https://gdg.community.dev/events/details/'),
    ),
  );
  assert.equal(new Set(result.items.map((item) => item.fingerprint)).size, 3);
});

test('Bevy discovery rejects non-chapter pages', async () => {
  const source = matchSource('https://gdg.community.dev/gdg-davao');
  await expectBridgeError(
    bevyDiscoverer.discover(contextFor(source, '<html><title>Nope</title></html>')),
    'ERR_NOT_A_LISTING',
    422,
  );
});

test('Facebook Page events tab discovery extracts anchors and escaped JSON links', async () => {
  const source = matchSource('https://www.facebook.com/GDGDavao/events');
  const result = await facebookDiscoverer.discover(
    contextFor(source, fixture('facebook-events-tab.html')),
  );
  assert.equal(result.kind, 'events');
  if (result.kind !== 'events') return;
  assert.equal(result.title, 'GDG Davao - Events');
  assert.deepEqual(result.items.map((item) => (item.kind === 'url' ? item.url : '')).sort(), [
    'https://www.facebook.com/events/1234567890123456/',
    'https://www.facebook.com/events/2234567890123456/',
    'https://www.facebook.com/events/3234567890123456/',
  ]);
});

test('Facebook discovery reports login walls without failing open', async () => {
  const source = matchSource('https://www.facebook.com/GDGDavao/events');
  const error = await expectBridgeError(
    facebookDiscoverer.discover(contextFor(source, fixture('facebook-blocked.html'))),
    'ERR_DISCOVERY_FAILED',
    502,
  );
  assert.match(error.message, /login wall or error page/i);
});

test('ICS discovery turns each VEVENT into an inline document with source-scoped UID identity', async () => {
  const source = matchSource('https://example.org/calendar/events.ics');
  const result = await icsDiscoverer.discover(
    contextFor(source, fixture('ics-bridge-multi.ics'), { contentType: 'text/calendar' }),
  );
  assert.equal(result.kind, 'events');
  if (result.kind !== 'events') return;
  assert.equal(result.title, 'Example Community Calendar');
  assert.equal(result.htmlUrl, null);
  // Two valid events; the missing-fields entry and the recurring entry are skipped.
  assert.equal(result.items.length, 2);
  assert.equal(result.warnings?.length, 2);

  const first = result.items[0];
  const second = result.items[1];
  assert.ok(first?.kind === 'document' && second?.kind === 'document');
  assert.equal(
    first.identity,
    icsEventId(source.sourceUrl, 'evt-2026-community-meetup@example.org'),
  );
  assert.equal(
    second.identity,
    icsEventId(source.sourceUrl, 'urn:uuid:5f0d1c5e-0e0a-4f6a-9a2b-3f6f1d2a7b10'),
  );
  assert.equal(first.document.id, first.identity);
  assert.equal(first.document.status, 'scheduled');
  assert.equal(second.document.status, 'cancelled');
  assert.equal(
    first.document.publisher && (first.document.publisher as { name: string }).name,
    'lintas',
  );

  const otherSource = matchSource('https://other.example.org/calendar/events.ics');
  assert.notEqual(
    icsEventId(otherSource.sourceUrl, 'evt-2026-community-meetup@example.org'),
    first.identity,
  );
});

test('ICS discovery rejects non-calendar responses', async () => {
  const source = matchSource('https://example.org/calendar/events.ics');
  await expectBridgeError(
    icsDiscoverer.discover(
      contextFor(source, '<html>Not a calendar</html>', { contentType: 'text/html' }),
    ),
    'ERR_DISCOVERY_FAILED',
    502,
  );
});

test('ICS discovery rejects malformed calendar documents', async () => {
  const source = matchSource('https://example.org/calendar/events.ics');
  await expectBridgeError(
    icsDiscoverer.discover(
      contextFor(source, 'BEGIN:VCALENDAR\nBEGIN:VEVENT\n', { contentType: 'text/calendar' }),
    ),
    'ERR_DISCOVERY_FAILED',
    502,
  );
});

test('website discovery collects schema.org events and event links', async () => {
  const source = matchSource('https://events.example.org/events');
  const result = await websiteDiscoverer.discover(
    contextFor(source, fixture('website-event-links.html'), {
      finalUrl: 'https://events.example.org/events',
    }),
  );
  assert.equal(result.kind, 'events');
  if (result.kind !== 'events') return;
  assert.equal(result.title, 'Example Community Events');
  assert.deepEqual(result.items.map((item) => (item.kind === 'url' ? item.url : '')).sort(), [
    'https://events.example.org/events/autumn-meetup',
    'https://events.example.org/events/build-night',
    'https://gdg.community.dev/events/details/example-bevy-event/',
    'https://lu.ma/luma-event',
    'https://www.facebook.com/events/1234567890123456/',
  ]);
});

test('website discovery notices an existing publisher /events.atom feed', async () => {
  const source = matchSource('https://events.example.org/events');
  const result = await websiteDiscoverer.discover(
    contextFor(source, fixture('website-external-feed.html'), {
      finalUrl: 'https://events.example.org/events',
    }),
  );
  assert.equal(result.kind, 'external-feed');
  if (result.kind !== 'external-feed') return;
  assert.equal(result.feedUrl, 'https://events.example.org/events.atom');
  assert.equal(result.title, 'Example Community Events');
});

test('website discovery ignores cross-origin advertised feeds', async () => {
  const source = matchSource('https://events.example.org/events');
  const html = `<!DOCTYPE html><html><head><title>Events</title>
    <link rel="alternate" type="application/atom+xml" href="https://other.example/events.atom">
    </head><body><a href="/events/one">One event</a></body></html>`;
  const result = await websiteDiscoverer.discover(
    contextFor(source, html, { finalUrl: 'https://events.example.org/events' }),
  );
  assert.equal(result.kind, 'events');
  if (result.kind !== 'events') return;
  assert.deepEqual(
    result.items.map((item) => (item.kind === 'url' ? item.url : '')),
    ['https://events.example.org/events/one'],
  );
});

test('website discovery fails when a page has no events', async () => {
  const source = matchSource('https://events.example.org/events');
  await expectBridgeError(
    websiteDiscoverer.discover(
      contextFor(source, '<html><head><title>Empty</title></head><body>Hello</body></html>'),
    ),
    'ERR_NO_EVENTS_FOUND',
    422,
  );
});

test('listing fetch rejects redirects that change platform', async () => {
  const fetchPage = createDiscoverFetch(DEFAULT_DISCOVERERS, {
    dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
    requestHandler: async (url) => {
      if (url.hostname === 'lu.ma' || url.hostname === 'luma.com') {
        return {
          statusCode: 302,
          headers: { location: 'https://events.example.org/not-luma' },
          body: '',
        };
      }
      return { statusCode: 200, headers: { 'content-type': 'text/html' }, body: '<html></html>' };
    },
  });
  await assert.rejects(
    () => fetchPage('https://lu.ma/citytech'),
    (error: unknown) =>
      error instanceof BridgeError &&
      error.code === 'ERR_DISALLOWED_REDIRECT' &&
      error.status === 502,
  );
});

test('default discovery fetch allows the Luma pagination host', async () => {
  const withPagination = fixture('luma-multi-event.html').replace(
    '"featured_items": [',
    '"upcoming": {"entries": [], "has_more": true, "next_cursor": "cursor-2"}, "featured_items": [',
  );
  const seen: string[] = [];
  const fetchPage = createDiscoverFetch(DEFAULT_DISCOVERERS, {
    dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
    requestHandler: async (url) => {
      seen.push(url.hostname);
      if (url.hostname === 'luma.com') {
        return {
          statusCode: 200,
          headers: { 'content-type': 'text/html' },
          body: withPagination,
        };
      }
      if (url.hostname === 'api2.luma.com') {
        return {
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            entries: [
              {
                event: {
                  api_id: 'evt-multi-03',
                  url: 'citytech-pagination',
                  name: 'Pagination Party',
                  start_at: '2026-12-15T10:00:00.000Z',
                },
              },
            ],
            has_more: false,
          }),
        };
      }
      return { statusCode: 404, headers: {}, body: '' };
    },
  });
  const source = matchSource('https://luma.com/citytech');
  const result = await lumaDiscoverer.discover({ source, fetchPage, now });
  assert.equal(result.kind, 'events');
  if (result.kind !== 'events') return;
  assert.equal(result.items.length, 3);
  assert.deepEqual(seen, ['luma.com', 'api2.luma.com']);
});

test('listing fetch follows same-platform redirects', async () => {
  const fetchPage = createDiscoverFetch(DEFAULT_DISCOVERERS, {
    dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
    requestHandler: async (url) => {
      if (url.hostname === 'lu.ma') {
        return {
          statusCode: 301,
          headers: { location: 'https://luma.com/citytech' },
          body: '',
        };
      }
      return {
        statusCode: 200,
        headers: { 'content-type': 'text/html' },
        body: '<html><script id="__NEXT_DATA__" type="application/json">{}</script></html>',
      };
    },
  });
  const page = await fetchPage('https://lu.ma/citytech');
  assert.equal(page.finalUrl, 'https://luma.com/citytech');
});

test('all six adapters implement the Discoverer seam', () => {
  const platforms = DEFAULT_DISCOVERERS.map((discoverer: Discoverer) => discoverer.platform);
  assert.deepEqual(platforms, ['luma', 'bevy', 'facebook', 'meetup', 'ics', 'website']);
});

test('stripVolatileIcsLines removes fluctuating DTSTAMP lines for stable fingerprints', () => {
  const firstIcs = fixture('meetup-gdg-london.ics');
  const secondIcs = firstIcs.replaceAll('DTSTAMP:20261103T120000Z', 'DTSTAMP:20261226T093015Z');
  assert.notEqual(firstIcs, secondIcs);
  assert.equal(stripVolatileIcsLines(firstIcs), stripVolatileIcsLines(secondIcs));

  const foldedWithParamA = [
    'BEGIN:VEVENT',
    'UID:evt-folded@meetup.com',
    'DTSTAMP;VALUE=DATE-TIME:',
    ' 20261103T120000Z',
    'SUMMARY:Folded test',
    'END:VEVENT',
  ].join('\r\n');
  const foldedWithParamB = [
    'BEGIN:VEVENT',
    'UID:evt-folded@meetup.com',
    'DTSTAMP;VALUE=DATE-TIME:20261226T180000Z',
    'SUMMARY:Folded test',
    'END:VEVENT',
  ].join('\n');
  assert.equal(stripVolatileIcsLines(foldedWithParamA), stripVolatileIcsLines(foldedWithParamB));

  const parsedA = parseCalendarFeed(firstIcs, 'https://www.meetup.com/gdglondon/events/ical/', {
    contentType: 'text/calendar',
  });
  const parsedB = parseCalendarFeed(secondIcs, 'https://www.meetup.com/gdglondon/events/ical/', {
    contentType: 'text/calendar',
  });
  assert.deepEqual(
    parsedA.events.map((event) => event.fingerprint),
    parsedB.events.map((event) => event.fingerprint),
  );
});

test('meetupDiscoverer.match normalizes group URL variants and rejects single events and reserved paths', () => {
  const variants = [
    'https://meetup.com/DurianPy/',
    'https://www.meetup.com/durianpy/events/',
    'https://www.meetup.com/durianpy/events/calendar/',
    'https://www.meetup.com/durianpy/events/ical/',
    'https://www.meetup.com/en-US/durianpy/',
  ];
  const expected = matchSource(variants[0]);
  assert.equal(expected.platform, 'meetup');
  assert.equal(expected.sourceUrl, 'https://www.meetup.com/durianpy');

  for (const raw of variants) {
    const ref = meetupDiscoverer.match(new URL(raw));
    assert.ok(ref, `expected match for ${raw}`);
    assert.equal(ref.platform, 'meetup');
    assert.equal(ref.sourceUrl, 'https://www.meetup.com/durianpy');
    assert.equal(ref.sourceId, expected.sourceId);
  }

  // Group slug shaped like xx-yy with a trailing slash is preserved, not stripped as a locale.
  const shortSlug = meetupDiscoverer.match(new URL('https://www.meetup.com/js-la/'));
  assert.equal(shortSlug?.sourceUrl, 'https://www.meetup.com/js-la');

  for (const eventUrl of [
    'https://www.meetup.com/durianpy/events/315627147/',
    'https://www.meetup.com/durianpy/events/qtrjzsydcqb/',
    'https://www.meetup.com/en-US/durianpy/events/315627147/',
  ]) {
    assert.throws(
      () => meetupDiscoverer.match(new URL(eventUrl)),
      (error: unknown) =>
        error instanceof BridgeError && error.code === 'ERR_NOT_A_LISTING' && error.status === 422,
    );
  }

  for (const nonListing of [
    '/find',
    '/topics',
    '/',
    '/find/events/123456/',
    '/durianpy/events/past/',
    '/durianpy/events/rss/',
  ]) {
    assert.equal(meetupDiscoverer.match(new URL(`https://www.meetup.com${nonListing}`)), null);
  }
});

test('meetupDiscoverer.discover reads iCal, follows X-ORIGINAL-URL, merges same-group HTML events, filters other groups, and ignores DTSTAMP churn', async () => {
  const source = matchSource('https://www.meetup.com/gdg-london/events/ical/');
  const icalBody = fixture('meetup-gdg-london.ics').replace(
    'END:VCALENDAR',
    [
      'BEGIN:VEVENT',
      'UID:event_qtrjzsydcqb@meetup.com',
      'DTSTAMP:20261103T120000Z',
      'DTSTART;TZID=Europe/London:20261210T183000',
      'DTEND;TZID=Europe/London:20261210T203000',
      'SUMMARY:Recurring Study Group',
      'URL;VALUE=URI:https://www.meetup.com/gdglondon/events/qtrjzsydcqb/',
      'STATUS:CONFIRMED',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\n'),
  );
  const htmlBody = `<!DOCTYPE html><html><body><script id="__NEXT_DATA__" type="application/json">${JSON.stringify(
    {
      props: {
        pageProps: {
          __APOLLO_STATE__: {
            'Group:999': {
              __typename: 'Group',
              id: '999',
              name: 'Unrelated Group',
              urlname: 'other-group',
            },
            'Group:100': {
              __typename: 'Group',
              id: '100',
              name: 'GDG London',
              urlname: 'gdglondon',
            },
            'Event:317386955': {
              __typename: 'Event',
              id: '317386955',
              title: 'GDG London Cloud & AI Meetup',
              dateTime: '2026-11-19T18:30:00Z',
              eventUrl: 'https://www.meetup.com/gdglondon/events/317386955/',
              group: { __ref: 'Group:100' },
            },
            'Event:317500999': {
              __typename: 'Event',
              id: '317500999',
              title: 'GDG London Past Event',
              dateTime: '2026-10-01T18:30:00Z',
              status: 'PAST',
              eventUrl: 'https://www.meetup.com/gdglondon/events/317500999/',
              group: { __ref: 'Group:100' },
            },
            'Event:315627147': {
              __typename: 'Event',
              id: '315627147',
              title: 'Recommended From Another Group',
              dateTime: '2026-10-18T14:00:00+08:00',
              eventUrl: 'https://www.meetup.com/durianpy/events/315627147/',
            },
            'Event:319999999': {
              __typename: 'Event',
              id: '319999999',
              title: 'Mismatched Group Ref',
              dateTime: '2026-12-20T18:00:00Z',
              eventUrl: 'https://www.meetup.com/gdglondon/events/319999999/',
              group: { __ref: 'Group:999' },
            },
          },
        },
      },
    },
  )}</script></body></html>`;

  const makeContext = (ics: string, requests: string[]): DiscoverContext => ({
    source,
    now,
    fetchPage: async (url) => {
      requests.push(url);
      if (url.endsWith('/events/ical/')) {
        return {
          html: ics,
          finalUrl: 'https://www.meetup.com/gdglondon/events/ical/',
          contentType: 'text/calendar; charset=utf-8',
        };
      }
      if (url === 'https://www.meetup.com/gdglondon/events/') {
        return {
          html: htmlBody,
          finalUrl: url,
          contentType: 'text/html; charset=utf-8',
        };
      }
      throw new Error(`Unexpected request: ${url}`);
    },
  });

  const requests: string[] = [];
  const result = await meetupDiscoverer.discover(makeContext(icalBody, requests));
  assert.equal(result.kind, 'events');
  if (result.kind !== 'events') return;
  assert.equal(result.title, 'GDG London');
  assert.equal(result.htmlUrl, 'https://www.meetup.com/gdglondon');
  assert.equal(result.warnings, undefined);
  assert.deepEqual(requests, [
    'https://www.meetup.com/gdg-london/events/ical/',
    'https://www.meetup.com/gdglondon/events/',
  ]);

  // Event 317386955 is deduplicated, qtrjzsydcqb is kept, and other-group events are filtered out.
  assert.equal(result.items.length, 4);
  const urls = result.items.map((item) => (item.kind === 'url' ? item.url : '')).sort();
  assert.deepEqual(urls, [
    'https://www.meetup.com/gdglondon/events/317386955/',
    'https://www.meetup.com/gdglondon/events/317400112/',
    'https://www.meetup.com/gdglondon/events/317500999/',
    'https://www.meetup.com/gdglondon/events/qtrjzsydcqb/',
  ]);

  const bumpedDtstamp = icalBody.replaceAll('DTSTAMP:20261103T120000Z', 'DTSTAMP:20261226T100000Z');
  const second = await meetupDiscoverer.discover(makeContext(bumpedDtstamp, []));
  assert.equal(second.kind, 'events');
  if (second.kind !== 'events') return;
  assert.deepEqual(second.items, result.items);
});

test('meetupDiscoverer.discover ignores unsafe X-ORIGINAL-URL values and steals no foreign group title', async () => {
  const source = matchSource('https://www.meetup.com/gdglondon/');
  const unsafeUrls = [
    'https://evil.example/gdglondon/events/ical/',
    'http://www.meetup.com/gdglondon/events/ical/',
    'https://user:pass@www.meetup.com/gdglondon/events/ical/',
    'https://www.meetup.com/find/events/ical/',
    'https://www.meetup.com/gdglondon/',
  ];

  for (const unsafe of unsafeUrls) {
    const ics = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      `X-ORIGINAL-URL:${unsafe}`,
      'END:VCALENDAR',
    ].join('\n');
    const fetched: string[] = [];
    const result = await meetupDiscoverer.discover({
      source,
      now,
      fetchPage: async (url) => {
        fetched.push(url);
        if (url.endsWith('/events/ical/')) {
          return { html: ics, finalUrl: url, contentType: 'text/calendar' };
        }
        return {
          html: `<html><body><script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
            props: {
              pageProps: {
                __APOLLO_STATE__: {
                  'Group:999': {
                    __typename: 'Group',
                    id: '999',
                    name: 'Wrong Group Name',
                    urlname: 'other-group',
                  },
                },
              },
            },
          })}</script></body></html>`,
          finalUrl: url,
          contentType: 'text/html',
        };
      },
    });
    assert.equal(result.kind, 'events');
    if (result.kind !== 'events') continue;
    assert.equal(result.htmlUrl, 'https://www.meetup.com/gdglondon', `unsafe=${unsafe}`);
    assert.equal(result.title, 'gdglondon', `unsafe=${unsafe}`);
    assert.deepEqual(fetched, [
      'https://www.meetup.com/gdglondon/events/ical/',
      'https://www.meetup.com/gdglondon/events/',
    ]);
  }
});

test('meetupDiscoverer.discover degrades on HTML failure and fails when iCal fails', async () => {
  const source = matchSource('https://www.meetup.com/gdglondon');
  const icalBody = fixture('meetup-gdg-london.ics');

  const degraded = await meetupDiscoverer.discover({
    source,
    now,
    fetchPage: async (url) => {
      if (url.endsWith('/events/ical/')) {
        return {
          html: icalBody,
          finalUrl: url,
          contentType: 'text/calendar; charset=utf-8',
        };
      }
      throw new BridgeError('ERR_UPSTREAM_HTTP', 'HTTP 503', 502);
    },
  });
  assert.equal(degraded.kind, 'events');
  if (degraded.kind !== 'events') return;
  assert.equal(degraded.items.length, 2);
  assert.equal(degraded.warnings?.length, 1);
  assert.match(degraded.warnings?.[0] ?? '', /events page/i);

  await expectBridgeError(
    meetupDiscoverer.discover({
      source,
      now,
      fetchPage: async () => {
        throw new BridgeError('ERR_DISCOVERY_FAILED', 'HTTP 404 from Meetup iCal', 502);
      },
    }),
    'ERR_DISCOVERY_FAILED',
    502,
  );
});

test('listing fetch allows same-platform Meetup redirects and rejects cross-platform redirects', async () => {
  const samePlatformFetch = createDiscoverFetch(DEFAULT_DISCOVERERS, {
    dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
    requestHandler: async (url) => {
      if (url.hostname === 'meetup.com') {
        return {
          statusCode: 301,
          headers: { location: 'https://www.meetup.com/gdg-london/' },
          body: '',
        };
      }
      if (url.pathname === '/gdg-london/') {
        return {
          statusCode: 302,
          headers: { location: 'https://www.meetup.com/gdglondon/' },
          body: '',
        };
      }
      return {
        statusCode: 200,
        headers: { 'content-type': 'text/html' },
        body: '<html></html>',
      };
    },
  });
  const redirected = await samePlatformFetch('https://meetup.com/gdg-london/');
  assert.equal(redirected.finalUrl, 'https://www.meetup.com/gdglondon/');

  const crossPlatformFetch = createDiscoverFetch(DEFAULT_DISCOVERERS, {
    dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
    requestHandler: async (url) => {
      if (url.hostname === 'www.meetup.com') {
        return {
          statusCode: 302,
          headers: { location: 'https://events.example.org/migrated' },
          body: '',
        };
      }
      return {
        statusCode: 200,
        headers: { 'content-type': 'text/html' },
        body: '<html></html>',
      };
    },
  });
  await assert.rejects(
    () => crossPlatformFetch('https://www.meetup.com/gdglondon/'),
    (error: unknown) =>
      error instanceof BridgeError &&
      error.code === 'ERR_DISALLOWED_REDIRECT' &&
      error.status === 502,
  );
});
