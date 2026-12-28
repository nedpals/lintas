import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { validateSafe } from '@openajang/core';
import {
  parseFacebook,
  findJsonInString,
  extractEventIdsFromUrl,
  isValidIanaTimeZone,
  parseOffsetMinutes,
  formatTimestampWithOffset,
  parseBoolean,
} from '../../src/resolver/providers/facebook/parser.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const fixturesDir = path.join(__dirname, 'fixtures');

function readFixture(name: string): string {
  return fs.readFileSync(path.join(fixturesDir, name), 'utf-8');
}

test('facebook provider: extracts standard logged-out event with valid OpenAjang fields', () => {
  const html = readFixture('facebook-standard.html');
  const url = 'https://www.facebook.com/events/2552868275211222/';
  const extraction = parseFacebook(html, url);

  assert.equal(extraction.eventCount, 1);
  assert.equal(extraction.candidate.url, 'https://www.facebook.com/events/2552868275211222/');
  assert.equal(extraction.candidate.id, 'https://www.facebook.com/events/2552868275211222/');
  assert.equal(extraction.candidate.title, 'Tech Community Meetup');
  assert.equal(extraction.candidate.status, 'scheduled');
  assert.equal(extraction.candidate.time_zone, 'Asia/Manila');
  assert.equal(extraction.candidate.starts_at, '2026-11-21T09:00:00+08:00');
  assert.equal(extraction.candidate.ends_at, '2026-11-21T17:00:00+08:00');
  assert.equal(
    extraction.candidate.description,
    'Join us for an evening of technical talks, live demonstrations, and community networking.',
  );

  assert.equal(extraction.candidate.location?.type, 'physical');
  assert.equal(extraction.candidate.location?.physical?.name, 'Innovation Hub Cebu');
  assert.equal(extraction.candidate.location?.physical?.address?.street, '100 Innovation Way');
  assert.equal(extraction.candidate.location?.physical?.address?.locality, 'Cebu City');
  assert.equal(extraction.candidate.location?.physical?.address?.country, 'PH');
  assert.deepEqual(extraction.candidate.location?.physical?.coordinates, {
    latitude: 10.3157,
    longitude: 123.8854,
  });

  assert.equal(extraction.candidate.organizer?.name, 'Open Source Developers Club');
  assert.equal(
    extraction.candidate.organizer?.url,
    'https://www.facebook.com/people/Open-Source-Developers-Club/61579580901883/',
  );

  // Use the image asset URI; the photo page URL is not an image.
  assert.equal(extraction.candidate.image?.url, 'https://scontent.example/cover_asset.jpg');
  assert.equal(extraction.candidate.image?.width, 1200);
  assert.equal(extraction.candidate.image?.height, 630);

  // Registration: ticket URL alone does not invent required: true; unsupported claim omitted
  assert.equal(extraction.candidate.registration, undefined);

  const paths = extraction.evidence.map((e) => e.path);
  assert.ok(paths.includes('/title'));
  assert.ok(paths.includes('/starts_at'));
  assert.ok(paths.includes('/ends_at'));
  assert.ok(paths.includes('/time_zone'));
  assert.ok(paths.includes('/location'));
  assert.ok(paths.includes('/organizer'));
  assert.ok(paths.includes('/image'));
  assert.ok(paths.includes('/status'));
  assert.ok(!paths.includes('/registration'));

  const completeEvent = {
    $schema: 'https://openajang.nedpals.xyz/schema/0.1/event.json',
    openajang: '0.1' as const,
    type: 'event' as const,
    updated_at: '2026-11-03T12:00:00Z',
    ...extraction.candidate,
  };
  const valResult = validateSafe(completeEvent);
  assert.equal(valResult.valid, true, JSON.stringify(valResult.errors));
});

