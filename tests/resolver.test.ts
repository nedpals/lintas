import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { meetupProvider } from '../src/resolver/providers/meetup/provider.js';
import { resolveUrl } from '../src/resolver/resolver.js';

const fixturesDir = path.resolve(import.meta.dirname, 'fixtures');
const fixture = (name: string) => fs.readFileSync(path.join(fixturesDir, name), 'utf-8');

const now = () => new Date('2026-11-03T12:00:00Z');

function fixtureFetcher(name: string) {
  return async (url: string) => ({
    html: fixture(name),
    finalUrl: url,
    contentType: 'text/html',
  });
}

test('copied resolver resolves Luma event pages', async () => {
  const url = 'https://luma.com/ts-tech-meetup-2026';
  const result = await resolveUrl(url, {
    fetchPage: fixtureFetcher('luma-realistic-offline.html'),
    now,
  });
  assert.equal(result.outcome, 'ready');
  if (result.outcome !== 'ready') return;
  assert.equal(result.event.id, 'https://luma.com/event/evt-synthetic-offline-01');
  assert.equal(result.event.title, 'TypeScript Tech Meetup 2026');
});

test('copied resolver preserves cancelled Luma status', async () => {
  const url = 'https://luma.com/cancelled-hackathon';
  const result = await resolveUrl(url, { fetchPage: fixtureFetcher('luma-cancelled.html'), now });
  assert.equal(result.outcome, 'ready');
  if (result.outcome !== 'ready') return;
  assert.equal(result.event.status, 'cancelled');
});

test('copied resolver resolves Bevy, Facebook event, and website fixtures', async () => {
  const cases: Array<[string, string, string]> = [
    [
      'bevy-sync-sip.html',
      'https://gdg.community.dev/events/details/google-gdg-davao-presents-gdg-davao-sync-amp-sip/',
      'GDG Davao Sync & Sip',
    ],
    [
      'facebook-standard.html',
      'https://www.facebook.com/events/2552868275211222/',
      'Tech Community Meetup',
    ],
    [
      'website-schema-ready-physical.html',
      'https://events.example.org/summit-2026',
      'Global TypeScript Summit 2026',
    ],
  ];
  for (const [name, url, title] of cases) {
    const result = await resolveUrl(url, { fetchPage: fixtureFetcher(name), now });
    assert.equal(result.outcome, 'ready', `${name}: ${JSON.stringify(result.issues?.slice(0, 2))}`);
    if (result.outcome === 'ready') assert.equal(result.event.title, title);
  }
});

test('copied Facebook provider rejects post URLs', async () => {
  const url = 'https://www.facebook.com/example/posts/123456789';
  const result = await resolveUrl(url, {
    fetchPage: fixtureFetcher('facebook-standard.html'),
    now,
  });
  assert.equal(result.outcome, 'failed');
});

test('Meetup physical event resolves full description, timezone, organizer, and confirmed venue', async () => {
  const url = 'https://www.meetup.com/gdg-london/events/317386955/';
  const result = await resolveUrl(url, {
    fetchPage: fixtureFetcher('meetup-event-physical.html'),
    now,
  });
  assert.equal(result.outcome, 'ready', JSON.stringify(result.issues));
  if (result.outcome !== 'ready') return;

  assert.equal(result.event.id, 'urn:lintas:meetup:event:317386955');
  assert.equal(result.event.url, url);
  assert.equal(result.event.title, 'Build with AI London');
  assert.match(result.event.description ?? '', /Doors open at 17:45/);
  assert.equal(result.event.description?.includes('...'), false);
  assert.equal(result.event.time_zone, 'Europe/London');
  assert.deepEqual(result.event.organizer, {
    name: 'GDG London',
    url: 'https://www.meetup.com/gdg-london/',
  });
  assert.equal(result.event.location.type, 'physical');
  assert.equal(result.event.location.physical?.status, 'confirmed');
  assert.equal(result.event.location.physical?.name, 'Imperial College London');
  assert.deepEqual(result.event.location.physical?.address, {
    street: 'Exhibition Road',
    locality: 'Greater London',
    country: 'GB',
  });
  assert.deepEqual(result.event.location.physical?.coordinates, {
    latitude: 51.4982,
    longitude: -0.174083,
  });
});

