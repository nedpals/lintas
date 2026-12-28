import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { validateForConsumer } from '@openajang/core';
import { parseLuma } from '../../src/resolver/providers/luma/parser.js';

function validateCandidate(candidate: ReturnType<typeof parseLuma>['candidate']) {
  return validateForConsumer({
    openajang: '0.1',
    type: 'event',
    status: 'scheduled',
    updated_at: '2026-11-01T00:00:00Z',
    ...candidate,
    publisher: { name: 'Lintas' },
  });
}

const fixturesDir = path.resolve(import.meta.dirname, 'fixtures');

function readFixture(name: string): string {
  return fs.readFileSync(path.join(fixturesDir, name), 'utf-8');
}

test('luma: realistic offline event extraction from hydration payload', () => {
  const html = readFixture('luma-realistic-offline.html');
  const url = 'https://luma.com/ts-tech-meetup-2026';
  const extraction = parseLuma(html, url);

  assert.equal(extraction.eventCount, 1);
  assert.equal(extraction.candidate.id, 'https://luma.com/event/evt-synthetic-offline-01');
  assert.equal(extraction.candidate.url, 'https://luma.com/ts-tech-meetup-2026');
  assert.equal(extraction.candidate.title, 'TypeScript Tech Meetup 2026');
  assert.equal(extraction.candidate.starts_at, '2026-12-15T18:00:00+08:00');
  assert.equal(extraction.candidate.ends_at, '2026-12-15T21:00:00+08:00');
  assert.equal(extraction.candidate.time_zone, 'Asia/Singapore');

  const consumerCheck = validateCandidate(extraction.candidate);
  assert.equal(consumerCheck.valid, true, JSON.stringify(consumerCheck.errors));
  assert.equal(
    consumerCheck.warnings.some((w) => w.code === 'timezone-offset-mismatch'),
    false,
    JSON.stringify(consumerCheck.warnings),
  );

  assert.equal(extraction.candidate.location?.type, 'physical');
  assert.equal(extraction.candidate.location?.physical?.name, 'Innovation Hub Level 3');
  assert.equal(extraction.candidate.location?.physical?.address?.street, '10 Tech Parkway');
  assert.equal(extraction.candidate.location?.physical?.address?.locality, 'Singapore');
  assert.equal(extraction.candidate.location?.physical?.address?.region, 'Central');
  assert.equal(extraction.candidate.location?.physical?.address?.country, 'SG');
  assert.equal(extraction.candidate.location?.physical?.address?.postal_code, '138567');
  assert.equal(extraction.candidate.location?.physical?.coordinates?.latitude, 1.2987);
  assert.equal(extraction.candidate.location?.physical?.coordinates?.longitude, 103.7876);

  assert.equal(extraction.candidate.organizer?.name, 'Singapore TypeScript Community');
  assert.equal(extraction.candidate.organizer?.url, 'https://luma.com/user/ts-singapore');

  assert.ok(
    extraction.candidate.description?.includes(
      'Join us for an evening of deep-dive TypeScript discussions',
    ),
  );
  assert.ok(extraction.candidate.description?.includes('Bring your laptop and projects'));
  assert.equal(
    extraction.candidate.image?.url,
    'https://images.lumacdn.com/event-covers/synthetic-01.png',
  );

  assert.equal(extraction.candidate.updated_at, '2026-11-01T08:30:00.000Z');

  const paths = extraction.evidence.map((e) => e.path);
  assert.ok(paths.includes('/id'));
  assert.ok(paths.includes('/title'));
  assert.ok(paths.includes('/starts_at'));
  assert.ok(paths.includes('/ends_at'));
  assert.ok(paths.includes('/time_zone'));
  assert.ok(paths.includes('/location'));
  assert.ok(paths.includes('/organizer'));
  assert.ok(paths.includes('/description'));
  assert.ok(paths.includes('/image'));
  assert.ok(paths.includes('/updated_at'));
  assert.ok(paths.includes('/url'));

  // All locators must point to actual hydration fields
  for (const item of extraction.evidence) {
    assert.equal(item.sourceIndex, 0);
    assert.equal(item.method, 'structured');
    assert.ok(item.locator.startsWith('props.pageProps.initialData.data.'));
    assert.ok(item.excerpt.length > 0);
  }

  assert.equal(
    extraction.issues.some((i) => i.severity === 'blocking'),
    false,
  );
});

