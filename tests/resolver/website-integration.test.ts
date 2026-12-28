import assert from 'node:assert/strict';
import test from 'node:test';
import { SCHEMA_ID, validateSafe } from '@openajang/core';
import { createResolver } from '../../src/resolver/core.js';
import { createDefaultProviders, defaultRegistry } from '../../src/resolver/defaults.js';
import { resolveUrl } from '../../src/resolver/resolver.js';
import { fetchSafePage } from '../../src/resolver/transport.js';
import { parseWebsite } from '../../src/resolver/providers/website/parser.js';

const classifyUrl = (target: string) => defaultRegistry.classifyUrl(target);

const url = 'https://events.example.org/workshop';
const event = {
  '@context': 'https://schema.org',
  '@type': 'Event',
  name: 'Community Workshop',
  url,
  startDate: '2026-12-01T10:00:00+08:00',
  organizer: { '@type': 'Organization', name: 'Example Community' },
  location: { '@type': 'Place', name: 'Community Hall' },
};
const jsonld = (value: unknown) =>
  `<script type="application/ld+json">${JSON.stringify(value)}</script>`;
const publicDns = async () => [{ address: '8.8.8.8', family: 4 }];

test('website integration: structured event resolves to a schema-valid document', async () => {
  const result = await resolveUrl(url, {
    fetchPage: async () => ({ html: jsonld(event), finalUrl: url }),
  });
  assert.equal(result.outcome, 'ready', JSON.stringify(result));
  assert.equal(result.sources[0].platform, 'website');
  if (result.outcome === 'ready') {
    assert.equal(validateSafe(result.event).valid, true);
    assert.equal(result.event.organizer.name, 'Example Community');
    assert.equal(result.event.starts_at, event.startDate);
  }
});

test('website integration: OpenGraph yields a review candidate', async () => {
  const result = await resolveUrl(url, {
    fetchPage: async () => ({
      html: '<meta property="og:title" content="Community Workshop"><meta property="og:site_name" content="Example Publisher"><meta property="og:description" content="An afternoon workshop">',
      finalUrl: url,
    }),
  });
  assert.equal(result.outcome, 'needs_review');
  if (result.outcome === 'needs_review') {
    assert.equal(result.candidate.title, 'Community Workshop');
    assert.equal(result.candidate.organizer, undefined);
    assert.equal(result.candidate.starts_at, undefined);
  }
});

test('website integration: a page title alone is not an event', async () => {
  const result = await resolveUrl(url, {
    fetchPage: async () => ({
      html: '<title>Example company</title><h1>Welcome</h1>',
      finalUrl: url,
    }),
  });
  assert.equal(result.outcome, 'failed');
});

test('website integration: public HTTPS websites route without opening provider directory pages', () => {
  assert.equal(classifyUrl(url).platform, 'native');
  assert.equal(classifyUrl('https://luma.com/workshop').platform, 'luma');
  assert.throws(() => classifyUrl('https://www.facebook.com/profile.php?id=123'));
  for (const target of [
    'https://localhost/a',
    'https://host.local/a',
    'https://127.1/a',
    'https://2130706433/a',
    'https://[::1]/a',
    'https://[::ffff:127.0.0.1]/a',
    'https://[4000::1]/a',
    'https://user:pass@events.example.org/a',
  ]) {
    assert.throws(() => classifyUrl(target), target);
  }
});

test('website integration: cross-domain website redirects recheck DNS before requesting', async () => {
  let requests = 0;
  await assert.rejects(
    fetchSafePage(url, {
      dnsLookup: async (host) =>
        host === 'events.example.org' ? publicDns() : [{ address: '10.0.0.1', family: 4 }],
      requestHandler: async () => {
        requests++;
        return {
          statusCode: 302,
          headers: { location: 'https://private.example.org/secret' },
          body: '',
        };
      },
    }),
    (error: any) => error.code === 'ERR_BLOCKED',
  );
  assert.equal(requests, 1);
});

test('website integration: websites may redirect across public domains', async () => {
  let requests = 0;
  const result = await fetchSafePage(url, {
    dnsLookup: publicDns,
    requestHandler: async () =>
      ++requests === 1
        ? {
            statusCode: 302,
            headers: { location: 'https://tickets.example.org/workshop' },
            body: '',
          }
        : { statusCode: 200, headers: { 'content-type': 'text/html' }, body: jsonld(event) },
  });
  assert.equal(result.finalUrl, 'https://tickets.example.org/workshop');
});

test('website integration: injected retrieval cannot redirect to a private destination', async () => {
  const result = await resolveUrl(url, {
    fetchPage: async () => ({ html: jsonld(event), finalUrl: 'https://127.0.0.1/secret' }),
  });
  assert.equal(result.outcome, 'failed');
});

test('website integration: dispatch uses the final provider after a website redirect', async () => {
  const data = {
    event: {
      name: 'Provider Workshop',
      start_at: '2026-12-01T10:00:00Z',
      location_type: 'offline',
      geo_address_info: { name: 'Community Hall' },
    },
    hosts: [{ name: 'Example Community' }],
  };
  const html = `<script id="__NEXT_DATA__">${JSON.stringify({ props: { pageProps: { initialData: { data } } } })}</script>`;
  const result = await resolveUrl(url, {
    fetchPage: async () => ({ html, finalUrl: 'https://luma.com/provider-workshop' }),
  });
  assert.equal(result.outcome, 'ready', JSON.stringify(result));
  assert.equal(result.sources[0].platform, 'luma');
});