test('Meetup online event without JSON-LD emits virtual TBA with RSVP-gated warning and image', async () => {
  const url = 'https://www.meetup.com/digital-nomad/events/317944800/';
  const result = await resolveUrl(url, {
    fetchPage: fixtureFetcher('meetup-event-online.html'),
    now,
  });
  assert.equal(result.outcome, 'ready', JSON.stringify(result.issues));
  if (result.outcome !== 'ready') return;

  assert.equal(result.event.id, 'urn:lintas:meetup:event:317944800');
  assert.equal(result.event.location.type, 'virtual');
  assert.equal(result.event.location.physical, undefined);
  assert.equal(result.event.location.virtual?.status, 'to_be_announced');
  assert.ok((result.event.location.virtual?.instructions ?? '').length > 0);
  assert.equal(
    result.event.image?.url,
    'https://secure.meetupstatic.com/photos/event/9/8/7/6/highres_317944800.jpeg',
  );
  const warning = result.issues.find((issue) => issue.code === 'virtual_access_rsvp_gated');
  assert.ok(warning);
  assert.equal(warning.severity, 'warning');
});

test('Meetup paid TBA event omits placeholder venue, zero coords, and fabricated registration status', async () => {
  const url = 'https://www.meetup.com/london-ts/events/318001234/';
  const result = await resolveUrl(url, {
    fetchPage: fixtureFetcher('meetup-event-paid-tba.html'),
    now,
  });
  assert.equal(result.outcome, 'ready', JSON.stringify(result.issues));
  if (result.outcome !== 'ready') return;

  assert.equal(result.event.location.type, 'physical');
  assert.equal(result.event.location.physical?.status, 'to_be_announced');
  assert.equal(result.event.location.physical?.name, undefined);
  assert.equal(result.event.location.physical?.coordinates, undefined);
  assert.equal(result.event.tickets?.[0]?.price?.amount, '6.45');
  assert.equal(result.event.tickets?.[0]?.price?.currency, 'GBP');
  assert.equal(result.event.registration?.opens_at, '2026-10-01T08:00:00Z');
  assert.equal(result.event.registration?.closes_at, '2026-11-10T18:00:00Z');
  assert.equal(result.event.registration?.status, undefined);
});

test('Meetup status mapping handles CANCELLED, PAST, DRAFT, JSON-LD fallback, and non-event URLs', async () => {
  const baseHtml = fixture('meetup-event-physical.html');
  const url = 'https://www.meetup.com/gdg-london/events/317386955/';

  const cancelledHtml = baseHtml.replace('"status": "ACTIVE"', '"status": "CANCELLED"');
  const cancelled = await resolveUrl(url, {
    fetchPage: async (u) => ({ html: cancelledHtml, finalUrl: u, contentType: 'text/html' }),
    now,
  });
  assert.equal(cancelled.outcome, 'ready');
  if (cancelled.outcome === 'ready') assert.equal(cancelled.event.status, 'cancelled');

  const pastHtml = baseHtml.replace('"status": "ACTIVE"', '"status": "PAST"');
  const past = await resolveUrl(url, {
    fetchPage: async (u) => ({ html: pastHtml, finalUrl: u, contentType: 'text/html' }),
    now,
  });
  assert.equal(past.outcome, 'ready');
  if (past.outcome === 'ready') assert.equal(past.event.status, 'completed');

  const draftHtml = baseHtml.replace('"status": "ACTIVE"', '"status": "DRAFT"');
  const draft = await resolveUrl(url, {
    fetchPage: async (u) => ({ html: draftHtml, finalUrl: u, contentType: 'text/html' }),
    now,
  });
  assert.ok(draft.outcome === 'blocked' || draft.outcome === 'failed');

  const jsonLdOnlyHtml = baseHtml.replace(/<script id="__NEXT_DATA__"[\s\S]*?<\/script>/, '');
  const jsonLdOnly = await resolveUrl(url, {
    fetchPage: async (u) => ({ html: jsonLdOnlyHtml, finalUrl: u, contentType: 'text/html' }),
    now,
  });
  assert.equal(jsonLdOnly.outcome, 'ready', JSON.stringify(jsonLdOnly.issues));
  if (jsonLdOnly.outcome === 'ready') {
    assert.equal(jsonLdOnly.event.id, 'urn:lintas:meetup:event:317386955');
    assert.equal(jsonLdOnly.event.title, 'Build with AI London');
  }

  assert.throws(
    () => meetupProvider.match(new URL('https://www.meetup.com/durianpy/')),
    /not an event page/i,
  );
});