test('luma: realistic online event extraction with presenting calendar and no host publisher', () => {
  const html = readFixture('luma-realistic-online.html');
  const url = 'https://luma.com/web-standards-forum-2026';
  const extraction = parseLuma(html, url);

  assert.equal(extraction.eventCount, 1);
  assert.equal(extraction.candidate.id, 'https://luma.com/event/evt-synthetic-online-02');
  assert.equal(extraction.candidate.title, 'Global Web Standards Forum');
  assert.equal(extraction.candidate.starts_at, '2026-11-20T16:00:00.000Z');
  assert.equal(extraction.candidate.time_zone, 'UTC');

  const consumerCheck = validateCandidate(extraction.candidate);
  assert.equal(consumerCheck.valid, true, JSON.stringify(consumerCheck.errors));
  assert.equal(
    consumerCheck.warnings.some((w) => w.code === 'timezone-offset-mismatch'),
    false,
    JSON.stringify(consumerCheck.warnings),
  );

  assert.equal(extraction.candidate.location?.type, 'virtual');
  assert.equal(extraction.candidate.location?.virtual?.url, 'https://zoom.us/j/9876543210');
  assert.equal(extraction.candidate.location?.virtual?.platform, 'Zoom');

  // The calendar supplies the organizer; the resolver supplies the publisher.
  assert.equal(extraction.candidate.organizer?.name, 'Web Standards Working Group');
  assert.equal(extraction.candidate.organizer?.url, 'https://luma.com/webstandards');
  assert.equal(extraction.candidate.publisher, undefined);

  assert.equal(
    extraction.evidence.some((e) => e.path === '/location'),
    true,
  );
  assert.equal(
    extraction.evidence.some((e) => e.path === '/organizer'),
    true,
  );
});

test('luma: real-world coordinate shapes (event.coordinate and geo_address_info.place_coordinate)', () => {
  const html = readFixture('luma-coordinate-shapes.html');
  const url = 'https://luma.com/shape-meetup-2026';
  const extraction = parseLuma(html, url);

  assert.equal(extraction.eventCount, 1);
  assert.equal(extraction.candidate.location?.type, 'physical');
  assert.equal(extraction.candidate.location?.physical?.coordinates?.latitude, 14.5995);
  assert.equal(extraction.candidate.location?.physical?.coordinates?.longitude, 120.9842);

  const coordEv = extraction.evidence.find((e) => e.path === '/location/physical/coordinates');
  assert.ok(coordEv);
  assert.equal(coordEv.locator, 'props.pageProps.initialData.data.event.coordinate');
});

test('luma: extracts coordinates when only geo_address_info.place_coordinate is present', () => {
  const data = {
    event: {
      api_id: 'evt-place-coord',
      url: 'place-coord-event',
      name: 'Place Coordinate Meetup',
      start_at: '2026-12-01T10:00:00.000Z',
      location_type: 'offline',
      geo_address_info: {
        name: 'Venue Cafe',
        place_coordinate: {
          latitude: 7.0791,
          longitude: 125.6205,
        },
      },
    },
    hosts: [{ name: 'Venue Host' }],
  };
  const html = `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
    props: { pageProps: { initialData: { data } } },
  })}</script>`;

  const extraction = parseLuma(html, 'https://luma.com/place-coord-event');
  assert.equal(extraction.candidate.location?.physical?.coordinates?.latitude, 7.0791);
  assert.equal(extraction.candidate.location?.physical?.coordinates?.longitude, 125.6205);

  const coordEv = extraction.evidence.find((e) => e.path === '/location/physical/coordinates');
  assert.ok(coordEv);
  assert.equal(
    coordEv.locator,
    'props.pageProps.initialData.data.event.geo_address_info.place_coordinate',
  );
});

