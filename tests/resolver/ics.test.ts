import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createResolver } from '../../src/resolver/core.js';
import { createDefaultProviders } from '../../src/resolver/defaults.js';
import { fetchPublicPage } from '../../src/resolver/http.js';
import {
  assertCompatibleDestination,
  createProviderRegistry,
  type ProviderRegistry,
} from '../../src/resolver/registry.js';
import { findLinkedCalendars } from '../../src/resolver/providers/website/parser.js';
import { parseIcs } from '../../src/resolver/providers/ics/parser.js';
import type { PageFetcher } from '../../src/resolver/types.js';

function createTestPageFetcher(options: {
  registry: ProviderRegistry;
  fetch: typeof globalThis.fetch;
  maxBytes?: number;
}): PageFetcher {
  return async (initialUrl: string) => {
    const initial = options.registry.classifyUrl(initialUrl);
    return fetchPublicPage(initialUrl, {
      maxBytes: options.maxBytes,
      dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
      validateUrl(hopUrl) {
        assertCompatibleDestination(initial, options.registry.classifyUrl(hopUrl));
      },
      async requestHandler(reqUrl) {
        const res = await options.fetch(reqUrl.toString());
        const headers: Record<string, string | undefined> = {};
        res.headers.forEach((value, key) => {
          headers[key.toLowerCase()] = value;
        });
        return {
          statusCode: res.status,
          headers,
          body: await res.text(),
        };
      },
    });
  };
}

const fixturesDir = path.resolve(import.meta.dirname, 'fixtures');
const fixture = (name: string) => fs.readFileSync(path.join(fixturesDir, name), 'utf-8');
const feedUrl = 'https://example.org/calendar/event.ics';
const now = () => new Date('2026-11-03T12:00:00Z');

function ics(...lines: string[]): string {
  return ['BEGIN:VCALENDAR', 'VERSION:2.0', ...lines, 'END:VCALENDAR'].join('\r\n');
}

function vevent(...lines: string[]): string {
  return ics('BEGIN:VEVENT', ...lines, 'END:VEVENT');
}

const codes = (issues: { code: string }[]) => issues.map((i) => i.code);