test('Meetup provider handles alphanumeric recurring IDs, locale/case normalization, and rejects reserved subpaths', async () => {
  const recurringUrl = 'https://meetup.com/en-US/DurianPy/events/qtrjzsydcqb/?rv=me2';
  const match = meetupProvider.match(new URL(recurringUrl));
  assert.deepEqual(match, {
    kind: 'event',
    canonicalUrl: 'https://www.meetup.com/durianpy/events/qtrjzsydcqb/',
    id: 'qtrjzsydcqb',
    redirectPolicy: 'same-provider',
  });

  for (const nonEvent of [
    'https://www.meetup.com/durianpy/events/ical/',
    'https://www.meetup.com/durianpy/events/calendar/',
    'https://www.meetup.com/durianpy/events/past/',
    'https://www.meetup.com/durianpy/events/rss/',
    'https://www.meetup.com/find/events/123456/',
  ]) {
    assert.throws(() => meetupProvider.match(new URL(nonEvent)), /not an event page/i);
  }

  const recurringHtml = fixture('meetup-event-physical.html')
    .replaceAll('317386955', 'qtrjzsydcqb')
    .replaceAll('gdg-london', 'durianpy');
  const resolved = await resolveUrl(recurringUrl, {
    fetchPage: async (u) => ({ html: recurringHtml, finalUrl: u, contentType: 'text/html' }),
    now,
  });
  assert.equal(resolved.outcome, 'ready', JSON.stringify(resolved.issues));
  if (resolved.outcome === 'ready') {
    assert.equal(resolved.event.id, 'urn:lintas:meetup:event:qtrjzsydcqb');
  }
});