test('facebook provider: skips earlier unrelated nulls in shell and data structures', () => {
  const html = readFixture('facebook-earlier-nulls.html');
  const url = 'https://www.facebook.com/events/3552868275211333/';
  const extraction = parseFacebook(html, url);

  assert.equal(extraction.eventCount, 1);
  assert.equal(extraction.candidate.title, 'Frontend Architecture Summit');
  assert.equal(extraction.candidate.starts_at, '2026-11-21T09:00:00+08:00');
  assert.equal(extraction.candidate.ends_at, '2026-11-21T17:00:00+08:00');
  assert.equal(extraction.candidate.location?.type, 'physical');
  assert.equal(extraction.candidate.location?.physical?.name, 'Tech Center Auditorium');
  assert.equal(extraction.candidate.organizer?.name, 'Web Architecture Guild');
  assert.equal(extraction.candidate.image?.url, 'https://scontent.example/summit.png');

  // Timezone was UTC+08 (offset): candidate.time_zone omitted to protect IANA schema constraint, issue emitted
  assert.equal(extraction.candidate.time_zone, undefined);
  assert.ok(extraction.issues.some((i) => i.code === 'ambiguous_timezone'));
});

test('facebook provider: handles cancellation cleanly', () => {
  const html = readFixture('facebook-canceled.html');
  const url = 'https://www.facebook.com/events/4552868275211444/';
  const extraction = parseFacebook(html, url);

  assert.equal(extraction.eventCount, 1);
  assert.equal(extraction.candidate.status, 'cancelled');
  assert.equal(extraction.candidate.title, 'Annual Robotics Showcase');
  assert.equal(extraction.candidate.location?.physical?.name, 'Robotics Lab Hall');
  assert.equal(extraction.candidate.organizer?.name, 'Robotics Society');
});

test('facebook provider: handles online event setup and virtual attendance', () => {
  const html = readFixture('facebook-online.html');
  const url = 'https://www.facebook.com/events/5552868275211555/';
  const extraction = parseFacebook(html, url);

  assert.equal(extraction.eventCount, 1);
  assert.equal(extraction.candidate.location?.type, 'virtual');
  assert.equal(extraction.candidate.location?.virtual?.url, 'https://meet.example/ts-webinar');
  assert.equal(extraction.candidate.location?.virtual?.platform, 'THIRD_PARTY');
  assert.equal(extraction.candidate.time_zone, 'UTC');
});

test('facebook provider: recurring event series without target occurrence requests review', () => {
  const html = readFixture('facebook-recurring.html');
  const url = 'https://www.facebook.com/events/6552868275211666/';
  const extraction = parseFacebook(html, url);

  // One parent and two siblings make three events, which needs review.
  assert.ok(extraction.eventCount > 1);
  assert.ok(
    extraction.issues.some((i) => i.code === 'recurring_series_needs_review' && i.path === ''),
  );
});

test('facebook provider: recurring event series extracts only the targeted occurrence', () => {
  const html = readFixture('facebook-recurring.html');
  const url = 'https://www.facebook.com/events/6552868275211666/6552868275211777/';
  const extraction = parseFacebook(html, url);

  assert.equal(extraction.eventCount, 1);
  assert.equal(
    extraction.candidate.url,
    'https://www.facebook.com/events/6552868275211666/6552868275211777/',
  );
  assert.equal(extraction.candidate.id, 'https://www.facebook.com/events/6552868275211777/');
  assert.equal(
    extraction.candidate.series?.id,
    'https://www.facebook.com/events/6552868275211666/',
  );
  assert.equal(extraction.candidate.starts_at, '2026-11-28T09:00:00+08:00');
  assert.equal(extraction.candidate.ends_at, '2026-11-28T13:00:00+08:00');
});