test('luma: invalid coordinate values emit warning and do not set coordinates', () => {
  const data = {
    event: {
      api_id: 'evt-bad-coord',
      url: 'bad-coord',
      name: 'Bad Coord Event',
      start_at: '2026-12-01T10:00:00.000Z',
      location_type: 'offline',
      coordinate: {
        latitude: 195.0, // Invalid: exceeds 90
        longitude: 100.0,
      },
      geo_address_info: { name: 'Some Venue' },
    },
    hosts: [{ name: 'Some Host' }],
  };
  const html = `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
    props: { pageProps: { initialData: { data } } },
  })}</script>`;

  const extraction = parseLuma(html, 'https://luma.com/bad-coord');
  assert.equal(extraction.candidate.location?.physical?.coordinates, undefined);
  assert.ok(extraction.issues.some((i) => i.code === 'invalid_coordinates'));
});

test('luma: JSON-LD VirtualLocation with a name is classified virtual, not physical', () => {
  const html = `<!DOCTYPE html>
  <html>
  <head>
    <script type="application/ld+json">
    {
      "@context": "https://schema.org",
      "@type": "Event",
      "name": "Virtual Tech Webinar",
      "startDate": "2026-12-10T15:00:00Z",
      "location": {
        "@type": "VirtualLocation",
        "name": "Zoom Webinar Room 4",
        "url": "https://zoom.us/j/9988776655"
      },
      "organizer": { "@type": "Organization", "name": "Webinar Org" }
    }
    </script>
  </head>
  </html>`;

  const extraction = parseLuma(html, 'https://luma.com/webinar');
  assert.equal(extraction.eventCount, 1);
  assert.equal(extraction.candidate.location?.type, 'virtual');
  assert.equal(extraction.candidate.location?.virtual?.url, 'https://zoom.us/j/9988776655');
  assert.equal(extraction.candidate.location?.virtual?.platform, 'Zoom');
  assert.equal(extraction.candidate.location?.physical, undefined);
});

test('luma: JSON-LD hybrid event preserves both physical and virtual components', () => {
  const html = readFixture('luma-jsonld-hybrid.html');
  const url = 'https://luma.com/hybrid-dev-2026';
  const extraction = parseLuma(html, url);

  assert.equal(extraction.eventCount, 1);
  assert.equal(extraction.candidate.id, 'https://luma.com/event/evt-jsonld-hybrid');
  assert.equal(extraction.candidate.location?.type, 'hybrid');
  assert.equal(extraction.candidate.location?.physical?.name, 'Convention Center Main Stage');
  assert.equal(extraction.candidate.location?.physical?.address?.country, 'SG');
  assert.equal(extraction.candidate.location?.physical?.coordinates?.latitude, 1.2834);
  assert.equal(extraction.candidate.location?.virtual?.url, 'https://zoom.us/j/1122334455');
  assert.equal(extraction.candidate.location?.virtual?.platform, 'Zoom');
});

test('luma: virtual_info explicit meeting_url and url are supported without guessing', () => {
  const data = {
    event: {
      api_id: 'evt-virtual-info',
      url: 'vinfo-event',
      name: 'Virtual Info Meetup',
      start_at: '2026-12-01T14:00:00.000Z',
      location_type: 'online',
      virtual_info: {
        meeting_url: 'https://meet.google.com/xyz-uvwx-rst',
        has_access: true,
      },
    },
    hosts: [{ name: 'Host A' }],
  };
  const html = `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
    props: { pageProps: { initialData: { data } } },
  })}</script>`;

  const extraction = parseLuma(html, 'https://luma.com/vinfo-event');
  assert.equal(extraction.candidate.location?.type, 'virtual');
  assert.equal(extraction.candidate.location?.virtual?.url, 'https://meet.google.com/xyz-uvwx-rst');
  assert.equal(extraction.candidate.location?.virtual?.platform, 'Google Meet');

  const locEv = extraction.evidence.find(
    (e) => e.locator === 'props.pageProps.initialData.data.event.virtual_info.meeting_url',
  );
  assert.ok(locEv);
});