test('Meetup JSON-LD fallback and gap-fill sanitize Meetup virtual URLs, unsafe URLs, and stale end dates', async () => {
  const url = 'https://www.meetup.com/digital-nomad/events/317944800/';
  const jsonLdOnlineHtml = `<!doctype html><html><head><script type="application/ld+json">${JSON.stringify(
    {
      '@context': 'https://schema.org',
      '@type': 'Event',
      name: 'Remote Founders Coffee Chat',
      description: 'Casual online hangout.',
      startDate: '2026-12-03T15:00:00Z',
      endDate: '2026-12-03T14:00:00Z',
      eventStatus: 'https://schema.org/EventScheduled',
      eventAttendanceMode: 'https://schema.org/OnlineEventAttendanceMode',
      url,
      image: 'http://insecure.example/cover.jpg',
      location: {
        '@type': 'VirtualLocation',
        url,
      },
      organizer: {
        '@type': 'Organization',
        name: 'Digital Nomad Founders',
        url: 'http://insecure.example/group',
      },
    },
  )}</script></head><body></body></html>`;

  const fallback = await resolveUrl(url, {
    fetchPage: async (u) => ({ html: jsonLdOnlineHtml, finalUrl: u, contentType: 'text/html' }),
    now,
  });
  assert.equal(fallback.outcome, 'ready', JSON.stringify(fallback.issues));
  if (fallback.outcome === 'ready') {
    assert.equal(fallback.event.location.type, 'virtual');
    assert.equal(fallback.event.location.virtual?.url, undefined);
    assert.equal(fallback.event.location.virtual?.status, 'to_be_announced');
    assert.ok((fallback.event.location.virtual?.instructions ?? '').length > 0);
    assert.equal(fallback.event.ends_at, undefined);
    assert.equal(fallback.event.image, undefined);
    assert.equal(fallback.event.organizer?.url, undefined);
    assert.ok(fallback.issues.some((i) => i.code === 'virtual_access_rsvp_gated'));
    assert.equal(
      fallback.issues.some((i) => i.code === 'missing_virtual_access_info'),
      false,
    );
  }

  // Secondary JSON-LD gap-fill must also sanitize Meetup VirtualLocation.url and unsafe URLs.
  const gapFillHtml = `<!doctype html><html><head><script type="application/ld+json">${JSON.stringify(
    {
      '@context': 'https://schema.org',
      '@type': 'Event',
      name: 'Remote Founders Coffee Chat',
      startDate: '2026-12-03T15:00:00Z',
      endDate: '2026-12-03T12:00:00Z',
      eventAttendanceMode: 'https://schema.org/OnlineEventAttendanceMode',
      url,
      image: 'http://insecure.example/cover.jpg',
      location: {
        '@type': 'VirtualLocation',
        url,
      },
    },
  )}</script></head><body><script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
    props: {
      pageProps: {
        event: {
          id: '317944800',
          title: 'Remote Founders Coffee Chat',
          eventUrl: url,
          description: 'Full description from Next data.',
          dateTime: '2026-12-03T15:00:00Z',
          status: 'ACTIVE',
          group: { name: 'Digital Nomad Founders', urlname: 'digital-nomad', timezone: 'UTC' },
        },
      },
    },
  })}</script></body></html>`;

  const gapFilled = await resolveUrl(url, {
    fetchPage: async (u) => ({ html: gapFillHtml, finalUrl: u, contentType: 'text/html' }),
    now,
  });
  assert.equal(gapFilled.outcome, 'ready', JSON.stringify(gapFilled.issues));
  if (gapFilled.outcome === 'ready') {
    assert.equal(gapFilled.event.location.virtual?.url, undefined);
    assert.equal(gapFilled.event.location.virtual?.status, 'to_be_announced');
    assert.equal(gapFilled.event.ends_at, undefined);
    assert.equal(gapFilled.event.image, undefined);
    assert.ok(gapFilled.issues.some((i) => i.code === 'virtual_access_rsvp_gated'));
  }
});

