import assert from 'node:assert/strict';
import test from 'node:test';
import {
  formatTimestampInTimeZone,
  markdownToPlainText,
  normalizeAddressStreet,
} from '../../src/resolver/normalize.js';

test('formatTimestampInTimeZone converts instants accurately across zones and edge cases', () => {
  assert.equal(
    formatTimestampInTimeZone('2026-09-19T04:00:00.000Z', 'Asia/Manila'),
    '2026-09-19T12:00:00+08:00',
  );
  assert.equal(
    formatTimestampInTimeZone('2026-09-19T18:00:00.000Z', 'Asia/Manila'),
    '2026-09-20T02:00:00+08:00',
  );
  assert.equal(
    formatTimestampInTimeZone('2026-09-19T04:00:00.000000Z', 'Asia/Manila'),
    '2026-09-19T12:00:00+08:00',
  );
  assert.equal(
    formatTimestampInTimeZone('2026-09-19T04:00:00.123456Z', 'Asia/Manila'),
    '2026-09-19T12:00:00.123456+08:00',
  );
  // Non-UTC input offset converts to target zone
  assert.equal(
    formatTimestampInTimeZone('2026-01-15T18:00:00+00:00', 'America/New_York'),
    '2026-01-15T13:00:00-05:00',
  );
  assert.equal(
    formatTimestampInTimeZone('2026-07-15T10:00:00-07:00', 'America/New_York'),
    '2026-07-15T13:00:00-04:00',
  );
  // UTC zones keep Z
  assert.equal(
    formatTimestampInTimeZone('2026-11-20T16:00:00.000Z', 'UTC'),
    '2026-11-20T16:00:00.000Z',
  );
  assert.equal(
    formatTimestampInTimeZone('2026-11-20T16:00:00.000Z', 'Etc/UTC'),
    '2026-11-20T16:00:00.000Z',
  );
  assert.equal(
    formatTimestampInTimeZone('2026-11-20T16:00:00.000Z', 'Etc/GMT'),
    '2026-11-20T16:00:00.000Z',
  );
  // Non-UTC zero-offset zone emits +00:00
  assert.equal(
    formatTimestampInTimeZone('2026-01-15T18:00:00.000Z', 'Europe/London'),
    '2026-01-15T18:00:00+00:00',
  );
  // Non-matching / invalid inputs stay unchanged
  assert.equal(formatTimestampInTimeZone('2026-12-01', 'Asia/Manila'), '2026-12-01');
  assert.equal(
    formatTimestampInTimeZone('2026-12-01T14:30:00', 'Asia/Manila'),
    '2026-12-01T14:30:00',
  );
  assert.equal(
    formatTimestampInTimeZone('2026-09-19T04:00:00.000Z', 'Not/A_Zone'),
    '2026-09-19T04:00:00.000Z',
  );
  assert.equal(
    formatTimestampInTimeZone('2026-02-30T04:00:00.000Z', 'Asia/Manila'),
    '2026-02-30T04:00:00.000Z',
  );
  assert.equal(
    formatTimestampInTimeZone('2026-09-19T04:00:00.000Z', undefined),
    '2026-09-19T04:00:00.000Z',
  );
  // DST spring-forward and fall-back transitions (America/New_York)
  assert.equal(
    formatTimestampInTimeZone('2026-03-08T06:59:59Z', 'America/New_York'),
    '2026-03-08T01:59:59-05:00',
  );
  assert.equal(
    formatTimestampInTimeZone('2026-03-08T07:00:00Z', 'America/New_York'),
    '2026-03-08T03:00:00-04:00',
  );
  assert.equal(
    formatTimestampInTimeZone('2026-11-01T05:30:00Z', 'America/New_York'),
    '2026-11-01T01:30:00-04:00',
  );
  assert.equal(
    formatTimestampInTimeZone('2026-11-01T06:30:00Z', 'America/New_York'),
    '2026-11-01T01:30:00-05:00',
  );
});

test('markdownToPlainText handles Markdown constructs without mangling identifiers or code', () => {
  assert.equal(markdownToPlainText(''), '');
  assert.equal(markdownToPlainText('   \r\n\t  '), '');

  assert.equal(
    markdownToPlainText('Check `a_b` and ``c * d`` and ``foo ` bar`` and snake_case_var.'),
    'Check a_b and c * d and foo ` bar and snake_case_var.',
  );

  assert.equal(
    markdownToPlainText('See https://example.com/_foo_/ and **https://example.com/_bar_/**.'),
    'See https://example.com/_foo_/ and https://example.com/_bar_/.',
  );

  assert.equal(
    markdownToPlainText('Talk &mdash; Q&amp;A &rsquo;26 &#xD800;'),
    'Talk \u2014 Q&A \u201926 &#xD800;',
  );

  assert.equal(markdownToPlainText('a \uE001 b **c** `d`'), 'a \uE001 b c d');

  assert.equal(
    markdownToPlainText('See [Wiki](https://en.wikipedia.org/wiki/Foo_(bar) "Title").'),
    'See Wiki (https://en.wikipedia.org/wiki/Foo_(bar)).',
  );

  assert.equal(
    markdownToPlainText('~~~js\r\nconst x = **not bold**;\r\n~~~'),
    'const x = **not bold**;',
  );

  assert.equal(
    markdownToPlainText('## Heading ##\r\n\r\nParagraph one.\r\n\r\nParagraph two.'),
    'Heading\n\nParagraph one.\n\nParagraph two.',
  );

  assert.equal(
    markdownToPlainText('> > Nested quote with _emphasis_'),
    'Nested quote with emphasis',
  );

  assert.equal(
    markdownToPlainText('2 * 3 = 6, 4 * 5 = 20, foo_bar_baz'),
    '2 * 3 = 6, 4 * 5 = 20, foo_bar_baz',
  );

  assert.equal(
    markdownToPlainText('Email <host@example.com> or <mailto:team@example.com>'),
    'Email host@example.com or team@example.com',
  );
});