test('luma: preserves explicit completed lifecycle status from hydration and JSON-LD', () => {
  const data = {
    event: {
      api_id: 'evt-completed',
      url: 'completed-event',
      name: 'Past Annual Gala',
      start_at: '2026-01-10T18:00:00.000Z',
      status: 'completed',
      location_type: 'online',
    },
    hosts: [{ name: 'Gala Host' }],
  };
  const htmlHydration = `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
    props: { pageProps: { initialData: { data } } },
  })}</script>`;

  const ext1 = parseLuma(htmlHydration, 'https://luma.com/completed-event');
  assert.equal(ext1.candidate.status, 'completed');
  assert.ok(ext1.evidence.some((e) => e.path === '/status' && e.excerpt === 'completed'));

  const htmlJsonLd = `<!DOCTYPE html><html><head><script type="application/ld+json">
  {
    "@context": "https://schema.org",
    "@type": "Event",
    "name": "Past Webinar",
    "startDate": "2026-02-01T10:00:00Z",
    "eventStatus": "https://schema.org/EventCompleted",
    "location": { "@type": "VirtualLocation", "url": "https://luma.com/past-webinar" },
    "organizer": { "@type": "Organization", "name": "Past Org" }
  }
  </script></head></html>`;

  const ext2 = parseLuma(htmlJsonLd, 'https://luma.com/past-webinar');
  assert.equal(ext2.candidate.status, 'completed');
  assert.ok(
    ext2.evidence.some((e) => e.path === '/status' && e.excerpt?.includes('EventCompleted')),
  );
});

test('luma: rejects and drops unsafe canonical URL claims with blocking issue', () => {
  const dataEvil = {
    event: {
      api_id: 'evt-evil',
      url: 'https://evil.phishing.com/steal-creds',
      name: 'Phishing Event',
      start_at: '2026-12-01T10:00:00.000Z',
      location_type: 'online',
    },
    hosts: [{ name: 'Attacker' }],
  };
  const htmlEvil = `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
    props: { pageProps: { initialData: { data: dataEvil } } },
  })}</script>`;

  const extEvil = parseLuma(htmlEvil, 'https://luma.com/legit-slug');
  assert.equal(extEvil.candidate.url, 'https://luma.com/legit-slug'); // Dropped evil.com claim, fell back to safe supplied URL
  const evilIssue = extEvil.issues.find((i) => i.code === 'unsafe_url_claim');
  assert.ok(evilIssue);
  assert.equal(evilIssue.severity, 'blocking');

  const dataCreds = {
    event: {
      api_id: 'evt-creds',
      url: 'https://user:password@luma.com/secret',
      name: 'Credentials Event',
      start_at: '2026-12-01T10:00:00.000Z',
      location_type: 'online',
    },
    hosts: [{ name: 'Host' }],
  };
  const htmlCreds = `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
    props: { pageProps: { initialData: { data: dataCreds } } },
  })}</script>`;

  const extCreds = parseLuma(htmlCreds, 'https://luma.com/secret');
  assert.ok(
    extCreds.issues.some((i) => i.code === 'unsafe_url_claim' && i.severity === 'blocking'),
  );
  assert.notEqual(extCreds.candidate.url, 'https://user:password@luma.com/secret');

  const dataHttp = {
    event: {
      api_id: 'evt-http',
      url: 'http://luma.com/insecure',
      name: 'Insecure Event',
      start_at: '2026-12-01T10:00:00.000Z',
      location_type: 'online',
    },
    hosts: [{ name: 'Host' }],
  };
  const htmlHttp = `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
    props: { pageProps: { initialData: { data: dataHttp } } },
  })}</script>`;

  const extHttp = parseLuma(htmlHttp, 'https://luma.com/insecure');
  assert.ok(extHttp.issues.some((i) => i.code === 'unsafe_url_claim' && i.severity === 'blocking'));

  const htmlJsonLdEvil = `<!DOCTYPE html><html><head><script type="application/ld+json">
  {
    "@context": "https://schema.org",
    "@type": "Event",
    "name": "Evil JSON-LD Event",
    "startDate": "2026-12-01T10:00:00Z",
    "url": "https://arbitrary-attacker.com/event",
    "location": { "@type": "VirtualLocation", "url": "https://arbitrary-attacker.com/event" },
    "organizer": { "@type": "Organization", "name": "Attacker" }
  }
  </script></head></html>`;

  const extJsonLdEvil = parseLuma(htmlJsonLdEvil, 'https://luma.com/good-slug');
  assert.notEqual(extJsonLdEvil.candidate.url, 'https://arbitrary-attacker.com/event');
  assert.ok(
    extJsonLdEvil.issues.some((i) => i.code === 'unsafe_url_claim' && i.severity === 'blocking'),
  );
});