test('ICS parser', async (t) => {
  await t.test('maps the standard fixture with unfolding, unescaping and evidence', () => {
    const r = parseIcs(fixture('ics-standard.ics'), feedUrl);
    assert.equal(r.eventCount, 1);
    assert.equal(r.candidate.title, 'Community Meetup, Autumn Edition');
    assert.equal(
      r.candidate.description,
      'Talks and food.\nBring a friend; all welcome.\nSecond line is folded across two physical lines.',
    );
    assert.equal(r.candidate.starts_at, '2026-12-01T18:00:00+08:00');
    assert.equal(r.candidate.ends_at, '2026-12-01T21:00:00+08:00');
    assert.equal(r.candidate.time_zone, 'Asia/Manila');
    assert.equal(r.candidate.status, 'scheduled');
    assert.equal(r.candidate.url, 'https://example.org/events/autumn-meetup');
    assert.equal(r.candidate.updated_at, '2026-10-20T09:15:00Z');
    assert.equal(
      r.candidate.extensions?.['xyz.nedpals.lintas:ics-uid-v1'],
      'evt-2026-community-meetup@example.org',
    );
    assert.deepEqual(r.candidate.organizer, { name: 'Example Community' });
    assert.deepEqual(r.candidate.location, {
      type: 'physical',
      physical: {
        name: 'Creative Hub, 5th Floor',
        coordinates: { latitude: 14.5547, longitude: 121.0244 },
      },
    });
    assert.ok(r.issues.every((i) => i.severity === 'warning'));
    const start = r.evidence.find((e) => e.path === '/starts_at');
    assert.equal(start?.locator, `${feedUrl}#DTSTART`);
    assert.equal(start?.excerpt, 'DTSTART;TZID=Asia/Manila:20261201T180000');
  });

  await t.test('ignores nested VALARM properties', () => {
    const r = parseIcs(fixture('ics-standard.ics'), feedUrl);
    assert.ok(!r.candidate.description?.includes('Reminder alarm'));
  });

  await t.test('keeps UTC instants and notes the unknown civil zone', () => {
    const r = parseIcs(
      vevent('SUMMARY:UTC', 'DTSTART:20261201T100000Z', 'DTEND:20261201T110000Z'),
      feedUrl,
    );
    assert.equal(r.candidate.starts_at, '2026-12-01T10:00:00Z');
    assert.equal(r.candidate.ends_at, '2026-12-01T11:00:00Z');
    assert.equal(r.candidate.time_zone, undefined);
    assert.ok(codes(r.issues).includes('missing_timezone'));
  });

  await t.test('resolves the offset per instant across DST', () => {
    const r = parseIcs(
      vevent(
        'SUMMARY:DST',
        'DTSTART;TZID=America/New_York:20261101T000000',
        'DTEND;TZID=America/New_York:20261101T030000',
      ),
      feedUrl,
    );
    assert.equal(r.candidate.starts_at, '2026-11-01T00:00:00-04:00');
    assert.equal(r.candidate.ends_at, '2026-11-01T03:00:00-05:00');
  });

  await t.test('keeps floating time as written and warns', () => {
    const r = parseIcs(vevent('SUMMARY:Float', 'DTSTART:20261201T180000'), feedUrl);
    assert.equal(r.candidate.starts_at, '2026-12-01T18:00:00');
    assert.equal(r.candidate.time_zone, undefined);
    assert.ok(codes(r.issues).includes('ambiguous_timezone'));
  });

  await t.test('leaves an unknown TZID unset and warns', () => {
    const r = parseIcs(
      vevent('SUMMARY:Odd', 'DTSTART;TZID=Eastern Standard Time:20261201T180000'),
      feedUrl,
    );
    assert.equal(r.candidate.starts_at, '2026-12-01T18:00:00');
    assert.equal(r.candidate.time_zone, undefined);
    const issue = r.issues.find((i) => i.code === 'ambiguous_timezone');
    assert.equal(issue?.params?.tzid, 'Eastern Standard Time');
  });

  await t.test('reads vendor-prefixed TZIDs', () => {
    const r = parseIcs(
      vevent('SUMMARY:Prefixed', 'DTSTART;TZID=/mozilla.org/20050126_1/Asia/Tokyo:20261201T180000'),
      feedUrl,
    );
    assert.equal(r.candidate.starts_at, '2026-12-01T18:00:00+09:00');
    assert.equal(r.candidate.time_zone, 'Asia/Tokyo');
  });

  await t.test('does not pick an offset for a skipped local time', () => {
    const r = parseIcs(
      vevent('SUMMARY:Gap', 'DTSTART;TZID=America/New_York:20260308T023000'),
      feedUrl,
    );
    assert.equal(r.candidate.starts_at, '2026-03-08T02:30:00');
    assert.equal(r.candidate.time_zone, 'America/New_York');
    assert.ok(codes(r.issues).includes('ambiguous_timezone'));
  });

  await t.test('keeps all-day events as dates with an inclusive last day', () => {
    const single = parseIcs(
      vevent('SUMMARY:Day', 'DTSTART;VALUE=DATE:20261201', 'DTEND;VALUE=DATE:20261202'),
      feedUrl,
    );
    assert.equal(single.candidate.starts_at, '2026-12-01');
    assert.equal(single.candidate.ends_at, undefined);

    const multi = parseIcs(
      vevent('SUMMARY:Days', 'DTSTART;VALUE=DATE:20261230', 'DTEND;VALUE=DATE:20270103'),
      feedUrl,
    );
    assert.equal(multi.candidate.starts_at, '2026-12-30');
    assert.equal(multi.candidate.ends_at, '2027-01-02');
    assert.ok(codes(multi.issues).includes('all_day_end_adjusted'));
  });

  await t.test('computes the end from DURATION', () => {
    const r = parseIcs(
      vevent('SUMMARY:Dur', 'DTSTART:20261201T100000Z', 'DURATION:PT1H30M'),
      feedUrl,
    );
    assert.equal(r.candidate.ends_at, '2026-12-01T11:30:00Z');
    assert.equal(r.evidence.find((e) => e.path === '/ends_at')?.excerpt, 'DURATION:PT1H30M');
  });

  await t.test('maps CANCELLED and keeps TENTATIVE scheduled with a warning', () => {
    const cancelled = parseIcs(
      vevent('SUMMARY:X', 'DTSTART:20261201T100000Z', 'STATUS:CANCELLED'),
      feedUrl,
    );
    assert.equal(cancelled.candidate.status, 'cancelled');
    const tentative = parseIcs(
      vevent('SUMMARY:X', 'DTSTART:20261201T100000Z', 'STATUS:TENTATIVE'),
      feedUrl,
    );
    assert.equal(tentative.candidate.status, 'scheduled');
    assert.ok(codes(tentative.issues).includes('tentative_status'));
    const none = parseIcs(vevent('SUMMARY:X', 'DTSTART:20261201T100000Z'), feedUrl);
    assert.equal(none.candidate.status, undefined);
  });

  await t.test('uses a URI UID as the id and treats a URL LOCATION as virtual', () => {
    const r = parseIcs(
      vevent(
        'SUMMARY:X',
        'UID:urn:uuid:3f0c8a52-0000-4000-8000-000000000001',
        'DTSTART:20261201T100000Z',
        'LOCATION:https://meet.example.org/room',
      ),
      feedUrl,
    );
    assert.equal(r.candidate.id, 'urn:uuid:3f0c8a52-0000-4000-8000-000000000001');
    assert.deepEqual(r.candidate.location, {
      type: 'virtual',
      virtual: { url: 'https://meet.example.org/room' },
    });
  });

  await t.test('reports no location without inventing one', () => {
    const r = parseIcs(vevent('SUMMARY:X', 'DTSTART:20261201T100000Z'), feedUrl);
    assert.equal(r.candidate.location, undefined);
    assert.ok(codes(r.issues).includes('unknown_attendance_mode'));
  });

  await t.test('never exposes organizer email addresses', () => {
    const mailOnly = parseIcs(
      vevent('SUMMARY:X', 'DTSTART:20261201T100000Z', 'ORGANIZER:mailto:secret@example.org'),
      feedUrl,
    );
    const cnIsEmail = parseIcs(
      vevent(
        'SUMMARY:X',
        'DTSTART:20261201T100000Z',
        'ORGANIZER;CN=secret@example.org:mailto:secret@example.org',
      ),
      feedUrl,
    );
    const named = parseIcs(fixture('ics-standard.ics'), feedUrl);
    for (const r of [mailOnly, cnIsEmail, named]) {
      assert.ok(!JSON.stringify(r).includes('organizer@example.org'));
      assert.ok(!JSON.stringify(r).includes('secret@example.org'));
      assert.ok(!JSON.stringify(r).includes('mailto'));
    }
    assert.equal(mailOnly.candidate.organizer, undefined);
    assert.ok(codes(mailOnly.issues).includes('organizer_name_missing'));
    assert.equal(cnIsEmail.candidate.organizer, undefined);
  });

  await t.test('blocks a missing or invalid DTSTART', () => {
    const missing = parseIcs(vevent('SUMMARY:X'), feedUrl);
    assert.equal(missing.candidate.starts_at, undefined);
    assert.ok(
      missing.issues.some((i) => i.code === 'missing_start_time' && i.severity === 'blocking'),
    );
    const invalid = parseIcs(vevent('SUMMARY:X', 'DTSTART:20261301T100000Z'), feedUrl);
    assert.ok(invalid.issues.some((i) => i.code === 'invalid_datetime_format'));
    const mismatch = parseIcs(vevent('SUMMARY:X', 'DTSTART;VALUE=DATE:20261201T100000Z'), feedUrl);
    assert.ok(mismatch.issues.some((i) => i.code === 'invalid_datetime_format'));
  });

  await t.test('reports several events without choosing one', () => {
    const r = parseIcs(fixture('ics-multi.ics'), feedUrl);
    assert.equal(r.eventCount, 2);
    assert.deepEqual(r.candidate, {});
    assert.ok(codes(r.issues).includes('multiple_events'));
  });

  await t.test('flags RRULE, RDATE and RECURRENCE-ID as recurring', () => {
    const rrule = parseIcs(fixture('ics-recurring.ics'), feedUrl);
    assert.equal(rrule.eventCount, 1);
    assert.ok(rrule.issues.some((i) => i.code === 'recurring_event' && i.severity === 'blocking'));
    for (const line of ['RDATE:20261208T100000Z', 'RECURRENCE-ID:20261208T100000Z']) {
      const r = parseIcs(vevent('SUMMARY:X', 'DTSTART:20261201T100000Z', line), feedUrl);
      assert.ok(codes(r.issues).includes('recurring_event'), line);
    }
  });

  await t.test('returns no event for non-calendar and event-less input', () => {
    for (const input of ['', 'hello', '<html></html>', ics('X-WR-CALNAME:Empty')]) {
      const r = parseIcs(input, feedUrl);
      assert.equal(r.eventCount, 0);
      assert.deepEqual(r.candidate, {});
    }
  });

  await t.test('accepts LF, bare CR and BOM input', () => {
    const lf = fixture('ics-linked-event.ics');
    assert.equal(parseIcs(lf, feedUrl).candidate.title, 'Open Day');
    assert.equal(parseIcs(lf.replace(/\n/g, '\r'), feedUrl).candidate.title, 'Open Day');
    assert.equal(parseIcs(`\uFEFF${lf}`, feedUrl).candidate.title, 'Open Day');
  });

  await t.test('flags unbalanced components and survives hostile nesting', () => {
    const open = parseIcs(
      'BEGIN:VCALENDAR\nBEGIN:VEVENT\nSUMMARY:X\nDTSTART:20261201T100000Z',
      feedUrl,
    );
    assert.ok(codes(open.issues).includes('malformed_icalendar'));
    const deep = parseIcs(`BEGIN:VCALENDAR\n${'BEGIN:X-Y\n'.repeat(5000)}`, feedUrl);
    assert.equal(deep.eventCount, 0);
  });

  await t.test('handles very large and odd input in linear time', () => {
    const huge = `${'A'.repeat(1_500_000)}\n ${'B'.repeat(100)}`;
    const started = Date.now();
    const r = parseIcs(
      vevent('SUMMARY:Big', 'DTSTART:20261201T100000Z', `DESCRIPTION:${huge}`),
      feedUrl,
    );
    assert.equal(r.eventCount, 1);
    assert.equal(r.candidate.description?.length, 1_500_100);
    assert.ok(r.evidence.find((e) => e.path === '/description')!.excerpt.length <= 150);

    const many = vevent(
      'SUMMARY:Many',
      'DTSTART:20261201T100000Z',
      ...Array.from({ length: 50_000 }, (_, i) => `X-PROP-${i}:v`),
    );
    assert.equal(parseIcs(many, feedUrl).eventCount, 1);
    parseIcs('\u0000\uFFFF::;;;==\n:\n;\nBEGIN\nEND:\n', feedUrl);
    assert.ok(Date.now() - started < 5000);
  });

  await t.test('keeps quoted parameter values containing colons and semicolons', () => {
    const r = parseIcs(
      vevent(
        'SUMMARY:X',
        'DTSTART:20261201T100000Z',
        'ORGANIZER;CN="Doe; Jane: Host":mailto:j@example.org',
      ),
      feedUrl,
    );
    assert.deepEqual(r.candidate.organizer, { name: 'Doe; Jane: Host' });
  });
});