test('facebook provider: missing details preserves rules (coordinates, timezone, author-not-organizer)', () => {
  const html = readFixture('facebook-missing-details.html');
  const url = 'https://www.facebook.com/events/7552868275211999/';
  const extraction = parseFacebook(html, url);

  assert.equal(extraction.eventCount, 1);

  // Missing coordinates does not imply online
  assert.equal(extraction.candidate.location?.type, 'physical');
  assert.equal(extraction.candidate.location?.physical?.name, 'Community Hall');
  assert.equal(extraction.candidate.location?.physical?.coordinates, undefined);

  // Missing timezone: epoch instant is absolute UTC, warning issue emitted (not blocking)
  assert.equal(extraction.candidate.time_zone, undefined);
  assert.ok(extraction.candidate.starts_at?.endsWith('Z'));
  const tzIssue = extraction.issues.find((i) => i.code === 'missing_timezone');
  assert.ok(tzIssue && tzIssue.severity === 'warning');

  // Never use page/post author as organizer: candidate.organizer is undefined and blocking issue added
  assert.equal(extraction.candidate.organizer, undefined);
  assert.ok(extraction.issues.some((i) => i.code === 'missing_organizer'));

  // Photo web page URL without image URI is not used as candidate.image
  assert.equal(extraction.candidate.image, undefined);

  assert.equal(extraction.candidate.description, undefined);
  assert.equal(extraction.candidate.ends_at, undefined);
});

test('facebook provider: blocked login wall returns eventCount 0 and blocking issue', () => {
  const html = readFixture('facebook-blocked.html');
  const url = 'https://www.facebook.com/events/8888888888888888/';
  const extraction = parseFacebook(html, url);

  assert.equal(extraction.eventCount, 0);
  assert.ok(
    extraction.issues.some(
      (i) => i.code === 'facebook_blocked' && i.path === '' && i.severity === 'blocking',
    ),
  );
  assert.equal(extraction.evidence.length, 0);
});

test('facebook provider: missing content returns eventCount 0 and event_not_found', () => {
  const html =
    "<html><head><title>Page Not Found</title></head><body>This content isn't available right now.</body></html>";
  const url = 'https://www.facebook.com/events/9999999999999999/';
  const extraction = parseFacebook(html, url);

  assert.equal(extraction.eventCount, 0);
  assert.ok(
    extraction.issues.some(
      (i) => i.code === 'event_not_found' && i.path === '' && i.severity === 'blocking',
    ),
  );
});

test('facebook provider: fallback to schema.org JSON-LD when Comet scripts are absent', () => {
  const html = readFixture('facebook-jsonld.html');
  const url = 'https://www.facebook.com/events/8552868275211000/';
  const extraction = parseFacebook(html, url);

  assert.equal(extraction.eventCount, 1);
  assert.equal(extraction.candidate.title, 'Open Science Symposium');
  assert.equal(extraction.candidate.starts_at, '2026-11-21T09:00:00+08:00');
  assert.equal(extraction.candidate.ends_at, '2026-11-21T17:00:00+08:00');
  assert.equal(extraction.candidate.status, 'scheduled');
  assert.equal(extraction.candidate.location?.type, 'physical');
  assert.equal(extraction.candidate.location?.physical?.name, 'Science Complex Auditorium');
  assert.equal(extraction.candidate.location?.physical?.address?.street, '456 University Ave');
  assert.equal(extraction.candidate.location?.physical?.address?.locality, 'Quezon City');
  assert.equal(extraction.candidate.location?.physical?.address?.country, 'PH');
  assert.deepEqual(extraction.candidate.location?.physical?.coordinates, {
    latitude: 14.6537,
    longitude: 121.0685,
  });
  assert.equal(extraction.candidate.organizer?.name, 'National Open Science Network');
  assert.equal(extraction.candidate.image?.url, 'https://scontent.example/symposium_banner.jpg');
});