test('luma: untrusted runtime types in hydration payload do not crash parser', () => {
  const malformedData = {
    event: {
      api_id: 12345, // number instead of string
      url: 42,
      name: { first: 'Corrupted' }, // object instead of string
      start_at: '2026-12-01T10:00:00.000Z',
      location_type: 42, // number instead of string
      location: { street: 123 },
      geo_address_info: {
        name: { nested: true },
        address: 999,
        latitude: 'not-a-number',
        longitude: null,
        place_coordinate: 42,
      },
      virtual_info: 'not-an-object',
      coordinate: 'corrupted-coord',
      status: 404,
      is_canceled: 'maybe',
      timezone: 100,
    },
    hosts: [null, 42, { name: {} }, { user: null }, { user: { name: 999 } }],
    calendar: 42,
    description_mirror: {
      type: 123,
      content: [null, 42, 'string', { type: {}, content: null }],
    },
  };

  const html = `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
    props: { pageProps: { initialData: { data: malformedData } } },
  })}</script>`;

  assert.doesNotThrow(() => {
    const ext = parseLuma(html, 'https://luma.com/malformed-types');
    assert.equal(ext.eventCount, 1);
    assert.equal(ext.candidate.starts_at, '2026-12-01T10:00:00.000Z');
  });
});

test('luma: preserves clock time without offset and flags ambiguous timezone', () => {
  const html = readFixture('luma-timezone-ambiguity.html');
  const url = 'https://luma.com/ambiguous-session';
  const extraction = parseLuma(html, url);

  assert.equal(extraction.eventCount, 1);
  assert.equal(extraction.candidate.starts_at, '2026-12-01T14:30:00');
  assert.notEqual(extraction.candidate.starts_at, '2026-12-01');
  assert.notEqual(extraction.candidate.starts_at, '2026-12-01T14:30:00Z');
  assert.ok(
    extraction.issues.some((i) => i.code === 'offsetless_datetime' && i.path === '/starts_at'),
  );
});

test('luma: extracts cancellation status and supplies field evidence', () => {
  const html = readFixture('luma-cancelled.html');
  const url = 'https://luma.com/cancelled-hackathon';
  const extraction = parseLuma(html, url);

  assert.equal(extraction.eventCount, 1);
  assert.equal(extraction.candidate.status, 'cancelled');

  const statusEv = extraction.evidence.find((e) => e.path === '/status');
  assert.ok(statusEv);
  assert.equal(statusEv.method, 'structured');
});

test('luma: preserves incomplete candidate without guessing organizer or attendance mode', () => {
  const html = readFixture('luma-partial.html');
  const url = 'https://luma.com/draft-study-group';
  const extraction = parseLuma(html, url);

  assert.equal(extraction.eventCount, 1);
  assert.equal(extraction.candidate.title, 'Draft Study Group');
  assert.equal(extraction.candidate.starts_at, '2026-12-05T08:00:00.000Z');
  assert.equal(extraction.candidate.organizer, undefined);
  assert.equal(extraction.candidate.location, undefined);

  assert.ok(extraction.issues.some((i) => i.code === 'missing_organizer'));
  assert.ok(extraction.issues.some((i) => i.code === 'unknown_attendance_mode'));
});

test('luma: falls back to JSON-LD Event metadata when hydration is absent', () => {
  const html = readFixture('luma-jsonld-fallback.html');
  const url = 'https://luma.com/os-summit-2026';
  const extraction = parseLuma(html, url);

  assert.equal(extraction.eventCount, 1);
  assert.equal(extraction.candidate.title, 'Open Source Developers Summit 2026');
  assert.equal(extraction.candidate.starts_at, '2026-11-25T09:00:00+01:00');
  assert.equal(extraction.candidate.ends_at, '2026-11-25T17:00:00+01:00');
  assert.equal(extraction.candidate.status, 'scheduled');
  assert.equal(extraction.candidate.location?.type, 'physical');
  assert.equal(extraction.candidate.location?.physical?.name, 'Convention Center Berlin');
  assert.equal(extraction.candidate.location?.physical?.address?.street, 'Messedamm 22');
  assert.equal(extraction.candidate.location?.physical?.address?.locality, 'Berlin');
  assert.equal(extraction.candidate.location?.physical?.address?.country, 'DE');
  assert.equal(extraction.candidate.organizer?.name, 'Open Source Foundation Europe');
  assert.equal(extraction.candidate.image?.url, 'https://example.org/images/summit2026.png');

  assert.ok(
    extraction.evidence.some((e) => e.locator.startsWith('script[type="application/ld+json"]')),
  );
});