test('Meetup parser handles venues array, hybrid, optional/zero fees, private groups, statuses, entities, meetu.ps, and unrelated Apollo events', async () => {
  const url = 'https://www.meetup.com/gdg-london/events/318888111/';

  // Unrelated Apollo Event:* must not be picked when Event:<urlEventId> is missing.
  const wrongApolloHtml = `<!doctype html><html><body><script id="__NEXT_DATA__" type="application/json">${JSON.stringify(
    {
      props: {
        pageProps: {
          __APOLLO_STATE__: {
            'Event:999999999': {
              __typename: 'Event',
              id: '999999999',
              title: 'Wrong Recommended Event',
              dateTime: '2026-12-05T18:00:00Z',
              eventUrl: 'https://www.meetup.com/other/events/999999999/',
            },
          },
        },
      },
    },
  )}</script></body></html>`;
  const wrongApollo = await resolveUrl(url, {
    fetchPage: async (u) => ({ html: wrongApolloHtml, finalUrl: u, contentType: 'text/html' }),
    now,
  });
  assert.notEqual(wrongApollo.outcome, 'ready');

  // Hybrid + venues array + Tuvalu sentinel primary + optional fee + entities + meetu.ps + CANCELLED_PERM
  const complexHtml = `<!doctype html><html><body><script id="__NEXT_DATA__" type="application/json">${JSON.stringify(
    {
      props: {
        pageProps: {
          event: {
            id: '318888111',
            title: 'Build &amp; Ship &#39;26',
            eventUrl: url,
            description: 'Don&#39;t miss talks &amp; demos.',
            dateTime: '2026-12-10T18:00:00Z',
            endTime: '2026-12-10T18:00:00Z',
            eventType: 'HYBRID',
            status: 'CANCELLED_PERM',
            howToFindUs: 'Link posted at https://meetu.ps/abc123 after RSVP.',
            group: {
              name: 'GDG &amp; Friends',
              urlname: 'gdg-london',
              link: 'http://insecure.example/group',
              timezone: 'Europe/London',
            },
            venue: {
              id: '26906060',
              name: 'Online event',
              lat: -8.521147,
              lng: 179.1962,
            },
            venues: [
              {
                name: 'Campus London',
                address: '4-5 Bonhill St',
                city: 'London',
                country: 'gb',
                lat: 51.5236,
                lng: -0.0853,
              },
            ],
            featuredEventPhoto: {
              source: 'https://127.0.0.1/internal.jpg',
            },
            feeSettings: {
              required: false,
              amount: 10,
              currency: 'eur',
            },
          },
        },
      },
    },
  )}</script></body></html>`;
  const complex = await resolveUrl(url, {
    fetchPage: async (u) => ({ html: complexHtml, finalUrl: u, contentType: 'text/html' }),
    now,
  });
  assert.equal(complex.outcome, 'ready', JSON.stringify(complex.issues));
  if (complex.outcome === 'ready') {
    assert.equal(complex.event.title, "Build & Ship '26");
    assert.equal(complex.event.description, "Don't miss talks & demos.");
    assert.equal(complex.event.status, 'cancelled');
    assert.equal(complex.event.ends_at, undefined);
    assert.equal(complex.event.organizer?.name, 'GDG & Friends');
    assert.equal(complex.event.organizer?.url, 'https://www.meetup.com/gdg-london/');
    assert.equal(complex.event.image, undefined);
    assert.equal(complex.event.tickets, undefined);
    assert.equal(complex.event.location.type, 'hybrid');
    assert.equal(complex.event.location.physical?.status, 'confirmed');
    assert.equal(complex.event.location.physical?.name, 'Campus London');
    assert.equal(complex.event.location.virtual?.url, undefined);
    assert.equal(complex.event.location.virtual?.status, 'to_be_announced');
  }

  // Required fee with lowercase currency is kept and uppercased; amount 0 is omitted.
  const requiredEurHtml = complexHtml.replace('"required":false', '"required":true');
  const requiredEur = await resolveUrl(url, {
    fetchPage: async (u) => ({ html: requiredEurHtml, finalUrl: u, contentType: 'text/html' }),
    now,
  });
  assert.equal(requiredEur.outcome, 'ready');
  if (requiredEur.outcome === 'ready') {
    assert.equal(requiredEur.event.tickets?.[0]?.price?.amount, '10');
    assert.equal(requiredEur.event.tickets?.[0]?.price?.currency, 'EUR');
  }

  const zeroFeeHtml = requiredEurHtml.replace('"amount":10', '"amount":0');
  const zeroFee = await resolveUrl(url, {
    fetchPage: async (u) => ({ html: zeroFeeHtml, finalUrl: u, contentType: 'text/html' }),
    now,
  });
  assert.equal(zeroFee.outcome, 'ready');
  if (zeroFee.outcome === 'ready') {
    assert.equal(zeroFee.event.tickets, undefined);
  }

  // Private group is blocked as event_hidden.
  const privateHtml = complexHtml.replace(
    '"urlname":"gdg-london"',
    '"urlname":"gdg-london","isPrivate":true',
  );
  const privateResult = await resolveUrl(url, {
    fetchPage: async (u) => ({ html: privateHtml, finalUrl: u, contentType: 'text/html' }),
    now,
  });
  assert.ok(privateResult.outcome === 'blocked' || privateResult.outcome === 'failed');
  assert.ok(privateResult.issues.some((i) => i.code === 'event_hidden'));
});