test('findJsonInString unit tests: handles quotes, backslashes, whitespace, and null tracking', () => {
  const s1 = '{"data": {"msg": "hello \\"world\\""}}';
  const res1 = findJsonInString(s1, 'data');
  assert.deepEqual(res1.jsonData, { msg: 'hello "world"' });

  const s2 = '{"data": {"path": "C:\\\\docs"}}';
  const res2 = findJsonInString(s2, 'data');
  assert.deepEqual(res2.jsonData, { path: 'C:\\docs' });

  const s3 = '{"data":   \n  {"val": 42}}';
  const res3 = findJsonInString(s3, 'data');
  assert.deepEqual(res3.jsonData, { val: 42 });

  const s4 = '[{"data": null}, {"data": {"found": true}}]';
  const res4 = findJsonInString(s4, 'data', (c) => Boolean(c?.found));
  assert.deepEqual(res4.jsonData, { found: true });

  const s5 = '{"event_place": null}';
  const res5 = findJsonInString(s5, 'event_place', (c) => Boolean(c?.name));
  assert.equal(res5.jsonData, null);
  assert.ok(res5.startIndex >= 0);

  const s6 = '{"other_key": 123}';
  const res6 = findJsonInString(s6, 'event_place');
  assert.equal(res6.jsonData, null);
  assert.equal(res6.startIndex, -1);
});

test('extractEventIdsFromUrl: handles various URL shapes', () => {
  assert.deepEqual(extractEventIdsFromUrl('https://www.facebook.com/events/2552868275211222/'), {
    primaryId: '2552868275211222',
    occurrenceId: null,
  });
  assert.deepEqual(
    extractEventIdsFromUrl('https://www.facebook.com/events/1137956700212933/1137956706879599/'),
    {
      primaryId: '1137956700212933',
      occurrenceId: '1137956706879599',
    },
  );
  assert.deepEqual(
    extractEventIdsFromUrl(
      'https://www.facebook.com/events/shark-tank-pub/80s-night/2416437368638666/',
    ),
    {
      primaryId: '2416437368638666',
      occurrenceId: null,
    },
  );
  assert.deepEqual(extractEventIdsFromUrl('https://m.facebook.com/events/98765432109876/'), {
    primaryId: '98765432109876',
    occurrenceId: null,
  });
  assert.deepEqual(
    extractEventIdsFromUrl(
      'https://www.facebook.com/events/1137956700212933/?event_time_id=1137956706879599',
    ),
    {
      primaryId: '1137956700212933',
      occurrenceId: '1137956706879599',
    },
  );
  // Long numeric URL suffix for photos is not misread as occurrence
  assert.deepEqual(
    extractEventIdsFromUrl(
      'https://www.facebook.com/events/1137956700212933/photos/1137956706879599/',
    ),
    {
      primaryId: '1137956700212933',
      occurrenceId: null,
    },
  );
});

test('time utilities: timezone validation and offset calculations', () => {
  assert.equal(isValidIanaTimeZone('Asia/Manila'), true);
  assert.equal(isValidIanaTimeZone('UTC'), true);
  assert.equal(isValidIanaTimeZone('America/New_York'), true);
  assert.equal(isValidIanaTimeZone('UTC+08'), false);
  assert.equal(isValidIanaTimeZone('+08:00'), false);
  assert.equal(isValidIanaTimeZone('Invalid/Zone'), false);

  const d = new Date(1795222800 * 1000); // 2026-11-21 01:00 UTC
  assert.equal(parseOffsetMinutes('UTC+08', d), 480);
  assert.equal(parseOffsetMinutes('UTC-05:00', d), -300);
  assert.equal(parseOffsetMinutes('Asia/Manila', d), 480);
  assert.equal(parseOffsetMinutes('UTC', d), 0);

  assert.equal(formatTimestampWithOffset(1795222800, 480), '2026-11-21T09:00:00+08:00');
  assert.equal(formatTimestampWithOffset(1795222800, 0), '2026-11-21T01:00:00Z');
  assert.equal(formatTimestampWithOffset(1795222800, null), '2026-11-21T01:00:00Z');
});