const calendarPage = (
  html: string,
  finalUrl = feedUrl,
  contentType = 'text/calendar; charset=utf-8',
) => ({
  html,
  finalUrl,
  contentType,
});

function resolverFor(pages: Record<string, ReturnType<typeof calendarPage> | Error>) {
  const requested: string[] = [];
  const fetchPage: PageFetcher = async (url) => {
    requested.push(url);
    const page = pages[url];
    if (!page) throw new Error(`unexpected fetch ${url}`);
    if (page instanceof Error) throw page;
    return page;
  };
  return {
    requested,
    resolver: createResolver({ providers: createDefaultProviders(), fetchPage, now }),
  };
}

test('ICS provider through createResolver', async (t) => {
  await t.test('resolves the standard calendar through the ics provider', async () => {
    const { resolver } = resolverFor({ [feedUrl]: calendarPage(fixture('ics-standard.ics')) });
    const result = await resolver.resolveUrl(feedUrl);
    assert.equal(result.outcome, 'ready');
    assert.equal(result.sources[0].platform, 'ics');
    assert.equal(result.sources[0].kind, 'event');
  });

  await t.test('reaches ready when every required field is present', async () => {
    const body = vevent(
      'SUMMARY:Ready',
      'UID:urn:uuid:3f0c8a52-0000-4000-8000-000000000002',
      'DTSTART;TZID=Asia/Manila:20261201T180000',
      'DTEND;TZID=Asia/Manila:20261201T200000',
      'LOCATION:Creative Hub',
      'ORGANIZER;CN=Org:mailto:o@example.org',
      'LAST-MODIFIED:20261020T091500Z',
    );
    const { resolver } = resolverFor({ [feedUrl]: calendarPage(body) });
    const result = await resolver.resolveUrl(feedUrl);
    assert.equal(result.outcome, 'ready');
    if (result.outcome !== 'ready') return;
    assert.equal(result.event.starts_at, '2026-12-01T18:00:00+08:00');
    assert.equal(result.event.time_zone, 'Asia/Manila');
    assert.equal(result.event.id, 'urn:uuid:3f0c8a52-0000-4000-8000-000000000002');
    assert.equal(result.event.updated_at, '2026-10-20T09:15:00Z');
    assert.equal(result.event.url, feedUrl);
    assert.ok(!JSON.stringify(result).includes('o@example.org'));
  });

  await t.test('marks cancelled events', async () => {
    const body = vevent(
      'SUMMARY:Gone',
      'DTSTART:20261201T100000Z',
      'STATUS:CANCELLED',
      'LOCATION:Hall',
      'ORGANIZER;CN=Org:mailto:o@example.org',
    );
    const { resolver } = resolverFor({ [feedUrl]: calendarPage(body) });
    const result = await resolver.resolveUrl(feedUrl);
    assert.equal(result.outcome, 'ready');
    if (result.outcome === 'ready') assert.equal(result.event.status, 'cancelled');
  });

  await t.test('needs review for several events, recurrence and floating times', async () => {
    for (const [name, issue] of [
      ['ics-multi.ics', 'multiple_events'],
      ['ics-recurring.ics', 'recurring_event'],
    ]) {
      const { resolver } = resolverFor({ [feedUrl]: calendarPage(fixture(name)) });
      const result = await resolver.resolveUrl(feedUrl);
      assert.equal(result.outcome, 'needs_review', name);
      assert.ok(
        result.issues.some((i) => i.code === issue),
        name,
      );
    }
    const floating = vevent(
      'SUMMARY:F',
      'DTSTART:20261201T100000',
      'LOCATION:Hall',
      'ORGANIZER;CN=Org:mailto:o@example.org',
    );
    const { resolver } = resolverFor({ [feedUrl]: calendarPage(floating) });
    const result = await resolver.resolveUrl(feedUrl);
    assert.equal(result.outcome, 'needs_review');
    assert.ok(result.issues.some((i) => i.code === 'ambiguous_timezone'));
  });

  await t.test('reports an empty calendar as failed', async () => {
    const { resolver } = resolverFor({ [feedUrl]: calendarPage(ics('X-WR-CALNAME:Empty')) });
    const result = await resolver.resolveUrl(feedUrl);
    assert.equal(result.outcome, 'failed');
    if (result.outcome === 'failed') assert.equal(result.error.code, 'ERR_NO_EVENT_FOUND');
  });

  await t.test(
    'matches .ics and Google Calendar feed paths ahead of native and website',
    async () => {
      const google =
        'https://calendar.google.com/calendar/ical/abc%40group.calendar.google.com/public/basic.ics';
      const other = 'https://calendar.google.com/calendar/ical/abc/public/feed';
      const { resolver } = resolverFor({
        [google]: calendarPage(fixture('ics-linked-event.ics'), google),
        [other]: calendarPage(fixture('ics-linked-event.ics'), other),
      });
      assert.equal((await resolver.resolveUrl(google)).sources[0].platform, 'ics');
      assert.equal((await resolver.resolveUrl(other)).sources[0].platform, 'ics');
      const upper = 'https://example.org/CAL/Event.ICS?x=1';
      const second = resolverFor({ [upper]: calendarPage(fixture('ics-linked-event.ics'), upper) });
      assert.equal((await second.resolver.resolveUrl(upper)).sources[0].platform, 'ics');
    },
  );

  await t.test('declines an .ics URL that serves a web page', async () => {
    const html = '<html><head><meta property="og:title" content="Not a calendar" /></head></html>';
    const { resolver } = resolverFor({ [feedUrl]: calendarPage(html, feedUrl, 'text/html') });
    const result = await resolver.resolveUrl(feedUrl);
    assert.equal(result.sources[0].platform, 'website');
    assert.equal(result.outcome, 'needs_review');
  });

  await t.test('reads text/calendar served from a URL that does not end in .ics', async () => {
    const url = 'https://example.org/feeds/events';
    const { resolver } = resolverFor({ [url]: calendarPage(fixture('ics-linked-event.ics'), url) });
    const result = await resolver.resolveUrl(url);
    assert.equal(result.sources[0].platform, 'website');
    assert.equal(result.outcome === 'ready' || result.outcome === 'needs_review', true);
    if (result.outcome === 'ready') assert.equal(result.event.title, 'Open Day');
  });

  await t.test('is part of the default providers in the documented order', () => {
    const ids = createDefaultProviders().map((p) => p.id);
    assert.deepEqual(ids, ['luma', 'meetup', 'facebook', 'bevy', 'ics', 'native', 'website']);
  });
});

