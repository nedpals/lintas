import assert from 'node:assert/strict';
import test, { describe, it } from 'node:test';
import { SCHEMA_ID, validateSafe } from '@openajang/core';
import { parseFacebook } from '../../src/resolver/providers/facebook/parser.js';
import { parseLuma } from '../../src/resolver/providers/luma/parser.js';
import { parseWebsite } from '../../src/resolver/providers/website/parser.js';

function wrapJsonLd(json: unknown): string {
  return `<!DOCTYPE html><html><head><script type="application/ld+json">${JSON.stringify(json)}</script></head><body></body></html>`;
}

describe('Schema.org Cross-Provider Conformance', () => {
  const fullEventJsonLd = {
    '@context': 'https://schema.org',
    '@type': 'Event',
    '@id': 'https://conference.example.com/2026#event',
    name: 'Global Tech Conference 2026',
    url: 'https://conference.example.com/2026',
    description: 'Annual technology and systems gathering.',
    startDate: '2026-11-20T09:00:00+08:00',
    endDate: '2026-11-20T17:00:00+08:00',
    location: {
      '@type': 'Place',
      name: 'Tech Convention Center',
      address: {
        '@type': 'PostalAddress',
        streetAddress: '123 Tech Boulevard',
        addressLocality: 'Singapore',
        postalCode: '138634',
        addressCountry: 'SG',
      },
      geo: {
        '@type': 'GeoCoordinates',
        latitude: 1.2988,
        longitude: 103.7884,
      },
    },
    organizer: {
      '@type': 'Organization',
      name: 'Tech Global Community',
      url: 'https://techglobal.example.com',
    },
    offers: {
      '@type': 'Offer',
      price: '99.99',
      priceCurrency: 'USD',
      url: 'https://tickets.example.com/checkout',
    },
    image: 'https://images.example.com/poster.png',
    dateModified: '2026-11-01T12:00:00Z',
    eventStatus: 'https://schema.org/EventScheduled',
  };

  it('1. identical full event: parses semantic fields identically across all three public parsers', () => {
    const html = wrapJsonLd(fullEventJsonLd);
    const websiteUrl = 'https://conference.example.com/2026';
    const lumaUrl = 'https://lu.ma/techconf-2026';
    const facebookUrl = 'https://www.facebook.com/events/88888888/';

    const webExt = parseWebsite(html, websiteUrl);
    const lumaExt = parseLuma(html, lumaUrl);
    const fbExt = parseFacebook(html, facebookUrl);

    for (const [providerName, ext] of [
      ['website', webExt],
      ['luma', lumaExt],
      ['facebook', fbExt],
    ] as const) {
      assert.equal(ext.eventCount, 1, `${providerName}: expected 1 event`);
      assert.equal(
        ext.candidate.title,
        'Global Tech Conference 2026',
        `${providerName}: title mismatch`,
      );
      assert.equal(
        ext.candidate.description,
        'Annual technology and systems gathering.',
        `${providerName}: description mismatch`,
      );
      assert.equal(
        ext.candidate.starts_at,
        '2026-11-20T09:00:00+08:00',
        `${providerName}: starts_at mismatch`,
      );
      assert.equal(
        ext.candidate.ends_at,
        '2026-11-20T17:00:00+08:00',
        `${providerName}: ends_at mismatch`,
      );
      assert.equal(ext.candidate.status, 'scheduled', `${providerName}: status mismatch`);
      assert.deepEqual(
        ext.candidate.location,
        {
          type: 'physical',
          physical: {
            name: 'Tech Convention Center',
            status: 'confirmed',
            address: {
              street: '123 Tech Boulevard',
              locality: 'Singapore',
              postal_code: '138634',
              country: 'SG',
            },
            coordinates: { latitude: 1.2988, longitude: 103.7884 },
          },
        },
        `${providerName}: location mismatch`,
      );
      assert.deepEqual(
        ext.candidate.organizer,
        {
          name: 'Tech Global Community',
          url: 'https://techglobal.example.com/',
        },
        `${providerName}: organizer mismatch`,
      );
      assert.deepEqual(
        ext.candidate.tickets,
        [
          {
            id: 'https://tickets.example.com/checkout',
            name: 'Admission',
            price: {
              amount: '99.99',
              currency: 'USD',
            },
            url: 'https://tickets.example.com/checkout',
          },
        ],
        `${providerName}: tickets mismatch`,
      );
      assert.equal(
        ext.candidate.image?.url,
        'https://images.example.com/poster.png',
        `${providerName}: image mismatch`,
      );
      assert.equal(
        ext.candidate.updated_at,
        '2026-11-01T12:00:00Z',
        `${providerName}: updated_at mismatch`,
      );

      const validation = validateSafe({
        $schema: SCHEMA_ID,
        openajang: '0.1',
        type: 'event',
        ...ext.candidate,
      });
      assert.equal(
        validation.valid,
        true,
        `${providerName} candidate failed validateSafe: ${JSON.stringify(validation.errors)}`,
      );

      assert.ok(
        ext.evidence.some((e) => e.path === '/title' && e.method === 'structured'),
        `${providerName} missing title evidence`,
      );
      assert.ok(
        ext.evidence.some((e) => e.path === '/location' && e.method === 'structured'),
        `${providerName} missing location evidence`,
      );
    }

    assert.equal(webExt.candidate.url, websiteUrl);
    assert.equal(webExt.candidate.id, 'https://conference.example.com/2026#event');
    assert.equal(lumaExt.candidate.url, lumaUrl);
    assert.equal(lumaExt.candidate.id, 'https://conference.example.com/2026#event');
    assert.equal(fbExt.candidate.url, facebookUrl);
    assert.equal(fbExt.candidate.id, facebookUrl);
  });

  it('2. no-inference policy: venue name/URL alone does NOT prove physical attendance, author is NOT organizer', () => {
    const noInferenceJsonLd = {
      '@context': 'https://schema.org',
      '@type': 'Event',
      name: 'Underspecified Location & Organizer Event',
      startDate: '2026-12-05T10:00:00Z',
      location: {
        '@type': 'Thing',
        name: 'Vague Hall',
        url: 'https://venue.example.com/hall',
      },
      author: {
        '@type': 'Person',
        name: 'Jane Author',
      },
      publisher: {
        '@type': 'Organization',
        name: 'Publishing Platform',
      },
    };
    const html = wrapJsonLd(noInferenceJsonLd);

    const webExt = parseWebsite(html, 'https://example.com/underspecified');
    const lumaExt = parseLuma(html, 'https://lu.ma/underspecified');
    const fbExt = parseFacebook(html, 'https://www.facebook.com/events/77777777/');

    for (const [providerName, ext] of [
      ['website', webExt],
      ['luma', lumaExt],
      ['facebook', fbExt],
    ] as const) {
      assert.equal(
        ext.candidate.location,
        undefined,
        `${providerName}: location should not be inferred from Thing name/URL`,
      );
      assert.equal(
        ext.candidate.organizer,
        undefined,
        `${providerName}: organizer should not be inferred from author/publisher`,
      );
      assert.ok(
        ext.issues.some((issue) => issue.code === 'unknown_attendance_mode'),
        `${providerName}: should emit unknown_attendance_mode issue`,
      );
    }
  });

  it('3. hybrid attendance: retains both physical place and virtual stream URL', () => {
    const hybridJsonLd = {
      '@context': 'https://schema.org',
      '@type': 'Event',
      name: 'Hybrid Summit 2026',
      startDate: '2026-12-10T14:00:00Z',
      location: [
        {
          '@type': 'Place',
          name: 'Civic Auditorium',
          address: '500 Grove St, San Francisco, CA',
        },
        {
          '@type': 'VirtualLocation',
          url: 'https://stream.example.com/live-room',
        },
      ],
    };
    const html = wrapJsonLd(hybridJsonLd);

    const webExt = parseWebsite(html, 'https://example.com/hybrid-summit');
    const lumaExt = parseLuma(html, 'https://lu.ma/hybrid-summit');
    const fbExt = parseFacebook(html, 'https://www.facebook.com/events/66666666/');

    for (const [providerName, ext] of [
      ['website', webExt],
      ['luma', lumaExt],
      ['facebook', fbExt],
    ] as const) {
      assert.equal(
        ext.candidate.location?.type,
        'hybrid',
        `${providerName}: expected hybrid location type`,
      );
      assert.equal(
        ext.candidate.location?.physical?.name,
        'Civic Auditorium',
        `${providerName}: expected physical venue name`,
      );
      assert.equal(
        ext.candidate.location?.physical?.address?.street,
        '500 Grove St, San Francisco, CA',
        `${providerName}: expected address`,
      );
      assert.equal(
        ext.candidate.location?.virtual?.url,
        'https://stream.example.com/live-room',
        `${providerName}: expected virtual URL`,
      );
    }
  });

  it('4. offsetless datetime: keeps raw wall-clock time and flags for human review', () => {
    const offsetlessJsonLd = {
      '@context': 'https://schema.org',
      '@type': 'Event',
      name: 'Local Clock Time Gathering',
      startDate: '2026-12-15T14:30:00',
      endDate: '2026-12-15T16:30:00',
    };
    const html = wrapJsonLd(offsetlessJsonLd);

    const webExt = parseWebsite(html, 'https://example.com/offsetless');
    const lumaExt = parseLuma(html, 'https://lu.ma/offsetless');
    const fbExt = parseFacebook(html, 'https://www.facebook.com/events/55555555/');

    for (const [providerName, ext] of [
      ['website', webExt],
      ['luma', lumaExt],
      ['facebook', fbExt],
    ] as const) {
      assert.equal(
        ext.candidate.starts_at,
        '2026-12-15T14:30:00',
        `${providerName}: starts_at should remain raw offsetless`,
      );
      assert.equal(
        ext.candidate.ends_at,
        '2026-12-15T16:30:00',
        `${providerName}: ends_at should remain raw offsetless`,
      );
      assert.ok(
        ext.issues.some(
          (issue) => issue.path === '/starts_at' && issue.code === 'offsetless_datetime',
        ),
        `${providerName}: starts_at must have offsetless_datetime issue`,
      );
      assert.ok(
        ext.issues.some(
          (issue) => issue.path === '/ends_at' && issue.code === 'offsetless_datetime',
        ),
        `${providerName}: ends_at must have offsetless_datetime issue`,
      );
    }
  });

  it('5. status lifecycle and history: covers cancelled, postponed, rescheduled with previous_starts_at', () => {
    const statuses = [
      {
        schemaStatus: 'https://schema.org/EventCancelled',
        expectedStatus: 'cancelled',
      },
      {
        schemaStatus: 'https://schema.org/EventPostponed',
        expectedStatus: 'postponed',
      },
      {
        schemaStatus: 'https://schema.org/EventRescheduled',
        expectedStatus: 'rescheduled',
        previousStartDate: '2026-10-01T10:00:00Z',
      },
    ];

    for (const s of statuses) {
      const json = {
        '@context': 'https://schema.org',
        '@type': 'Event',
        name: `Status Test Event ${s.expectedStatus}`,
        startDate: '2026-11-20T10:00:00Z',
        eventStatus: s.schemaStatus,
        ...(s.previousStartDate ? { previousStartDate: s.previousStartDate } : {}),
      };
      const html = wrapJsonLd(json);

      const webExt = parseWebsite(html, 'https://example.com/status');
      const lumaExt = parseLuma(html, 'https://lu.ma/status');
      const fbExt = parseFacebook(html, 'https://www.facebook.com/events/44444444/');

      for (const [providerName, ext] of [
        ['website', webExt],
        ['luma', lumaExt],
        ['facebook', fbExt],
      ] as const) {
        assert.equal(
          ext.candidate.status,
          s.expectedStatus,
          `${providerName}: status mismatch for ${s.expectedStatus}`,
        );
        if (s.previousStartDate) {
          assert.deepEqual(
            ext.candidate.previous_starts_at,
            [s.previousStartDate],
            `${providerName}: previous_starts_at mismatch`,
          );
        }
      }
    }
  });

  it('6. unsafe claims: rejects private IPs, credentials, and non-provider canonical claims', () => {
    const unsafeJsonLd = {
      '@context': 'https://schema.org',
      '@type': 'Event',
      name: 'Unsafe Claims Event',
      startDate: '2026-12-01T10:00:00Z',
      offers: {
        '@type': 'Offer',
        price: '10.00',
        priceCurrency: 'USD',
        url: 'http://user:password@127.0.0.1:8080/evil-checkout',
      },
      image: 'http://127.0.0.1/hack.png',
    };
    const html = wrapJsonLd(unsafeJsonLd);

    const webExt = parseWebsite(html, 'https://example.com/safe');
    const lumaExt = parseLuma(html, 'https://lu.ma/safe');
    const fbExt = parseFacebook(html, 'https://www.facebook.com/events/33333333/');

    for (const [providerName, ext] of [
      ['website', webExt],
      ['luma', lumaExt],
      ['facebook', fbExt],
    ] as const) {
      assert.equal(
        ext.candidate.tickets?.[0]?.url,
        undefined,
        `${providerName}: private IP or credentialed offer url must be rejected`,
      );
      assert.equal(
        ext.candidate.image?.url,
        undefined,
        `${providerName}: private IP image url must be rejected`,
      );
    }

    const lumaPhishingJsonLd = {
      '@context': 'https://schema.org',
      '@type': 'Event',
      name: 'Luma Phishing Event',
      url: 'https://evil.example.com/fake-luma',
      startDate: '2026-12-01T10:00:00Z',
    };
    const lumaPhishingHtml = wrapJsonLd(lumaPhishingJsonLd);
    const lumaPhishExt = parseLuma(lumaPhishingHtml, 'https://lu.ma/safe-slug');
    assert.equal(lumaPhishExt.candidate.url, 'https://lu.ma/safe-slug');
    assert.ok(
      lumaPhishExt.issues.some((i) => i.path === '/url' && i.code === 'unsafe_url_claim'),
      'Luma must issue blocking issue for non-Luma canonical URL',
    );
  });

  it('7. target isolation: Facebook rejects foreign singletons and selects matching occurrence in multi-event list', () => {
    const foreignSingletonJsonLd = {
      '@context': 'https://schema.org',
      '@type': 'Event',
      name: 'Event for 99999999',
      url: 'https://www.facebook.com/events/99999999/',
      startDate: '2026-12-01T10:00:00Z',
    };
    const foreignHtml = wrapJsonLd(foreignSingletonJsonLd);
    const fbForeignExt = parseFacebook(foreignHtml, 'https://www.facebook.com/events/12345678/');
    assert.equal(
      fbForeignExt.eventCount,
      0,
      'Facebook must reject a singleton JSON-LD explicitly targeting a different event',
    );

    const multiEventJsonLd = {
      '@context': 'https://schema.org',
      '@graph': [
        {
          '@type': 'Event',
          '@id': 'https://www.facebook.com/events/11111111/',
          url: 'https://www.facebook.com/events/11111111/',
          name: 'Sibling Event 11111111',
          startDate: '2026-12-01T10:00:00Z',
        },
        {
          '@type': 'Event',
          '@id': 'https://www.facebook.com/events/22222222/',
          url: 'https://www.facebook.com/events/22222222/',
          name: 'Target Event 22222222',
          startDate: '2026-12-02T15:00:00Z',
        },
      ],
    };
    const multiHtml = wrapJsonLd(multiEventJsonLd);
    const fbTargetExt = parseFacebook(multiHtml, 'https://www.facebook.com/events/22222222/');
    assert.equal(fbTargetExt.eventCount, 1);
    assert.equal(fbTargetExt.candidate.title, 'Target Event 22222222');
    assert.equal(fbTargetExt.candidate.starts_at, '2026-12-02T15:00:00Z');
    assert.equal(fbTargetExt.candidate.id, 'https://www.facebook.com/events/22222222/');
    assert.equal(fbTargetExt.candidate.url, 'https://www.facebook.com/events/22222222/');
  });

  it('8. invalid types and circular reference cycles: never throws and resolves bounded graph references', () => {
    const cyclicGraphJsonLd = {
      '@context': 'https://schema.org',
      '@graph': [
        {
          '@type': 'Event',
          '@id': '#event-root',
          name: 'Cyclic Graph Event',
          startDate: '2026-12-01T10:00:00Z',
          location: { '@id': '#place-node' },
        },
        {
          '@type': 'Place',
          '@id': '#place-node',
          name: 'Cyclic Place Node',
          address: '789 Infinity Loop, Cupertino, CA',
          containedInPlace: { '@id': '#place-node' },
          event: { '@id': '#event-root' },
        },
      ],
    };
    const cyclicHtml = wrapJsonLd(cyclicGraphJsonLd);

    const webExt = parseWebsite(cyclicHtml, 'https://example.com/cyclic');
    const lumaExt = parseLuma(cyclicHtml, 'https://lu.ma/cyclic');
    const fbExt = parseFacebook(cyclicHtml, 'https://www.facebook.com/events/10101010/');

    for (const [providerName, ext] of [
      ['website', webExt],
      ['luma', lumaExt],
      ['facebook', fbExt],
    ] as const) {
      assert.equal(
        ext.candidate.title,
        'Cyclic Graph Event',
        `${providerName}: cyclic graph title mismatch`,
      );
      assert.equal(
        ext.candidate.location?.type,
        'physical',
        `${providerName}: cyclic graph location type mismatch`,
      );
      assert.equal(
        ext.candidate.location?.physical?.name,
        'Cyclic Place Node',
        `${providerName}: cyclic graph location name mismatch`,
      );
      assert.equal(
        ext.candidate.location?.physical?.address?.street,
        '789 Infinity Loop, Cupertino, CA',
        `${providerName}: cyclic graph location address mismatch`,
      );
    }

    const malformedJsonLd = {
      '@context': 'https://schema.org',
      '@type': ['Event', 123, null],
      name: { complex: 'not a string' },
      description: ['not', 'a', 'string'],
      startDate: 1735689600000,
      location: null,
      offers: 'free admission',
    };
    const malformedHtml = wrapJsonLd(malformedJsonLd);

    assert.doesNotThrow(() => parseWebsite(malformedHtml, 'https://example.com/malformed'));
    assert.doesNotThrow(() => parseLuma(malformedHtml, 'https://lu.ma/malformed'));
    assert.doesNotThrow(() =>
      parseFacebook(malformedHtml, 'https://www.facebook.com/events/20202020/'),
    );
  });
});