test('website integration: native OpenAjang takes precedence over JSON-LD and OpenGraph', async () => {
  const nativeEvent = {
    $schema: SCHEMA_ID,
    openajang: '0.1' as const,
    type: 'event' as const,
    url,
    title: 'Native Publisher Title',
    starts_at: event.startDate,
    status: 'cancelled' as const,
    organizer: { name: 'Original Organizer' },
    location: { type: 'physical' as const, physical: { name: 'Original Venue' } },
    updated_at: '2026-10-01T10:00:00Z',
  };
  const result = await createResolver({
    providers: createDefaultProviders({
      nativeResolver: async () => ({
        event: nativeEvent,
        sourceRelationship: 'source-linked',
        relationshipWarnings: [],
        validationWarnings: [],
        provenance: {
          suppliedUrl: url,
          finalFetchedUrl: url,
          documentUrl: 'https://events.example.org/event.json',
          declaredEventUrl: url,
          retrievedAt: '2026-11-03T12:00:00Z',
          sourceHost: 'events.example.org',
          redirectHistory: [],
          viaDiscovery: true,
          contentType: 'application/json',
          validators: {},
        },
      }),
    }),
    fetchPage: async () => ({
      html: `<html><head><link rel="alternate" type="application/vnd.openajang+json" href="/event.json"><meta property="og:title" content="Preview Title">${jsonld(event)}</head></html>`,
      finalUrl: url,
    }),
  }).resolveUrl(url);
  assert.equal(result.outcome, 'ready', JSON.stringify(result));
  if (result.outcome === 'ready') assert.deepEqual(result.event, nativeEvent);
  assert.equal(result.nativeProvenance?.documentUrl, 'https://events.example.org/event.json');
});

test('website acceptance: preserve fractional ticket prices without rounding', () => {
  const result = parseWebsite(
    jsonld({
      ...event,
      offers: { '@type': 'Offer', name: 'Workshop ticket', price: '0.1234', priceCurrency: 'USD' },
    }),
    url,
  );
  assert.equal(result.candidate.tickets?.[0]?.price?.amount, '0.1234');
});

test('website acceptance: equivalent absolute and fragment references resolve the same organizer', async () => {
  const graph = {
    '@context': 'https://schema.org',
    '@graph': [
      { '@id': url + '#organizer', '@type': 'Organization', name: 'Referenced Community' },
      { ...event, '@id': url + '#event', organizer: { '@id': '#organizer' } },
    ],
  };
  const result = await resolveUrl(url, {
    fetchPage: async () => ({ html: jsonld(graph), finalUrl: url }),
  });
  assert.equal(result.outcome, 'ready', JSON.stringify(result));
  if (result.outcome === 'ready') {
    assert.equal(result.event.organizer.name, 'Referenced Community');
    assert.equal(result.event.id, url + '#event');
  }
});

test('website acceptance: malformed published end times require review', async () => {
  const result = await resolveUrl(url, {
    fetchPage: async () => ({
      html: jsonld({ ...event, endDate: '2026-12-01T12:30' }),
      finalUrl: url,
    }),
  });
  assert.equal(result.outcome, 'needs_review', JSON.stringify(result));
});

test('website acceptance: deeply nested JSON-LD is bounded without throwing', () => {
  const raw = '{"node":'.repeat(12_000) + '{}' + '}'.repeat(12_000);
  assert.doesNotThrow(() => {
    const result = parseWebsite(`<script type="application/ld+json">${raw}</script>`, url);
    assert.ok(result.issues.length > 0);
  });
});

test('website acceptance: relative identities resolve and unsafe identity schemes require review', () => {
  const relative = parseWebsite(jsonld({ ...event, '@id': './event-identity' }), url);
  assert.equal(relative.candidate.id, 'https://events.example.org/event-identity');
  const unsafe = parseWebsite(jsonld({ ...event, '@id': 'javascript:alert(1)' }), url);
  assert.ok(
    unsafe.issues.some(
      (issue) => issue.code === 'unsafe_url_claim' && issue.severity === 'blocking',
    ),
  );
});

test('website acceptance: null coordinates and aggregate price ranges do not become exact facts', () => {
  const result = parseWebsite(
    jsonld({
      ...event,
      location: {
        '@type': 'Place',
        name: 'Community Hall',
        geo: { latitude: null, longitude: null },
      },
      offers: { '@type': 'AggregateOffer', lowPrice: '10', highPrice: '25', priceCurrency: 'USD' },
    }),
    url,
  );
  assert.equal(result.candidate.location?.physical?.coordinates, undefined);
  assert.equal(result.candidate.tickets, undefined);
});

test('website acceptance: location labels do not invent attendance mode or meeting URLs', async () => {
  const unknown = parseWebsite(jsonld({ ...event, location: 'Online' }), url);
  assert.equal(unknown.candidate.location, undefined);
  const namedOnline = await resolveUrl(url, {
    fetchPage: async () => ({
      html: jsonld({
        ...event,
        eventAttendanceMode: 'https://schema.org/OnlineEventAttendanceMode',
        location: 'Zoom',
      }),
      finalUrl: url,
    }),
  });
  assert.equal(namedOnline.outcome, 'needs_review');
  if (namedOnline.outcome === 'needs_review')
    assert.notEqual(
      namedOnline.candidate.location?.virtual?.url,
      'https://events.example.org/Zoom',
    );
});
