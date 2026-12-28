import assert from 'node:assert/strict';
import test from 'node:test';
import {
  formatTimestampInTimeZone,
  markdownToPlainText,
  normalizeAddressStreet,
} from '../../src/resolver/normalize.js';

test('formatTimestampInTimeZone converts instants and preserves special forms', () => {
  const cases: Array<[string, string | undefined, string]> = [
    ['2026-09-19T04:00:00.000Z', 'Asia/Manila', '2026-09-19T12:00:00+08:00'],
    ['2026-09-19T18:00:00.000Z', 'Asia/Manila', '2026-09-20T02:00:00+08:00'],
    ['2026-09-19T04:00:00.123456Z', 'Asia/Manila', '2026-09-19T12:00:00.123456+08:00'],
    ['2026-03-08T06:59:59Z', 'America/New_York', '2026-03-08T01:59:59-05:00'],
    ['2026-03-08T07:00:00Z', 'America/New_York', '2026-03-08T03:00:00-04:00'],
    ['2026-01-15T10:00:00Z', 'Pacific/Chatham', '2026-01-15T23:45:00+13:45'],
    ['2026-01-15T18:00:00.000Z', 'Europe/London', '2026-01-15T18:00:00+00:00'],
    ['2026-11-20T16:00:00.000Z', 'UTC', '2026-11-20T16:00:00.000Z'],
    ['2026-11-20T16:00:00.000Z', 'Etc/UTC', '2026-11-20T16:00:00.000Z'],
    ['2026-12-01', 'Asia/Manila', '2026-12-01'],
    ['2026-12-01T14:30:00', 'Asia/Manila', '2026-12-01T14:30:00'],
    ['2026-02-30T04:00:00.000Z', 'Asia/Manila', '2026-02-30T04:00:00.000Z'],
    ['2026-09-19T04:00:00.000Z', 'Not/A_Zone', '2026-09-19T04:00:00.000Z'],
    ['2026-09-19T04:00:00.000Z', undefined, '2026-09-19T04:00:00.000Z'],
  ];
  for (const [input, tz, expected] of cases) {
    assert.equal(formatTimestampInTimeZone(input, tz), expected, `${input} in ${tz}`);
  }
});

test('markdownToPlainText strips Markdown/HTML cleanly while preserving content and URLs', () => {
  assert.equal(markdownToPlainText('   \r\n  '), '');
  assert.equal(
    markdownToPlainText(
      '## Agenda\n\nJoin **us** for `snake_case_var` &amp; [Wiki](https://en.wikipedia.org/wiki/Foo_(bar)).\n\n- [https://example.com](https://example.com)\n- [example.com/a](https://example.com/a)\n- [Click](javascript:alert(1)) and ![Banner](https://img.example/a.png)\n\n> Quoted _text_ with 2 * 3 = 6\n\n---\n\n```\nconst x = **raw**;\n```',
    ),
    'Agenda\n\nJoin us for snake_case_var & Wiki (https://en.wikipedia.org/wiki/Foo_(bar)).\n\n- https://example.com\n- https://example.com/a\n- Click and Banner\n\nQuoted text with 2 * 3 = 6\n\nconst x = **raw**;',
  );
  assert.equal(
    markdownToPlainText(
      '<p>Join <strong>our</strong> **event** &amp; visit <https://example.com/live>!</p><p>[Docs](https://example.com/docs)</p>',
    ),
    'Join our event & visit https://example.com/live!\n\nDocs (https://example.com/docs)',
  );
  assert.equal(
    markdownToPlainText(
      'See https://example.com/_foo_/ and <mailto:team@example.com> &mdash; Q&amp;A',
    ),
    'See https://example.com/_foo_/ and team@example.com \u2014 Q&A',
  );
});

test('normalizeAddressStreet strips duplicated venue/trailing parts without false positives', () => {
  assert.equal(
    normalizeAddressStreet('123 Main St, Manila, Philippines', {}),
    '123 Main St, Manila, Philippines',
  );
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
    normalizeAddressStreet('10 Downing St, London SW1A 2AA, United Kingdom', {
      locality: 'London',
      country: 'GB',
    }),
    '10 Downing St',
  );
  // False-positive guards & full duplication
  assert.equal(
    normalizeAddressStreet('Manila Ave, Makati', { locality: 'Manila', country: 'PH' }),
    'Manila Ave, Makati',
  );
  assert.equal(
    normalizeAddressStreet('10 Downing St, London Road, United Kingdom', {
      locality: 'London',
      country: 'GB',
    }),
    '10 Downing St, London Road',
  );
  assert.equal(
    normalizeAddressStreet('123 Main St, Makati, Bldg B', { locality: 'Makati', country: 'PH' }),
    '123 Main St, Makati, Bldg B',
  );
  assert.equal(
    normalizeAddressStreet('Davao City, Philippines', { locality: 'Davao City', country: 'PH' }),
    undefined,
  );
});