test('normalizeAddressStreet strips duplicated segments accurately across locales and edge cases', () => {
  // No structured fields -> untouched
  assert.equal(
    normalizeAddressStreet('123 Main St, Manila, Philippines', {}),
    '123 Main St, Manila, Philippines',
  );

  // Blank -> undefined
  assert.equal(normalizeAddressStreet('   ', { country: 'US' }), undefined);

  // Issue #2 Luma example
  assert.equal(
    normalizeAddressStreet(
      'Fika Cafe - Lapu-Lapu, Diamond Piazza, Lapu-Lapu St, Barangay 15-B, Poblacion District, Davao City, Davao del Sur, Philippines',
      {
        name: 'Fika Cafe - Lapu-Lapu',
        locality: 'Davao City',
        region: 'Davao Region',
        country: 'PH',
      },
    ),
    'Diamond Piazza, Lapu-Lapu St, Barangay 15-B, Poblacion District',
  );

  // Luma offline fixture example
  assert.equal(
    normalizeAddressStreet('10 Tech Parkway, Singapore 138567', {
      name: 'Innovation Hub Level 3',
      locality: 'Singapore',
      region: 'Central',
      postalCode: '138567',
      country: 'SG',
    }),
    '10 Tech Parkway',
  );

  // Diacritic/accent-insensitive and country alias matching
  assert.equal(
    normalizeAddressStreet('Av. Paulista 1000, Sao Paulo, SP, Brazil', {
      locality: 'São Paulo',
      region: 'SP',
      country: 'BR',
    }),
    'Av. Paulista 1000',
  );

  assert.equal(
    normalizeAddressStreet('1600 Amphitheatre Pkwy, Mountain View, CA 94043, USA', {
      locality: 'Mountain View',
      region: 'CA',
      postalCode: '94043',
      country: 'US',
    }),
    '1600 Amphitheatre Pkwy',
  );

  assert.equal(
    normalizeAddressStreet('10 Downing St, London, UK', {
      locality: 'London',
      country: 'GB',
    }),
    '10 Downing St',
  );

  // Clean street names untouched
  assert.equal(
    normalizeAddressStreet('Exhibition Road', {
      name: 'Imperial College London',
      locality: 'Greater London',
      country: 'GB',
    }),
    'Exhibition Road',
  );

  assert.equal(
    normalizeAddressStreet('4-5 Bonhill St', {
      name: 'Campus London',
      locality: 'London',
      country: 'GB',
    }),
    '4-5 Bonhill St',
  );

  // Street containing locality name or unanchored tail is NOT stripped
  assert.equal(
    normalizeAddressStreet('Manila Ave, Makati', {
      locality: 'Manila',
      country: 'PH',
    }),
    'Manila Ave, Makati',
  );

  assert.equal(
    normalizeAddressStreet(
      'Davao City Hall, San Pedro St, Davao City, 8000 Davao del Sur, Philippines',
      {
        locality: 'Davao City',
        postalCode: '8000',
        country: 'PH',
      },
    ),
    'Davao City Hall, San Pedro St',
  );

  // Do NOT strip unanchored segment after locality when neither country nor region matched
  assert.equal(
    normalizeAddressStreet('123 Main St, Makati, Bldg B', {
      locality: 'Makati',
      country: 'PH',
    }),
    '123 Main St, Makati, Bldg B',
  );

  // All segments duplicated -> undefined
  assert.equal(
    normalizeAddressStreet('Davao City, Philippines', {
      locality: 'Davao City',
      country: 'PH',
    }),
    undefined,
  );
  assert.equal(
    normalizeAddressStreet('Fika Cafe, Davao City, Davao del Sur, Philippines', {
      name: 'Fika Cafe',
      locality: 'Davao City',
      country: 'PH',
    }),
    undefined,
  );

  // Punctuation separator between region and postal code
  assert.equal(
    normalizeAddressStreet('100 Broadway, New York, NY - 10005, United States of America', {
      locality: 'New York',
      region: 'NY',
      postalCode: '10005',
      country: 'US',
    }),
    '100 Broadway',
  );

  // Postal-like suffix stripped with locality even when postalCode is absent
  assert.equal(
    normalizeAddressStreet('10 Downing St, London SW1A 2AA, United Kingdom', {
      locality: 'London',
      country: 'GB',
    }),
    '10 Downing St',
  );
  assert.equal(
    normalizeAddressStreet('10 Tech Parkway, Singapore 138567', {
      locality: 'Singapore',
      country: 'SG',
    }),
    '10 Tech Parkway',
  );
  assert.equal(
    normalizeAddressStreet('10 Downing St, London Road, United Kingdom', {
      locality: 'London',
      country: 'GB',
    }),
    '10 Downing St, London Road',
  );
  assert.equal(
    normalizeAddressStreet('123 Main St, Davao City Phase 2, Philippines', {
      locality: 'Davao City',
      country: 'PH',
    }),
    '123 Main St, Davao City Phase 2',
  );
});
