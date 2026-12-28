import assert from 'node:assert/strict';
import test from 'node:test';
import { parseMeetup } from '../../src/resolver/providers/meetup/parser.js';

const URL = 'https://www.meetup.com/test-group/events/999000111/';

function nextDataHtml(eventOverrides: Record<string, unknown>, jsonLd?: object): string {
  const head = jsonLd
    ? `<head><script type="application/ld+json">${JSON.stringify(jsonLd)}</script></head>`
    : '';
  const nextData = {
    props: {
      pageProps: {
        event: {
          id: '999000111',
          title: 'Test Meetup',
          eventUrl: URL,
          dateTime: '2026-12-10T18:00:00+08:00',
          endTime: '2026-12-10T20:00:00+08:00',
          eventType: 'PHYSICAL',
          status: 'ACTIVE',
          group: {
            name: 'Test Group',
            urlname: 'test-group',
            link: 'https://www.meetup.com/test-group/',
            timezone: 'Asia/Manila',
          },
          ...eventOverrides,
        },
      },
    },
  };
  return `<!doctype html><html>${head}<body><script id="__NEXT_DATA__" type="application/json">${JSON.stringify(nextData)}</script></body></html>`;
}

test('meetup: strips Markdown in __NEXT_DATA__, JSON-LD fallback, and gap-fill descriptions', () => {
  const fromNext = parseMeetup(
    nextDataHtml({
      description:
        '# **RE:BUILD 2026**\n\nJoin [us](https://example.com/rsvp) or [nope](javascript:alert(1)).',
    }),
    URL,
  );
  assert.equal(
    fromNext.candidate.description,
    'RE:BUILD 2026\n\nJoin us (https://example.com/rsvp) or nope.',
  );

  const fromJsonLd = parseMeetup(
    `<!doctype html><html><head><script type="application/ld+json">${JSON.stringify({
      '@context': 'https://schema.org',
      '@type': 'Event',
      name: 'JSON-LD Meetup',
      description: '**Bold** intro with [RSVP](https://example.com/rsvp).',
      startDate: '2026-12-10T18:00:00+08:00',
      url: URL,
      organizer: { '@type': 'Organization', name: 'Test Group' },
    })}</script></head><body></body></html>`,
    URL,
  );
  assert.equal(
    fromJsonLd.candidate.description,
    'Bold intro with RSVP (https://example.com/rsvp).',
  );

  const fromGapFill = parseMeetup(
    nextDataHtml(
      {},
      {
        '@context': 'https://schema.org',
        '@type': 'Event',
        name: 'Gap Fill Meetup',
        description: '## Details\n\nJoin **us** at [Site](https://example.com/site).',
        startDate: '2026-12-10T18:00:00+08:00',
        url: URL,
      },
    ),
    URL,
  );
  assert.equal(
    fromGapFill.candidate.description,
    'Details\n\nJoin us at Site (https://example.com/site).',
  );
});

test('meetup: deduplicates address.street in __NEXT_DATA__ and JSON-LD fallback', () => {
  const next = parseMeetup(
    nextDataHtml({
      venue: {
        name: 'Workhub Makati',
        address: 'Workhub Makati, 123 Ayala Ave, Makati, Metro Manila, Philippines',
        city: 'Makati',
        state: 'Metro Manila',
        country: 'ph',
      },
    }),
    URL,
  );
  assert.equal(next.candidate.location?.physical?.address?.street, '123 Ayala Ave');

  const onlyCity = parseMeetup(
    nextDataHtml({
      venue: {
        name: 'Community Hub',
        address: 'Davao City, Philippines',
        city: 'Davao City',
        country: 'ph',
      },
    }),
    URL,
  );
  assert.equal(onlyCity.candidate.location?.physical?.address?.street, undefined);
  assert.equal(onlyCity.candidate.location?.physical?.address?.locality, 'Davao City');

  const jsonLd = parseMeetup(
    `<!doctype html><html><head><script type="application/ld+json">${JSON.stringify({
      '@context': 'https://schema.org',
      '@type': 'Event',
      name: 'Fallback Venue Meetup',
      startDate: '2026-12-10T18:00:00+08:00',
      eventAttendanceMode: 'https://schema.org/OfflineEventAttendanceMode',
      url: URL,
      location: {
        '@type': 'Place',
        name: 'Innovation Hub',
        address: {
          '@type': 'PostalAddress',
          streetAddress: 'Innovation Hub, 10 Tech Parkway, Singapore 138567',
          addressLocality: 'Singapore',
          postalCode: '138567',
          addressCountry: 'SG',
        },
      },
      organizer: { '@type': 'Organization', name: 'Test Group' },
    })}</script></head><body></body></html>`,
    URL,
  );
  assert.equal(jsonLd.candidate.location?.physical?.address?.street, '10 Tech Parkway');
});