test('facebook provider: multi-event payload isolates scoped fields and flags orphan fragments as ambiguous', () => {
  // Payload has target event 111111111111 and unrelated event 999999999999
  const html = `
    <script>{"event": {"id": "111111111111", "name": "Target Meetup", "start_timestamp": 1795222800, "event_place": {"name": "Target Hall"}}}</script>
    <script>{"event": {"id": "999999999999", "name": "Unrelated Gala", "start_timestamp": 1796112000, "event_place": {"name": "Unrelated Ballroom"}}}</script>
    <script>{"event_description": {"text": "Orphan description that cannot be assigned"}}</script>
    <script>{"event_hosts_that_can_view_guestlist": [{"name": "Orphan Hosts"}]}</script>
  `;
  const res = parseFacebook(html, 'https://www.facebook.com/events/111111111111/');

  assert.equal(res.candidate.title, 'Target Meetup');
  // Keep the unrelated event's venue out of the candidate.
  assert.equal(res.candidate.location?.physical?.name, 'Target Hall');
  // Orphan description and hosts cannot be assigned because unrelated event 999999999999 coexists:
  assert.equal(res.candidate.description, undefined);
  assert.ok(
    res.issues.some(
      (i) =>
        i.code === 'ambiguous_event_data' && i.path === '/description' && i.severity === 'blocking',
    ),
  );
  assert.ok(
    res.issues.some(
      (i) =>
        i.code === 'ambiguous_event_data' && i.path === '/organizer' && i.severity === 'blocking',
    ),
  );
});

test('facebook provider: timeData never falls back to another startTimestamp', () => {
  const html = `
    <script>{"event": {"id": "111111111111", "name": "Target Event", "start_timestamp": 1795222800}}</script>
    <script>{"event": {"id": "999999999999", "name": "Unrelated Event", "start_timestamp": 1796112000}}</script>
    <script>{"data": {"start_timestamp": 1796112000, "end_timestamp": 1796126400, "tz_display_name": "America/New_York"}}</script>
  `;
  const res = parseFacebook(html, 'https://www.facebook.com/events/111111111111/');

  // Target event start timestamp is 1795222800; data has 1796112000.
  // A fragment with a different startTimestamp belongs to another event.
  assert.equal(res.candidate.ends_at, undefined);
  assert.equal(res.candidate.time_zone, undefined);
  assert.ok(res.candidate.starts_at?.endsWith('Z'));
});

test('facebook provider: recurring selected sibling identifies occurrence URL and derives separate DST offsets', () => {
  // DST in US ends Nov 1, 2026:
  // 1793462400 is 2026-10-31 16:00 UTC -> EDT (UTC-4)
  // 1793635200 is 2026-11-02 16:00 UTC -> EST (UTC-5)
  const html = `
    <script>{"event": {
      "id": "100000000001",
      "name": "Recurring Conference Series",
      "start_timestamp": 1793462400,
      "event_place": {"name": "Convention Center"},
      "event_hosts_that_can_view_guestlist": [{"name": "Tech Corp"}],
      "comet_neighboring_siblings": [
        {"id": "100000000002", "start_timestamp": 1793462400, "end_timestamp": 1793635200, "name": "Occurrence Across DST"}
      ]
    }}</script>
    <script>{"data": {"start_timestamp": 1793462400, "tz_display_name": "America/New_York"}}</script>
  `;
  const res = parseFacebook(html, 'https://www.facebook.com/events/100000000001/100000000002/');

  assert.equal(res.eventCount, 1);
  assert.equal(res.candidate.url, 'https://www.facebook.com/events/100000000001/100000000002/');
  assert.equal(res.candidate.id, 'https://www.facebook.com/events/100000000002/');
  assert.equal(res.candidate.title, 'Occurrence Across DST');
  // Starts in EDT (-04:00)
  assert.ok(res.candidate.starts_at?.endsWith('-04:00'));
  // Ends in EST (-05:00) after the DST transition.
  assert.ok(res.candidate.ends_at?.endsWith('-05:00'));
});