test('luma: detects multiple events in calendar listing and emits blocking issue', () => {
  const html = readFixture('luma-multi-event.html');
  const url = 'https://luma.com/citytech';
  const extraction = parseLuma(html, url);

  assert.equal(extraction.eventCount, 2);
  const blockingIssue = extraction.issues.find((i) => i.code === 'multiple_events');
  assert.ok(blockingIssue);
  assert.equal(blockingIssue.severity, 'blocking');
});

test('luma: reports eventCount=0 on unidentifiable 404 page', () => {
  const html = readFixture('luma-unidentifiable.html');
  const url = 'https://luma.com/nonexistent';
  const extraction = parseLuma(html, url);

  assert.equal(extraction.eventCount, 0);
  assert.deepEqual(extraction.candidate, {});
  assert.ok(extraction.issues.some((i) => i.code === 'unidentifiable_event'));
});

test('luma: handles malformed HTML and broken JSON gracefully without crashing', () => {
  const html = readFixture('luma-malformed.html');
  const url = 'https://luma.com/corrupted';
  const extraction = parseLuma(html, url);

  assert.equal(extraction.eventCount, 0);
  assert.deepEqual(extraction.candidate, {});
  assert.ok(extraction.issues.some((i) => i.code === 'malformed_hydration_json'));
});

test('luma: missing venue details with offline location sets to_be_announced status', () => {
  const data = {
    event: {
      api_id: 'evt-tba',
      url: 'tba-event',
      name: 'Secret Venue Gathering',
      start_at: '2026-12-01T18:00:00.000Z',
      location_type: 'offline',
      geo_address_info: null,
    },
    hosts: [{ name: 'Secret Host' }],
  };
  const html = `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
    props: { pageProps: { initialData: { data } } },
  })}</script>`;

  const extraction = parseLuma(html, 'https://luma.com/tba-event');
  assert.equal(extraction.eventCount, 1);
  assert.equal(extraction.candidate.location?.type, 'physical');
  assert.equal(extraction.candidate.location?.physical?.status, 'to_be_announced');
  assert.equal(extraction.candidate.location?.physical?.name, undefined);
});

