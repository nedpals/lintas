import assert from 'node:assert/strict';
import test from 'node:test';
import { parseMeetup } from '../../src/resolver/providers/meetup/parser.js';

function meetupNextDataHtml(eventOverrides: Record<string, unknown>): string {
  const url =
    typeof eventOverrides.eventUrl === 'string'
      ? eventOverrides.eventUrl
      : 'https://www.meetup.com/test-group/events/999000111/';
  const nextData = {
    props: {
      pageProps: {
        event: {
          id: '999000111',
          title: 'Test Meetup',
          eventUrl: url,
          description: 'Plain description.',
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
  return `<!doctype html><html><body><script id="__NEXT_DATA__" type="application/json">${JSON.stringify(
    nextData,
  )}</script></body></html>`;
}

test('meetup: strips raw Markdown formatting from __NEXT_DATA__ description while preserving structure and identifiers', () => {
  const rawMarkdown = [
    '# Welcome to **DevFest**',
    '',
    'Join us for __hands-on__ workshops, *lightning* talks, and _networking_. No ~~cancelled~~ sessions!',
    '',
    '## Agenda',
    '',
    '- **18:00** Registration & snacks',
    '* [View slides](https://example.com/slides_(v2))',
    '1. [**Register**](https://example.com/rsvp) or **[Follow](https://example.com/follow)**',
    '2. See <https://example.com/schedule> and [https://example.com/dup](https://example.com/dup)',
    '3. Keep [example.com/nodup](https://example.com/nodup) and [Visit https://example.com/info](https://example.com/info) without repeating URLs',
    '',
    '> Bring your laptop and check `snake_case_name` at https://example.com/my_event_path.',
    '',
    'Math check: 2 * 3 = 6 and escaped \\*literal\\* \\_chars\\_ \\[brackets\\]\\.\\:',
    '',
    '---',
    '',
    '![Event banner](https://example.com/banner.png)![](https://example.com/empty.png)',
    '',
    '```ts',
    'const foo_bar = 2 * 3;',
    '```',
  ].join('\n');

  const html = meetupNextDataHtml({ description: rawMarkdown });
  const ext = parseMeetup(html, 'https://www.meetup.com/test-group/events/999000111/');
  const desc = ext.candidate.description ?? '';

  // Headings, emphasis, strikethrough, hr removed
  assert.doesNotMatch(desc, /^#+\s/m);
  assert.doesNotMatch(desc, /\*\*|__|~~/);
  assert.doesNotMatch(desc, /^---$/m);
  assert.doesNotMatch(desc, /^>\s/m);
  assert.doesNotMatch(desc, /```/);
  assert.doesNotMatch(desc, /!\[/);

  // Expected plain text content
  assert.ok(desc.includes('Welcome to DevFest'), desc);
  assert.ok(
    desc.includes(
      'Join us for hands-on workshops, lightning talks, and networking. No cancelled sessions!',
    ),
    desc,
  );
  assert.ok(desc.includes('Agenda'), desc);
  assert.ok(desc.includes('- 18:00 Registration & snacks'), desc);
  assert.ok(desc.includes('- View slides (https://example.com/slides_(v2))'), desc);
  assert.ok(
    desc.includes('1. Register (https://example.com/rsvp) or Follow (https://example.com/follow)'),
    desc,
  );
  assert.ok(desc.includes('2. See https://example.com/schedule and https://example.com/dup'), desc);
  assert.equal(desc.match(/https:\/\/example\.com\/dup/g)?.length, 1, desc);
  assert.equal(desc.match(/example\.com\/nodup/g)?.length, 1, desc);
  assert.equal(desc.match(/https:\/\/example\.com\/info/g)?.length, 1, desc);

  // Identifiers, URLs with underscores, inline code, arithmetic *, escapes preserved
  assert.ok(
    desc.includes(
      'Bring your laptop and check snake_case_name at https://example.com/my_event_path.',
    ),
    desc,
  );
  assert.ok(
    desc.includes('Math check: 2 * 3 = 6 and escaped *literal* _chars_ [brackets].:'),
    desc,
  );

  // Images
  assert.ok(desc.includes('Event banner'), desc);
  assert.equal(desc.includes('banner.png'), false, desc);
  assert.equal(desc.includes('empty.png'), false, desc);

  // Code block body preserved without markdown mangling
  assert.ok(desc.includes('const foo_bar = 2 * 3;'), desc);

  // Paragraph breaks preserved
  assert.ok(desc.includes('\n\n'), desc);
});

test('meetup: strips Markdown and HTML entities in mixed HTML/Markdown descriptions and JSON-LD fallback/gap-fill', () => {
  const mixed =
    '<p>Join <strong>our</strong> **event** &amp; visit <https://example.com/live>!</p><p>[Docs](https://example.com/docs)</p>';
  const htmlMixed = meetupNextDataHtml({ description: mixed });
  const extMixed = parseMeetup(htmlMixed, 'https://www.meetup.com/test-group/events/999000111/');
  assert.equal(
    extMixed.candidate.description,
    'Join our event & visit https://example.com/live!\n\nDocs (https://example.com/docs)',
  );

  // JSON-LD fallback description
  const jsonLdOnlyHtml = `<!doctype html><html><head><script type="application/ld+json">${JSON.stringify(
    {
      '@context': 'https://schema.org',
      '@type': 'Event',
      name: 'Markdown JSON-LD Meetup',
      description: '**Bold** intro with [RSVP](https://example.com/rsvp).',
      startDate: '2026-12-10T18:00:00+08:00',
      eventAttendanceMode: 'https://schema.org/OfflineEventAttendanceMode',
      url: 'https://www.meetup.com/test-group/events/999000111/',
      location: {
        '@type': 'Place',
        name: 'Main Hall',
        address: {
          '@type': 'PostalAddress',
          streetAddress: '123 Main St',
          addressLocality: 'Manila',
          addressCountry: 'PH',
        },
      },
      organizer: {
        '@type': 'Organization',
        name: 'Test Group',
      },
    },
  )}</script></head><body></body></html>`;
  const extJsonLd = parseMeetup(
    jsonLdOnlyHtml,
    'https://www.meetup.com/test-group/events/999000111/',
  );
  assert.equal(extJsonLd.candidate.description, 'Bold intro with RSVP (https://example.com/rsvp).');

  // JSON-LD gap-fill description when __NEXT_DATA__ lacks description
  const gapFillHtml = `<!doctype html><html><head><script type="application/ld+json">${JSON.stringify(
    {
      '@context': 'https://schema.org',
      '@type': 'Event',
      name: 'Gap Fill Meetup',
      description: '## Details\n\nJoin **us** at [Site](https://example.com/site).',
      startDate: '2026-12-10T18:00:00+08:00',
      url: 'https://www.meetup.com/test-group/events/999000111/',
    },
  )}</script></head><body><script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
    props: {
      pageProps: {
        event: {
          id: '999000111',
          title: 'Gap Fill Meetup',
          eventUrl: 'https://www.meetup.com/test-group/events/999000111/',
          dateTime: '2026-12-10T18:00:00+08:00',
          status: 'ACTIVE',
          group: { name: 'Test Group', urlname: 'test-group', timezone: 'Asia/Manila' },
        },
      },
    },
  })}</script></body></html>`;
  const extGap = parseMeetup(gapFillHtml, 'https://www.meetup.com/test-group/events/999000111/');
  assert.equal(
    extGap.candidate.description,
    'Details\n\nJoin us at Site (https://example.com/site).',
  );
});

test('meetup: strips unsafe javascript links in Markdown descriptions', () => {
  const html = meetupNextDataHtml({
    description: 'Click [here](javascript:alert(1)) for nothing.',
  });
  const ext = parseMeetup(html, 'https://www.meetup.com/test-group/events/999000111/');
  assert.equal(ext.candidate.description, 'Click here for nothing.');
});

test('meetup: normalizes duplicated venue name and trailing address parts in __NEXT_DATA__ and JSON-LD fallback', () => {
  const html = meetupNextDataHtml({
    venue: {
      name: 'Workhub Makati',
      address: 'Workhub Makati, 123 Ayala Ave, Makati, Metro Manila, Philippines',
      city: 'Makati',
      state: 'Metro Manila',
      country: 'ph',
      lat: 14.5547,
      lng: 121.0244,
    },
  });
  const ext = parseMeetup(html, 'https://www.meetup.com/test-group/events/999000111/');
  assert.equal(ext.candidate.location?.physical?.address?.street, '123 Ayala Ave');
  assert.equal(ext.candidate.location?.physical?.address?.locality, 'Makati');
  assert.equal(ext.candidate.location?.physical?.address?.region, 'Metro Manila');
  assert.equal(ext.candidate.location?.physical?.address?.country, 'PH');

  // When venue.address contains only duplicated city/country, omit street.
  const onlyLocalityHtml = meetupNextDataHtml({
    venue: {
      name: 'Community Hub',
      address: 'Davao City, Philippines',
      city: 'Davao City',
      country: 'ph',
    },
  });
  const extOnlyLocality = parseMeetup(
    onlyLocalityHtml,
    'https://www.meetup.com/test-group/events/999000111/',
  );
  assert.equal(extOnlyLocality.candidate.location?.physical?.address?.street, undefined);
  assert.equal('street' in (extOnlyLocality.candidate.location?.physical?.address ?? {}), false);
  assert.equal(extOnlyLocality.candidate.location?.physical?.address?.locality, 'Davao City');
  assert.equal(extOnlyLocality.candidate.location?.physical?.address?.country, 'PH');

  // JSON-LD fallback location also goes through sanitizeFallbackLocation -> normalizeAddressStreet.
  const jsonLdHtml = `<!doctype html><html><head><script type="application/ld+json">${JSON.stringify(
    {
      '@context': 'https://schema.org',
      '@type': 'Event',
      name: 'Fallback Venue Meetup',
      startDate: '2026-12-10T18:00:00+08:00',
      eventAttendanceMode: 'https://schema.org/OfflineEventAttendanceMode',
      url: 'https://www.meetup.com/test-group/events/999000111/',
      location: {
        '@type': 'Place',
        name: 'Innovation Hub',
        address: {
          '@type': 'PostalAddress',
          streetAddress: 'Innovation Hub, 10 Tech Parkway, Singapore 138567',
          addressLocality: 'Singapore',
          addressRegion: 'Central',
          postalCode: '138567',
          addressCountry: 'SG',
        },
      },
      organizer: { '@type': 'Organization', name: 'Test Group' },
    },
  )}</script></head><body></body></html>`;
  const extFallback = parseMeetup(
    jsonLdHtml,
    'https://www.meetup.com/test-group/events/999000111/',
  );
  assert.equal(extFallback.candidate.location?.physical?.address?.street, '10 Tech Parkway');
});