const pageUrl = 'https://example.org/events/open-day';
const linkedUrl = 'https://example.org/calendar/open-day.ics';
const htmlPage = (html: string) => ({ html, finalUrl: pageUrl, contentType: 'text/html' });

test('Website linked calendars', async (t) => {
  await t.test('finds alternate links before anchors, resolves them and ignores the rest', () => {
    assert.deepEqual(findLinkedCalendars(fixture('ics-linked-page.html'), pageUrl), [linkedUrl]);
    assert.deepEqual(findLinkedCalendars(fixture('ics-linked-anchor-page.html'), pageUrl), [
      'https://cal.example.org/open-day.ics',
      'https://cal.example.org/second.ics',
    ]);
    assert.deepEqual(
      findLinkedCalendars(
        '<a href="http://example.org/a.ics">a</a><a href="javascript:x.ics">b</a><a href="/notes.txt">c</a>',
        pageUrl,
      ),
      [],
    );
    assert.deepEqual(
      findLinkedCalendars(
        '<link rel="alternate" type="application/rss+xml" href="/feed.xml"><link rel="stylesheet" type="text/calendar" href="/x.ics">',
        pageUrl,
      ),
      [],
    );
  });

  await t.test('uses a linked calendar when the page has no JSON-LD', async () => {
    const { resolver, requested } = resolverFor({
      [pageUrl]: htmlPage(fixture('ics-linked-page.html')),
      [linkedUrl]: calendarPage(fixture('ics-linked-event.ics'), linkedUrl),
    });
    const result = await resolver.resolveUrl(pageUrl);
    assert.deepEqual(requested, [pageUrl, linkedUrl]);
    assert.equal(result.outcome, 'ready');
    if (result.outcome !== 'ready') return;
    assert.equal(result.sources[0].platform, 'website');
    assert.equal(result.event.title, 'Open Day');
    assert.equal(result.event.url, pageUrl);
    const note = result.issues.find((i) => i.code === 'linked_calendar_used');
    assert.equal(note?.severity, 'warning');
    assert.equal(note?.params?.url, linkedUrl);
    assert.ok(result.evidence.length > 0);
    assert.ok(result.evidence.every((e) => e.locator.startsWith(`${linkedUrl}#`)));
  });

  await t.test('follows only the first candidate and reports the others', async () => {
    const first = 'https://cal.example.org/open-day.ics';
    const { resolver, requested } = resolverFor({
      [pageUrl]: htmlPage(fixture('ics-linked-anchor-page.html')),
      [first]: calendarPage(fixture('ics-linked-event.ics'), first),
    });
    const result = await resolver.resolveUrl(pageUrl);
    assert.deepEqual(requested, [pageUrl, first]);
    const note = result.issues.find((i) => i.code === 'linked_calendar_used');
    assert.deepEqual(note?.params?.ignoredLinks, ['https://cal.example.org/second.ics']);
  });

  await t.test('keeps JSON-LD ahead of a linked calendar', async () => {
    const { resolver, requested } = resolverFor({
      [pageUrl]: htmlPage(fixture('ics-linked-jsonld-page.html')),
    });
    const result = await resolver.resolveUrl(pageUrl);
    assert.deepEqual(requested, [pageUrl]);
    assert.ok(!codes(result.issues).includes('linked_calendar_used'));
    assert.equal(result.outcome === 'needs_review' || result.outcome === 'ready', true);
    const candidate = result.outcome === 'ready' ? result.event : (result as any).candidate;
    assert.equal(candidate.title, 'JSON-LD Open Day');
  });

  await t.test('keeps native documents ahead of a linked calendar', async () => {
    const native = createDefaultProviders({
      nativeResolver: async () => {
        throw new Error('native document unreachable');
      },
    });
    const html = `<html><head><link rel="alternate" type="application/vnd.openajang+json" href="/event.json"><link rel="alternate" type="text/calendar" href="/open-day.ics"></head></html>`;
    const requested: string[] = [];
    const resolver = createResolver({
      providers: native,
      now,
      fetchPage: async (url) => {
        requested.push(url);
        return htmlPage(html);
      },
    });
    const result = await resolver.resolveUrl(pageUrl);
    assert.deepEqual(requested, [pageUrl]);
    assert.equal(result.sources[0].platform, 'native');
    assert.equal(result.outcome, 'failed');
  });

  await t.test(
    'falls back to the OpenGraph draft with a warning when the fetch fails',
    async () => {
      const { resolver } = resolverFor({
        [pageUrl]: htmlPage(fixture('ics-linked-page.html')),
        [linkedUrl]: Object.assign(new Error('HTTP 404'), { code: 'ERR_HTTP_STATUS' }),
      });
      const result = await resolver.resolveUrl(pageUrl);
      assert.equal(result.outcome, 'needs_review');
      if (result.outcome !== 'needs_review') return;
      assert.equal(result.candidate.title, 'Open Day (page title)');
      assert.ok(codes(result.issues).includes('opengraph_only'));
      const warning = result.issues.find((i) => i.code === 'linked_calendar_failed');
      assert.equal(warning?.severity, 'warning');
      assert.equal(warning?.params?.reason, 'ERR_HTTP_STATUS');
      assert.ok(warning?.message.includes(linkedUrl));
    },
  );

  await t.test('falls back when the linked calendar has several events or none', async () => {
    for (const [body, reason] of [
      [fixture('ics-multi.ics'), 'multiple_events'],
      [ics('X-WR-CALNAME:Empty'), 'ERR_NO_EVENT_FOUND'],
      ['<html>not a calendar</html>', 'ERR_NO_EVENT_FOUND'],
    ]) {
      const { resolver } = resolverFor({
        [pageUrl]: htmlPage(fixture('ics-linked-page.html')),
        [linkedUrl]: calendarPage(body, linkedUrl),
      });
      const result = await resolver.resolveUrl(pageUrl);
      assert.equal(result.outcome, 'needs_review');
      if (result.outcome !== 'needs_review') return;
      assert.equal(result.candidate.title, 'Open Day (page title)');
      assert.equal(
        result.issues.find((i) => i.code === 'linked_calendar_failed')?.params?.reason,
        reason,
      );
    }
  });

  await t.test('uses a recurring single-event calendar but keeps it for review', async () => {
    const { resolver } = resolverFor({
      [pageUrl]: htmlPage(fixture('ics-linked-page.html')),
      [linkedUrl]: calendarPage(fixture('ics-recurring.ics'), linkedUrl),
    });
    const result = await resolver.resolveUrl(pageUrl);
    assert.equal(result.outcome, 'needs_review');
    assert.ok(codes(result.issues).includes('linked_calendar_used'));
    assert.ok(codes(result.issues).includes('recurring_event'));
  });

  await t.test('never offers private link targets to the transport', async () => {
    const html =
      '<html><head><meta property="og:title" content="T"/></head><body><a href="https://127.0.0.1/cal.ics">x</a></body></html>';
    const { resolver, requested } = resolverFor({ [pageUrl]: htmlPage(html) });
    const result = await resolver.resolveUrl(pageUrl);
    assert.deepEqual(requested, [pageUrl]);
    assert.equal(result.outcome, 'needs_review');
    assert.ok(!codes(result.issues).some((code) => code.startsWith('linked_calendar')));
  });

  await t.test('applies the transport redirect policy to the linked fetch', async () => {
    const calls: string[] = [];
    const providers = createDefaultProviders();
    const fetchStub: typeof globalThis.fetch = async (input) => {
      const url = String(input);
      calls.push(url);
      if (url === pageUrl) {
        return new Response(fixture('ics-linked-page.html'), {
          headers: { 'content-type': 'text/html' },
        });
      }
      return new Response(null, {
        status: 302,
        headers: { location: 'https://127.0.0.1/secret.ics' },
      });
    };
    const resolver = createResolver({
      providers,
      now,
      fetchPage: createTestPageFetcher({
        registry: createProviderRegistry(providers),
        fetch: fetchStub,
      }),
    });
    const result = await resolver.resolveUrl(pageUrl);
    assert.deepEqual(calls, [pageUrl, linkedUrl]);
    assert.equal(result.outcome, 'needs_review');
    assert.equal(
      result.issues.find((i) => i.code === 'linked_calendar_failed')?.params?.reason,
      'ERR_BLOCKED',
    );
  });

  await t.test('applies the body limit to the linked fetch', async () => {
    const providers = createDefaultProviders();
    const fetchStub: typeof globalThis.fetch = async (input) =>
      String(input) === pageUrl
        ? new Response(fixture('ics-linked-page.html'), {
            headers: { 'content-type': 'text/html' },
          })
        : new Response('X'.repeat(200), { headers: { 'content-type': 'text/calendar' } });
    const resolver = createResolver({
      providers,
      now,
      fetchPage: createTestPageFetcher({
        registry: createProviderRegistry(providers),
        fetch: fetchStub,
        maxBytes: 100_000,
      }),
    });
    // Page fits, linked body does not: use a tiny limit only for the second hop.
    const tight = createResolver({
      providers,
      now,
      fetchPage: createTestPageFetcher({
        registry: createProviderRegistry(providers),
        fetch: fetchStub,
        maxBytes: 150,
      }),
    });
    assert.equal((await resolver.resolveUrl(pageUrl)).outcome, 'needs_review');
    const result = await tight.resolveUrl(pageUrl);
    assert.equal(result.outcome, 'failed');
    assert.ok(result.issues.some((i) => i.code === 'ERR_BODY_TOO_LARGE'));
  });
});