test('luma: converts UTC timestamps to event IANA time_zone without mismatch warnings', () => {
  const cases: Array<{
    name: string;
    start_at: string;
    end_at?: string;
    timezone: string;
    expectedStart: string;
    expectedEnd?: string;
  }> = [
    {
      name: 'Asia/Manila standard',
      start_at: '2026-09-19T04:00:00.000Z',
      end_at: '2026-09-19T07:30:00.000Z',
      timezone: 'Asia/Manila',
      expectedStart: '2026-09-19T12:00:00+08:00',
      expectedEnd: '2026-09-19T15:30:00+08:00',
    },
    {
      name: 'Asia/Manila midnight rollover',
      start_at: '2026-09-19T16:00:00.000Z',
      end_at: '2026-09-19T18:00:00.000Z',
      timezone: 'Asia/Manila',
      expectedStart: '2026-09-20T00:00:00+08:00',
      expectedEnd: '2026-09-20T02:00:00+08:00',
    },
    {
      name: 'America/New_York EST winter',
      start_at: '2026-01-15T18:00:00.000Z',
      timezone: 'America/New_York',
      expectedStart: '2026-01-15T13:00:00-05:00',
    },
    {
      name: 'America/New_York EDT summer',
      start_at: '2026-07-15T18:00:00.000Z',
      timezone: 'America/New_York',
      expectedStart: '2026-07-15T14:00:00-04:00',
    },
    {
      name: 'Asia/Kolkata half-hour offset',
      start_at: '2026-09-19T04:00:00.000Z',
      timezone: 'Asia/Kolkata',
      expectedStart: '2026-09-19T09:30:00+05:30',
    },
    {
      name: 'Pacific/Chatham winter +12:45',
      start_at: '2026-07-01T12:00:00.000Z',
      timezone: 'Pacific/Chatham',
      expectedStart: '2026-07-02T00:45:00+12:45',
    },
    {
      name: 'Pacific/Chatham summer +13:45',
      start_at: '2026-01-01T12:00:00.000Z',
      timezone: 'Pacific/Chatham',
      expectedStart: '2026-01-02T01:45:00+13:45',
    },
    {
      name: 'America/St_Johns winter -03:30',
      start_at: '2026-01-15T18:00:00.000Z',
      timezone: 'America/St_Johns',
      expectedStart: '2026-01-15T14:30:00-03:30',
    },
    {
      name: 'America/St_Johns summer -02:30',
      start_at: '2026-07-15T18:00:00.000Z',
      timezone: 'America/St_Johns',
      expectedStart: '2026-07-15T15:30:00-02:30',
    },
    {
      name: 'Europe/London winter emits +00:00',
      start_at: '2026-01-15T18:00:00.000Z',
      timezone: 'Europe/London',
      expectedStart: '2026-01-15T18:00:00+00:00',
    },
    {
      name: 'Europe/London summer emits +01:00',
      start_at: '2026-07-15T18:00:00.000Z',
      timezone: 'Europe/London',
      expectedStart: '2026-07-15T19:00:00+01:00',
    },
    {
      name: 'Etc/UTC preserves Z suffix',
      start_at: '2026-11-20T16:00:00.000Z',
      timezone: 'Etc/UTC',
      expectedStart: '2026-11-20T16:00:00.000Z',
    },
    {
      name: 'Etc/GMT preserves Z suffix',
      start_at: '2026-11-20T16:00:00.000Z',
      timezone: 'Etc/GMT',
      expectedStart: '2026-11-20T16:00:00.000Z',
    },
    {
      name: 'non-zero fractional seconds preserved',
      start_at: '2026-09-19T04:00:00.250Z',
      timezone: 'Asia/Manila',
      expectedStart: '2026-09-19T12:00:00.250+08:00',
    },
    {
      name: 'date-only untouched',
      start_at: '2026-12-01',
      timezone: 'Asia/Manila',
      expectedStart: '2026-12-01',
    },
    {
      name: 'offsetless clock time untouched',
      start_at: '2026-12-01T14:30:00',
      timezone: 'Asia/Manila',
      expectedStart: '2026-12-01T14:30:00',
    },
  ];

  for (const tc of cases) {
    const data = {
      event: {
        api_id: 'evt-tz',
        url: 'tz-test',
        name: 'TZ Test Event',
        start_at: tc.start_at,
        ...(tc.end_at ? { end_at: tc.end_at } : {}),
        timezone: tc.timezone,
        location_type: 'online',
        virtual_info: { meeting_url: 'https://zoom.us/j/123456' },
      },
      hosts: [{ name: 'TZ Host' }],
    };
    const html = `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
      props: { pageProps: { initialData: { data } } },
    })}</script>`;

    const ext = parseLuma(html, 'https://luma.com/tz-test');
    assert.equal(ext.candidate.starts_at, tc.expectedStart, tc.name);
    if (tc.expectedEnd) {
      assert.equal(ext.candidate.ends_at, tc.expectedEnd, `${tc.name} (end)`);
    }

    if (tc.start_at !== '2026-12-01T14:30:00') {
      const consumerCheck = validateCandidate(ext.candidate);
      assert.equal(
        consumerCheck.valid,
        true,
        `${tc.name}: ${JSON.stringify(consumerCheck.errors)}`,
      );
      assert.equal(
        consumerCheck.warnings.some((w) => w.code === 'timezone-offset-mismatch'),
        false,
        `${tc.name}: ${JSON.stringify(consumerCheck.warnings)}`,
      );
    } else {
      assert.ok(ext.issues.some((i) => i.code === 'offsetless_datetime'));
    }
  }
});