test('facebook provider: parent ID in URL does not match a sibling as target', () => {
  // HTML only has a sibling whose parent_id is 111111111111, but the sibling id is 222222222222
  const html = `
    <script>{"event": {"id": "222222222222", "name": "Sibling Only", "start_timestamp": 1795222800, "parent_if_exists_or_self": {"id": "111111111111"}}}</script>
  `;
  const res = parseFacebook(html, 'https://www.facebook.com/events/111111111111/');

  assert.equal(res.eventCount, 0);
  assert.ok(res.issues.some((i) => i.code === 'event_not_found'));
});

test('facebook provider: JSON-LD fallback handles postponed, rescheduled, and does not invent scheduled', () => {
  const postponedHtml = `
    <script type="application/ld+json">
    {"@type": "Event", "name": "Postponed Event", "startDate": "2026-11-21T09:00:00Z", "eventStatus": "https://schema.org/EventPostponed", "location": {"@type": "Place", "name": "Hall"}}
    </script>
  `;
  const res1 = parseFacebook(postponedHtml, 'https://www.facebook.com/events/12345678/');
  assert.equal(res1.candidate.status, 'postponed');

  const rescheduledHtml = `
    <script type="application/ld+json">
    {"@type": "Event", "name": "Rescheduled Event", "startDate": "2026-11-21T09:00:00Z", "eventStatus": "EventRescheduled", "location": {"@type": "Place", "name": "Hall"}}
    </script>
  `;
  const res2 = parseFacebook(rescheduledHtml, 'https://www.facebook.com/events/12345678/');
  assert.equal(res2.candidate.status, 'rescheduled');

  // With no source status, leave the default to the resolver and emit no status evidence.
  const absentStatusHtml = `
    <script type="application/ld+json">
    {"@type": "Event", "name": "Undecided Event", "startDate": "2026-11-21T09:00:00Z", "location": {"@type": "Place", "name": "Hall"}}
    </script>
  `;
  const res3 = parseFacebook(absentStatusHtml, 'https://www.facebook.com/events/12345678/');
  assert.equal(res3.candidate.status, undefined);
  assert.ok(!res3.evidence.some((e) => e.path === '/status'));
});

test('facebook provider: JSON-LD recognizes VirtualLocation without attendance mode and rejects empty location', () => {
  const virtualHtml = `
    <script type="application/ld+json">
    {"@type": "Event", "name": "Online Webinar", "startDate": "2026-11-21T09:00:00Z", "location": {"@type": "VirtualLocation", "url": "https://stream.example/live"}}
    </script>
  `;
  const res1 = parseFacebook(virtualHtml, 'https://www.facebook.com/events/12345678/');
  assert.equal(res1.candidate.location?.type, 'virtual');
  assert.equal(res1.candidate.location?.virtual?.url, 'https://stream.example/live');

  // Unknown {} location is not treated as physical and raises unknown_attendance_mode
  const emptyLocHtml = `
    <script type="application/ld+json">
    {"@type": "Event", "name": "Unannounced Venue Event", "startDate": "2026-11-21T09:00:00Z", "location": {}}
    </script>
  `;
  const res2 = parseFacebook(emptyLocHtml, 'https://www.facebook.com/events/12345678/');
  assert.equal(res2.candidate.location, undefined);
  assert.ok(res2.issues.some((i) => i.code === 'unknown_attendance_mode'));
});