test('Event URL fallback chain', async (t) => {
  const withUrl = vevent(
    'SUMMARY:X',
    'DTSTART:20261201T100000Z',
    'URL:https://example.org/events/x',
  );
  const withoutUrl = vevent('SUMMARY:X', 'DTSTART:20261201T100000Z');

  await t.test('prefers the VEVENT URL over the linking page, without a warning', () => {
    const r = parseIcs(withUrl, feedUrl, { pageUrl });
    assert.equal(r.candidate.url, 'https://example.org/events/x');
    assert.ok(!codes(r.issues).includes('event_url_is_feed'));
  });

  await t.test('uses the linking page when the feed has no URL, without a warning', () => {
    const r = parseIcs(withoutUrl, feedUrl, { pageUrl });
    assert.equal(r.candidate.url, pageUrl);
    assert.ok(!codes(r.issues).includes('event_url_is_feed'));
    assert.ok(r.evidence.every((e) => e.locator.startsWith(`${feedUrl}#`)));
    assert.ok(!r.evidence.some((e) => e.path === '/url'));
  });

  await t.test('falls back to the feed URL with a warning for a direct feed', () => {
    const r = parseIcs(withoutUrl, feedUrl);
    assert.equal(r.candidate.url, feedUrl);
    const issue = r.issues.find((i) => i.code === 'event_url_is_feed');
    assert.equal(issue?.severity, 'warning');
    assert.equal(issue?.path, '/url');
  });

  await t.test('falls through to the next source when the VEVENT URL is invalid', () => {
    const bad = vevent('SUMMARY:X', 'DTSTART:20261201T100000Z', 'URL:javascript:alert(1)');
    assert.equal(parseIcs(bad, feedUrl, { pageUrl }).candidate.url, pageUrl);
    const direct = parseIcs(bad, feedUrl);
    assert.equal(direct.candidate.url, feedUrl);
    assert.ok(codes(direct.issues).includes('event_url_is_feed'));
  });

  await t.test('resolves a direct feed without a URL to the feed with the warning', async () => {
    const { resolver } = resolverFor({ [feedUrl]: calendarPage(withoutUrl) });
    const result = await resolver.resolveUrl(feedUrl);
    assert.ok(codes(result.issues).includes('event_url_is_feed'));
    assert.ok(result.evidence.every((e) => e.locator.startsWith(`${feedUrl}#`)));
  });

  await t.test('resolves a linked calendar to the page URL without the warning', async () => {
    const { resolver } = resolverFor({
      [pageUrl]: htmlPage(fixture('ics-linked-page.html')),
      [linkedUrl]: calendarPage(fixture('ics-linked-event.ics'), linkedUrl),
    });
    const result = await resolver.resolveUrl(pageUrl);
    assert.ok(!codes(result.issues).includes('event_url_is_feed'));
    assert.ok(codes(result.issues).includes('linked_calendar_used'));
    assert.ok(result.evidence.every((e) => e.locator.startsWith(`${linkedUrl}#`)));
    if (result.outcome === 'ready') assert.equal(result.event.url, pageUrl);
  });

  await t.test('uses the page final URL after a redirect', async () => {
    const final = 'https://example.org/events/open-day-final';
    const { resolver } = resolverFor({
      [pageUrl]: { ...htmlPage(fixture('ics-linked-page.html')), finalUrl: final },
      [linkedUrl]: calendarPage(fixture('ics-linked-event.ics'), linkedUrl),
    });
    const result = await resolver.resolveUrl(pageUrl);
    if (result.outcome === 'ready') assert.equal(result.event.url, final);
    assert.ok(!codes(result.issues).includes('event_url_is_feed'));
  });
});
