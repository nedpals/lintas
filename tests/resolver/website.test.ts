import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test, { describe, it } from 'node:test';
import { parseWebsite } from '../../src/resolver/providers/website/parser.js';

const fixturesDir = path.resolve(import.meta.dirname, 'fixtures');

function readFixture(name: string): string {
  return fs.readFileSync(path.join(fixturesDir, name), 'utf-8');
}

describe('Website Parser (JSON-LD first, OpenGraph fallback)', () => {
  it('extracts schema-ready physical event from JSON-LD with full venue, organizer, and offers', () => {
    const html = readFixture('website-schema-ready-physical.html');
    const pageUrl = 'https://events.example.org/summit-2026';
    const extraction = parseWebsite(html, pageUrl);

    assert.equal(extraction.eventCount, 1);
    assert.equal(extraction.candidate.title, 'Global TypeScript Summit 2026');
    assert.equal(extraction.candidate.url, 'https://events.example.org/summit-2026');
    assert.equal(extraction.candidate.id, 'https://events.example.org/summit-2026#event');
    assert.equal(extraction.candidate.starts_at, '2026-11-15T09:00:00+08:00');
    assert.equal(extraction.candidate.ends_at, '2026-11-16T18:00:00+08:00');
    assert.equal(extraction.candidate.status, 'scheduled');

    assert.equal(extraction.candidate.location?.type, 'physical');
    assert.equal(
      extraction.candidate.location?.physical?.name,
      'Suntec Singapore Convention Centre',
    );
    assert.equal(extraction.candidate.location?.physical?.status, 'confirmed');
    assert.equal(extraction.candidate.location?.physical?.url, 'https://suntecsingapore.com/');
    assert.equal(extraction.candidate.location?.physical?.address?.street, '1 Raffles Boulevard');
    assert.equal(extraction.candidate.location?.physical?.address?.locality, 'Singapore');
    assert.equal(extraction.candidate.location?.physical?.address?.region, 'Central');
    assert.equal(extraction.candidate.location?.physical?.address?.country, 'SG');
    assert.equal(extraction.candidate.location?.physical?.address?.postal_code, '039593');
    assert.equal(extraction.candidate.location?.physical?.coordinates?.latitude, 1.2931);
    assert.equal(extraction.candidate.location?.physical?.coordinates?.longitude, 103.8572);

    assert.equal(extraction.candidate.organizer?.name, 'TypeScript Global Foundation');
    assert.equal(extraction.candidate.organizer?.url, 'https://tsglobal.org/');
    assert.equal(extraction.candidate.organizer?.email, 'contact@tsglobal.org');
    assert.equal(extraction.candidate.organizer?.phone, '+65-6123-4567');

    assert.equal(
      extraction.candidate.image?.url,
      'https://events.example.org/images/summit-hero.jpg',
    );
    assert.equal(extraction.candidate.image?.alt, 'Summit Stage');
    assert.equal(extraction.candidate.image?.width, 1200);
    assert.equal(extraction.candidate.image?.height, 630);

    assert.ok(Array.isArray(extraction.candidate.tickets));
    assert.equal(extraction.candidate.tickets?.length, 1);
    const pass = extraction.candidate.tickets![0];
    assert.equal(pass.name, 'Early Bird Conference Pass');
    assert.equal(pass.price?.amount, '299.50');
    assert.equal(pass.price?.currency, 'USD');
    assert.equal(pass.availability, 'available');

    const paths = extraction.evidence.map((e) => e.path);
    assert.ok(paths.includes('/title'));
    assert.ok(paths.includes('/starts_at'));
    assert.ok(paths.includes('/ends_at'));
    assert.ok(paths.includes('/location'));
    assert.ok(paths.includes('/organizer'));
    assert.ok(paths.includes('/image'));
    assert.ok(paths.includes('/tickets'));

    for (const item of extraction.evidence) {
      assert.equal(item.sourceIndex, 0);
      assert.ok(item.locator.length > 0);
      assert.ok(item.excerpt.length > 0);
    }
  });

  it('extracts schema-ready virtual event from JSON-LD VirtualLocation with platform instruction', () => {
    const html = readFixture('website-schema-ready-virtual.html');
    const pageUrl = 'https://webinars.example.org/cloud-arch-2026';
    const extraction = parseWebsite(html, pageUrl);

    assert.equal(extraction.eventCount, 1);
    assert.equal(extraction.candidate.title, 'Cloud Architecture Deep Dive Webinar');
    assert.equal(extraction.candidate.starts_at, '2026-12-05T14:00:00Z');
    assert.equal(extraction.candidate.ends_at, '2026-12-05T16:30:00Z');
    assert.equal(extraction.candidate.status, 'scheduled');

    assert.equal(extraction.candidate.location?.type, 'virtual');
    assert.equal(
      extraction.candidate.location?.virtual?.url,
      'https://stream.example.org/join/cloud-arch-2026',
    );
    assert.equal(extraction.candidate.location?.virtual?.platform, 'Zoom');

    assert.equal(extraction.candidate.organizer?.name, 'Cloud Guild');
    assert.equal(extraction.candidate.organizer?.url, 'https://cloudguild.example.org/');
    assert.equal(extraction.candidate.image?.url, 'https://webinars.example.org/assets/cover.png');
  });

  it('extracts schema-ready hybrid event preserving both physical Place and VirtualLocation', () => {
    const html = readFixture('website-schema-ready-hybrid.html');
    const pageUrl = 'https://forum.example.org/ai-2026';
    const extraction = parseWebsite(html, pageUrl);

    assert.equal(extraction.eventCount, 1);
    assert.equal(extraction.candidate.title, 'Hybrid AI Forum 2026');
    assert.equal(extraction.candidate.location?.type, 'hybrid');
    assert.equal(extraction.candidate.location?.physical?.name, 'Queen Elizabeth II Centre');
    assert.equal(extraction.candidate.location?.physical?.address?.locality, 'London');
    assert.equal(extraction.candidate.location?.physical?.address?.country, 'GB');
    assert.equal(
      extraction.candidate.location?.virtual?.url,
      'https://live.example.org/hybrid-ai-2026',
    );
    assert.equal(extraction.candidate.organizer?.name, 'AI Forum Alliance');
  });

  it('resolves same-document @graph references and relative metadata URLs against page URL', () => {
    const html = readFixture('website-graph-reference-relative.html');
    const pageUrl = 'https://hack.example.org/austin/';
    const extraction = parseWebsite(html, pageUrl);

    assert.equal(extraction.eventCount, 1);
    assert.equal(extraction.candidate.title, 'Autumn Hackathon 2026');
    assert.equal(extraction.candidate.url, 'https://hack.example.org/event/autumn-hackathon');
    assert.equal(extraction.candidate.image?.url, 'https://hack.example.org/img/hackathon.jpg');

    assert.equal(extraction.candidate.location?.type, 'physical');
    assert.equal(extraction.candidate.location?.physical?.name, 'District Innovation Hub');
    assert.equal(extraction.candidate.location?.physical?.address?.locality, 'Austin');
    assert.equal(extraction.candidate.location?.physical?.address?.region, 'TX');

    assert.equal(extraction.candidate.organizer?.name, 'Open Builders Guild');
    assert.equal(extraction.candidate.organizer?.url, 'https://hack.example.org/org/open-builders');
    assert.equal(extraction.candidate.organizer?.email, 'hack@openbuilders.org');
  });

  it('extracts rescheduled lifecycle with previousStartDate and preserves cancelled status', () => {
    const html = readFixture('website-cancelled-rescheduled.html');
    const pageUrl = 'https://orchestra.example.org/gala-2026';
    const extraction = parseWebsite(html, pageUrl);

    assert.equal(extraction.eventCount, 1);
    assert.equal(extraction.candidate.title, 'Autumn Symphony Gala');
    assert.equal(extraction.candidate.status, 'rescheduled');
    assert.deepEqual(extraction.candidate.previous_starts_at, ['2026-09-15T19:30:00Z']);
    assert.equal(extraction.candidate.starts_at, '2026-11-15T19:30:00Z');
    assert.equal(extraction.candidate.ends_at, '2026-11-15T22:00:00Z');

    const cancelledHtml = html.replace('EventRescheduled', 'EventCancelled');
    const cancelledExtraction = parseWebsite(cancelledHtml, pageUrl);
    assert.equal(cancelledExtraction.candidate.status, 'cancelled');
  });

  it('recognizes explicit schema event subtypes and ignores non-event types', () => {
    const html = readFixture('website-subtypes.html');
    const pageUrl = 'https://festivals.example.org/folk-2026';
    const extraction = parseWebsite(html, pageUrl);

    assert.equal(extraction.eventCount, 1);
    assert.equal(extraction.candidate.title, 'Riverfront Folk Festival 2026');
    assert.equal(extraction.candidate.starts_at, '2026-08-14');
    assert.equal(extraction.candidate.ends_at, '2026-08-16');

    const nonEventHtml = `<script type="application/ld+json">${JSON.stringify({
      '@context': 'https://schema.org',
      '@type': 'EventSeries',
      name: 'Summer Concert Series',
    })}</script>`;
    const nonEventExtraction = parseWebsite(nonEventHtml, pageUrl);
    assert.equal(nonEventExtraction.eventCount, 0);
  });

  it('selects main event matching document URL and ignores unrelated recommendations', () => {
    const html = readFixture('website-multiple-selection.html');
    const pageUrl = 'https://events.example.org/conferences/web-2026';
    const extraction = parseWebsite(html, pageUrl);

    assert.equal(extraction.eventCount, 1);
    assert.equal(extraction.candidate.title, 'Web Architecture Conference 2026');
    assert.equal(extraction.candidate.url, 'https://events.example.org/conferences/web-2026');
    assert.equal(extraction.candidate.organizer?.name, 'Web Council');
  });

  it('flags ambiguous multiple events with a blocking issue and does not fall back to OG', () => {
    const html = readFixture('website-multiple-ambiguous.html');
    const pageUrl = 'https://events.example.org/lineup';
    const extraction = parseWebsite(html, pageUrl);

    assert.equal(extraction.eventCount, 2);
    assert.deepEqual(extraction.candidate, {});
    const blocking = extraction.issues.find((i) => i.code === 'multiple_events');
    assert.ok(blocking);
    assert.equal(blocking.severity, 'blocking');
  });

  it('handles malformed JSON-LD gracefully, warns, and processes other script blocks', () => {
    const html = readFixture('website-malformed-jsonld.html');
    const pageUrl = 'https://community.example.org/resilient-meetup';
    const extraction = parseWebsite(html, pageUrl);

    assert.equal(extraction.eventCount, 1);
    assert.equal(extraction.candidate.title, 'Resilient Community Meetup');
    assert.ok(
      extraction.issues.some((i) => i.code === 'malformed_jsonld' && i.severity === 'warning'),
    );
  });

  it('falls back to OpenGraph metadata with forced blocking opengraph_only issue', () => {
    const html = readFixture('website-og-fallback.html');
    const pageUrl = 'https://citycinema.example.org/events/outdoor-movie';
    const extraction = parseWebsite(html, pageUrl);

    assert.equal(extraction.eventCount, 1);
    assert.equal(extraction.candidate.title, 'Outdoor Film Screening Night Under the Stars');
    assert.ok(extraction.candidate.description?.includes('free outdoor movie screening'));
    assert.equal(
      extraction.candidate.image?.url,
      'https://media.example.org/posters/movie-night.jpg',
    );
    assert.equal(extraction.candidate.url, 'https://citycinema.example.org/events/outdoor-movie');
    assert.equal(extraction.candidate.starts_at, '2026-11-28T19:00:00Z');
    assert.equal(extraction.candidate.ends_at, '2026-11-28T22:00:00Z');

    // The result must carry the blocking opengraph_only issue, so it never becomes ready.
    const ogIssue = extraction.issues.find((i) => i.code === 'opengraph_only');
    assert.ok(ogIssue);
    assert.equal(ogIssue.severity, 'blocking');
  });

  it('prioritizes structured JSON-LD over OpenGraph and enriches only absent fields', () => {
    const html = readFixture('website-og-precedence-enrichment.html');
    const pageUrl = 'https://civic.example.org/auditorium-event';
    const extraction = parseWebsite(html, pageUrl);

    assert.equal(extraction.eventCount, 1);
    // JSON-LD title is kept, not replaced by og:title.
    assert.equal(extraction.candidate.title, 'Original Structured Title');

    assert.equal(extraction.candidate.description, 'Enriched description from OpenGraph.');
    assert.equal(extraction.candidate.image?.url, 'https://media.example.org/event-cover.png');

    const descEvidence = extraction.evidence.find((e) => e.path === '/description');
    assert.ok(descEvidence);
    assert.equal(descEvidence.locator, 'meta[property="og:description"]');
  });

  it('rejects unsafe URL claims, credentials, and private destinations with blocking issues', () => {
    const html = readFixture('website-unsafe-urls.html');
    const pageUrl = 'https://security.example.org/test-event';
    const extraction = parseWebsite(html, pageUrl);

    assert.equal(extraction.eventCount, 1);
    assert.notEqual(extraction.candidate.url, 'javascript:alert(1)');
    assert.notEqual(extraction.candidate.id, 'https://127.0.0.1/events/admin-1');

    assert.equal(extraction.candidate.organizer?.url, undefined);

    const unsafeIssues = extraction.issues.filter((i) => i.code === 'unsafe_url_claim');
    assert.ok(unsafeIssues.length >= 1);
    assert.ok(unsafeIssues.some((i) => i.severity === 'blocking'));
  });

  it('does not infer organizer from author or site_name, preserves clock times, and sets TBA on explicit physical', () => {
    const html = readFixture('website-no-inference.html');
    const pageUrl = 'https://forum.example.org/evening-circle';
    const extraction = parseWebsite(html, pageUrl);

    assert.equal(extraction.eventCount, 1);
    // Organizer is not inferred from <meta name="author"> or <meta property="og:site_name">.
    assert.equal(extraction.candidate.organizer, undefined);

    assert.equal(extraction.candidate.starts_at, '2026-11-05T18:00:00');
    assert.equal(extraction.candidate.time_zone, undefined);
    assert.ok(extraction.issues.some((i) => i.code === 'offsetless_datetime'));

    assert.equal(extraction.candidate.location?.type, 'physical');
    assert.equal(extraction.candidate.location?.physical?.status, 'to_be_announced');
  });

  it('handles circular references and weird untrusted types safely without throwing', () => {
    const html = readFixture('website-truncated-weird.html');
    const pageUrl = 'https://edge.example.org/weird-types';
    const extraction = parseWebsite(html, pageUrl);

    assert.equal(extraction.eventCount, 1);
    assert.equal(extraction.candidate.title, 'Circular Reference Symposium');
    assert.equal(extraction.candidate.starts_at, '2026-12-01T10:00:00Z');
    assert.equal(extraction.candidate.organizer?.name, 'Recursive Guild');
  });

  it('returns eventCount: 0 on ordinary web page with title alone and no event metadata', () => {
    const html = readFixture('website-no-event.html');
    const pageUrl = 'https://blog.example.org/posts/clean-code';
    const extraction = parseWebsite(html, pageUrl);

    assert.equal(extraction.eventCount, 0);
    assert.deepEqual(extraction.candidate, {});
    assert.ok(extraction.issues.some((i) => i.code === 'unidentifiable_event'));
  });

  it('maps multi-party organizer arrays to organizer and co_organizers', () => {
    const html = `<script type="application/ld+json">${JSON.stringify({
      '@context': 'https://schema.org',
      '@type': 'Event',
      name: 'Joint Meetup',
      startDate: '2026-12-01T10:00:00Z',
      location: { '@type': 'Place', name: 'Hall' },
      organizer: [
        { '@type': 'Organization', name: 'Lead Org', url: 'https://lead.example.org/' },
        { '@type': 'Organization', name: 'Co-Host A', url: 'https://coa.example.org/' },
        'Co-Host B',
      ],
    })}</script>`;
    const extraction = parseWebsite(html, 'https://events.example.org/joint');
    assert.deepEqual(extraction.candidate.organizer, {
      name: 'Lead Org',
      url: 'https://lead.example.org/',
    });
    assert.deepEqual(extraction.candidate.co_organizers, [
      { name: 'Co-Host A', url: 'https://coa.example.org/' },
      { name: 'Co-Host B' },
    ]);
    assert.ok(extraction.evidence.some((e) => e.path === '/co_organizers'));
  });

  it('caps RFC 3339 fractional seconds at 6 digits', () => {
    const okHtml = `<script type="application/ld+json">${JSON.stringify({
      '@context': 'https://schema.org',
      '@type': 'Event',
      name: 'Microsecond Event',
      startDate: '2026-12-01T10:00:00.123456Z',
      location: { '@type': 'Place', name: 'Hall' },
    })}</script>`;
    const ok = parseWebsite(okHtml, 'https://events.example.org/micro');
    assert.equal(ok.candidate.starts_at, '2026-12-01T10:00:00.123456Z');

    const badHtml = `<script type="application/ld+json">${JSON.stringify({
      '@context': 'https://schema.org',
      '@type': 'Event',
      name: 'Nanosecond Event',
      startDate: '2026-12-01T10:00:00.1234567Z',
      location: { '@type': 'Place', name: 'Hall' },
    })}</script>`;
    const bad = parseWebsite(badHtml, 'https://events.example.org/nano');
    assert.equal(bad.candidate.starts_at, undefined);
    assert.ok(bad.issues.some((i) => i.code === 'invalid_datetime_format'));
  });

  it('marks missing virtual access info as to_be_announced without fabricating pageUrl', () => {
    const pageUrl = 'https://events.example.org/tba-stream';
    const html = `<script type="application/ld+json">${JSON.stringify({
      '@context': 'https://schema.org',
      '@type': 'Event',
      name: 'TBA Stream',
      startDate: '2026-12-01T10:00:00Z',
      eventAttendanceMode: 'https://schema.org/OnlineEventAttendanceMode',
      location: { '@type': 'VirtualLocation', name: 'Zoom' },
    })}</script>`;
    const extraction = parseWebsite(html, pageUrl);
    assert.equal(extraction.candidate.location?.type, 'virtual');
    assert.equal(extraction.candidate.location?.virtual?.url, undefined);
    assert.equal(extraction.candidate.location?.virtual?.status, 'to_be_announced');
    assert.equal(extraction.candidate.location?.virtual?.platform, 'Zoom');
    assert.ok(
      extraction.issues.some(
        (i) => i.code === 'missing_virtual_access_info' && i.severity === 'blocking',
      ),
    );
  });
});