test('luma: JSON-LD fallback converts UTC timestamps when timezone is supplied', () => {
  const html = `<!DOCTYPE html><html><head><script type="application/ld+json">
  {
    "@context": "https://schema.org",
    "@type": "Event",
    "name": "Manila JSON-LD Event",
    "startDate": "2026-09-19T04:00:00.000Z",
    "endDate": "2026-09-19T06:00:00.000Z",
    "timezone": "Asia/Manila",
    "location": { "@type": "VirtualLocation", "url": "https://zoom.us/j/123456" },
    "organizer": { "@type": "Organization", "name": "Manila Org" }
  }
  </script></head></html>`;

  const ext = parseLuma(html, 'https://luma.com/manila-jsonld');
  assert.equal(ext.candidate.starts_at, '2026-09-19T12:00:00+08:00');
  assert.equal(ext.candidate.ends_at, '2026-09-19T14:00:00+08:00');
  const consumerCheck = validateCandidate(ext.candidate);
  assert.equal(
    consumerCheck.warnings.some((w) => w.code === 'timezone-offset-mismatch'),
    false,
    JSON.stringify(consumerCheck.warnings),
  );
});

test('luma: JSON-LD fallback normalizes duplicated address.street segments', () => {
  const html = `<!DOCTYPE html><html><head><script type="application/ld+json">
  {
    "@context": "https://schema.org",
    "@type": "Event",
    "name": "London JSON-LD Event",
    "startDate": "2026-09-19T10:00:00Z",
    "location": {
      "@type": "Place",
      "name": "Town Hall",
      "address": {
        "@type": "PostalAddress",
        "streetAddress": "Town Hall, 10 Downing St, London SW1A 2AA, United Kingdom",
        "addressLocality": "London",
        "addressCountry": "GB"
      }
    },
    "organizer": { "@type": "Organization", "name": "London Org" }
  }
  </script></head></html>`;

  const ext = parseLuma(html, 'https://luma.com/london-jsonld');
  assert.equal(ext.candidate.location?.physical?.address?.street, '10 Downing St');
});

test('luma: strips duplicated leading venue name and trailing locality/admin/country from address.street', () => {
  const cases: Array<{
    name: string;
    geo: Record<string, unknown>;
    expectedStreet: string | undefined;
  }> = [
    {
      name: 'Issue #2 Fika Cafe Davao City example',
      geo: {
        name: 'Fika Cafe - Lapu-Lapu',
        full_address:
          'Fika Cafe - Lapu-Lapu, Diamond Piazza, Lapu-Lapu St, Barangay 15-B, Poblacion District, Davao City, Davao del Sur, Philippines',
        city: 'Davao City',
        region: 'Davao Region',
        country_code: 'PH',
      },
      expectedStreet: 'Diamond Piazza, Lapu-Lapu St, Barangay 15-B, Poblacion District',
    },
    {
      name: 'omits street when all segments duplicate structured fields',
      geo: {
        name: 'Downtown Area',
        full_address: 'Davao City, Philippines',
        city: 'Davao City',
        country_code: 'PH',
      },
      expectedStreet: undefined,
    },
    {
      name: 'preserves street name containing locality substring',
      geo: {
        name: 'Coffee Spot',
        full_address: 'Manila Ave, Makati',
        city: 'Manila',
        country_code: 'PH',
      },
      expectedStreet: 'Manila Ave, Makati',
    },
    {
      name: 'strips US city/state/postal/country suffixes',
      geo: {
        name: 'Startup HQ',
        full_address:
          'Startup HQ, 500 Market St, Suite 200, San Francisco, CA 94105, United States',
        city: 'San Francisco',
        region: 'CA',
        postal_code: '94105',
        country_code: 'US',
      },
      expectedStreet: '500 Market St, Suite 200',
    },
  ];

  for (const tc of cases) {
    const data = {
      event: {
        api_id: 'evt-addr',
        url: 'addr-test',
        name: 'Address Test Event',
        start_at: '2026-09-19T04:00:00.000Z',
        timezone: 'Asia/Manila',
        location_type: 'offline',
        geo_address_info: tc.geo,
      },
      hosts: [{ name: 'Host' }],
    };
    const html = `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
      props: { pageProps: { initialData: { data } } },
    })}</script>`;

    const ext = parseLuma(html, 'https://luma.com/addr-test');
    assert.equal(ext.candidate.location?.physical?.address?.street, tc.expectedStreet, tc.name);
    if (tc.expectedStreet === undefined) {
      assert.equal(
        'street' in (ext.candidate.location?.physical?.address ?? {}),
        false,
        `${tc.name}: street key should be omitted`,
      );
    }
  }
});