test('facebook provider: JSON-LD strips HTML markup from description and handles multiple events', () => {
  const html = `
    <script type="application/ld+json">
    [
      {"@type": "Event", "url": "https://www.facebook.com/events/11111111/", "name": "Event One", "description": "<p>Welcome to <b>Tech Day</b> &amp; enjoy &lt;coding&gt;!</p>", "location": {"name": "Hall 1"}},
      {"@type": "Event", "url": "https://www.facebook.com/events/22222222/", "name": "Event Two", "location": {"name": "Hall 2"}}
    ]
    </script>
  `;
  // Target 11111111 explicitly selects matching event and strips markup
  const res1 = parseFacebook(html, 'https://www.facebook.com/events/11111111/');
  assert.equal(res1.eventCount, 1);
  assert.equal(res1.candidate.title, 'Event One');
  assert.equal(res1.candidate.description, 'Welcome to Tech Day & enjoy <coding>!');

  // Non-matching target with multiple events yields review
  const res2 = parseFacebook(html, 'https://www.facebook.com/events/33333333/');
  assert.equal(res2.eventCount, 2);
  assert.ok(res2.issues.some((i) => i.code === 'multiple_events'));
});

test('facebook provider: boolean strings "false" do not cause cancellation or online inference', () => {
  assert.equal(parseBoolean('false'), false);
  assert.equal(parseBoolean('true'), true);
  assert.equal(parseBoolean(false), false);
  assert.equal(parseBoolean(true), true);
  assert.equal(parseBoolean(0), false);
  assert.equal(parseBoolean(1), true);

  const html = `
    <script>{"event": {
      "id": "12345678",
      "name": "False Flag Event",
      "is_canceled": "false",
      "is_online": "false",
      "start_timestamp": 1795222800,
      "event_place": {"name": "Physical Hall"},
      "event_hosts_that_can_view_guestlist": [{"name": "Organizer"}]
    }}</script>
  `;
  const res = parseFacebook(html, 'https://www.facebook.com/events/12345678/');

  assert.equal(res.candidate.status, 'scheduled');
  assert.equal(res.candidate.location?.type, 'physical');
});

test('facebook provider: absent is_canceled does not emit false source evidence', () => {
  const html = `
    <script>{"event": {
      "id": "12345678",
      "name": "Unspecified Status Event",
      "start_timestamp": 1795222800,
      "event_place": {"name": "Physical Hall"},
      "event_hosts_that_can_view_guestlist": [{"name": "Organizer"}]
    }}</script>
  `;
  const res = parseFacebook(html, 'https://www.facebook.com/events/12345678/');

  assert.equal(res.candidate.status, undefined);
  assert.ok(!res.evidence.some((e) => e.path === '/status'));
});

test('facebook provider: findJsonInString handles whitespace before colon and nested wrappers', () => {
  const s1 =
    '{"event"   :   {"id": "ws-event", "name": "Whitespace Event", "start_timestamp": 1795222800}}';
  const res1 = findJsonInString(s1, 'event', (c) => c?.id === 'ws-event');
  assert.equal(res1.jsonData?.name, 'Whitespace Event');

  const s2 = `
    {"event": {
      "wrapper": {
        "event": {"id": "target-nested", "name": "Inner Event", "start_timestamp": 1795222800}
      }
    }}
  `;
  const res2 = findJsonInString(s2, 'event', (c) => c?.id === 'target-nested');
  assert.equal(res2.jsonData?.name, 'Inner Event');
});

test('facebook provider: pure parser never throws on malformed types', () => {
  const malformedHtml = `
    <script>{"event": {
      "id": "12345678",
      "name": 12345,
      "start_timestamp": "not-a-number",
      "is_online": null,
      "is_canceled": {},
      "cover_media_renderer": "invalid-string",
      "event_place": {
        "name": 999,
        "location": {"latitude": "invalid", "reverse_geocode": {"country_alpha_two": {"object": true}}}
      },
      "event_hosts_that_can_view_guestlist": "not-an-array"
    }}</script>
  `;

  assert.doesNotThrow(() => {
    const res = parseFacebook(malformedHtml, 'https://www.facebook.com/events/12345678/');
    assert.ok(res);
    assert.equal(res.eventCount, 1);
  });
});

test('facebook provider: canonical URL matches target Facebook ID and ignores arbitrary source URL', () => {
  const html = `
    <script>{"event": {
      "id": "12345678",
      "name": "Canonical Test",
      "url": "http://malicious.example/phish?track=1",
      "start_timestamp": 1795222800
    }}</script>
  `;
  const res = parseFacebook(html, 'https://www.facebook.com/events/12345678/');

  assert.equal(res.candidate.url, 'https://www.facebook.com/events/12345678/');
  assert.equal(res.candidate.id, 'https://www.facebook.com/events/12345678/');
});

function facebookPayload(opts: { end?: number; hostUrl?: string }): string {
  const event = {
    id: '1767145084336466',
    name: 'Cebu Tech Night',
    start_timestamp: 1791594000,
    ...(opts.end ? { end_timestamp: opts.end } : {}),
    tz_display_name: 'Asia/Manila',
    is_canceled: false,
    event_place: { name: 'Hub', id: '555', url: 'https://m.facebook.com/hub' },
    online_event_setup: { third_party_url: 'https://meet.example.org/x', type: 'OTHER' },
    event_hosts_that_can_view_guestlist: [
      { id: '77', name: 'Cebu Tech Communities', url: opts.hostUrl },
    ],
    cover_media_renderer: {
      cover_photo: { photo: { image: { uri: 'https://scontent.xx.fbcdn.net/a.jpg' } } },
    },
  };
  return `<html><script>${JSON.stringify({ event })}</script></html>`;
}

for (const host of ['web.facebook.com', 'm.facebook.com', 'facebook.com', 'www.facebook.com']) {
  test(`facebook provider: ${host} URL yields canonical www host everywhere`, () => {
    const extraction = parseFacebook(
      facebookPayload({ hostUrl: `https://${host}/cebutechcommunities` }),
      `https://${host}/events/1767145084336466`,
    );
    const { candidate } = extraction;
    assert.equal(candidate.url, 'https://www.facebook.com/events/1767145084336466/');
    assert.equal(candidate.id, 'https://www.facebook.com/events/1767145084336466/');
    assert.equal(candidate.organizer?.url, 'https://www.facebook.com/cebutechcommunities');
    assert.equal(candidate.organizer?.id, 'https://www.facebook.com/cebutechcommunities');
    assert.equal(candidate.location?.physical?.url, 'https://www.facebook.com/hub');
    assert.equal(candidate.location?.virtual?.url, 'https://meet.example.org/x');
  });
}

test('facebook provider: non-Facebook organizer and image hosts are untouched', () => {
  const extraction = parseFacebook(
    facebookPayload({ hostUrl: 'https://example.org/web.facebook.com/x' }),
    'https://web.facebook.com/events/1767145084336466',
  );
  assert.equal(extraction.candidate.organizer?.url, 'https://example.org/web.facebook.com/x');
  assert.equal(extraction.candidate.image?.url, 'https://scontent.xx.fbcdn.net/a.jpg');
});

test('facebook provider: missing end timestamp adds a non-blocking warning and no ends_at', () => {
  const extraction = parseFacebook(
    facebookPayload({ hostUrl: 'https://web.facebook.com/cebutechcommunities' }),
    'https://web.facebook.com/events/1767145084336466',
  );
  assert.equal(extraction.candidate.ends_at, undefined);
  const issue = extraction.issues.find((i) => i.code === 'missing_end_time');
  assert.equal(issue?.severity, 'warning');
  assert.equal(issue?.path, '/ends_at');
  assert.equal(
    extraction.issues.some((i) => i.severity === 'blocking'),
    false,
  );
});

test('facebook provider: an end timestamp suppresses the missing end warning', () => {
  const extraction = parseFacebook(
    facebookPayload({ end: 1791601200, hostUrl: 'https://www.facebook.com/cebutechcommunities' }),
    'https://www.facebook.com/events/1767145084336466/',
  );
  assert.ok(extraction.candidate.ends_at);
  assert.equal(
    extraction.issues.some((i) => i.code === 'missing_end_time'),
    false,
  );
});
