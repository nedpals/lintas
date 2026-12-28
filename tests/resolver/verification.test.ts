import assert from 'node:assert/strict';
import test from 'node:test';
import { validateSafe } from '@openajang/core';
import { resolveUrl } from '../../src/resolver/resolver.js';
import { parseFacebook } from '../../src/resolver/providers/facebook/parser.js';
import { fetchSafePage } from '../../src/resolver/transport.js';

const now = () => new Date('2026-11-03T12:00:00Z');
const lumaUrl = 'https://luma.com/acceptance';
function lumaPage(changes: Record<string, unknown> = {}) {
  const data = {
    event: {
      api_id: 'evt-acceptance',
      url: 'acceptance',
      name: 'Community Workshop',
      start_at: '2026-12-01T04:00:00.000Z',
      end_at: '2026-12-01T06:00:00.000Z',
      timezone: 'Asia/Manila',
      location_type: 'offline',
      geo_address_info: {
        address: 'Community Hall',
        city: 'Davao City',
        country_code: 'PH',
        full_address: 'Example Street, Davao City, Philippines',
      },
      ...changes,
    },
    hosts: [{ api_id: 'usr-example', name: 'Example Community', username: 'example-community' }],
    description_mirror: {
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Bring your laptop.' }] }],
    },
  };
  return `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({ props: { pageProps: { initialData: { data } } } })}</script>`;
}
async function resolveHtml(html: string) {
  return resolveUrl(lumaUrl, { now, fetchPage: async () => ({ html, finalUrl: lumaUrl }) });
}

test('acceptance: real-shaped Luma hydration exports a schema-valid event', async () => {
  const result = await resolveHtml(lumaPage());
  assert.equal(result.outcome, 'ready', JSON.stringify(result));
  if (result.outcome !== 'ready') return;
  assert.equal(validateSafe(result.event).valid, true);
  assert.equal(result.event.title, 'Community Workshop');
  assert.equal(result.event.organizer.name, 'Example Community');
  assert.equal(result.event.location.type, 'physical');
  assert.equal(Date.parse(result.event.starts_at), Date.parse('2026-12-01T04:00:00Z'));
  assert.equal(result.sources[0].retrievedAt, now().toISOString());
  assert.ok(result.evidence.some((item) => item.path === '/title'));
});

test('acceptance: known clock time without offset cannot become a ready date-only event', async () => {
  const result = await resolveHtml(
    lumaPage({ start_at: '2026-12-01T12:00:00', end_at: null, timezone: null }),
  );
  assert.equal(result.outcome, 'needs_review');
  if (result.outcome === 'needs_review') assert.notEqual(result.candidate.starts_at, '2026-12-01');
});

test('acceptance: missing venue coordinates do not imply online attendance', async () => {
  const result = await resolveHtml(lumaPage({ geo_address_info: null }));
  if (result.outcome === 'ready') {
    assert.equal(result.event.location.type, 'physical');
    assert.equal(result.event.location.physical?.status, 'to_be_announced');
  } else {
    assert.equal(result.outcome, 'needs_review');
  }
});

test('acceptance: past dates do not imply completed', async () => {
  const result = await resolveHtml(lumaPage({ start_at: '2025-01-01T04:00:00Z', end_at: null }));
  assert.equal(result.outcome, 'ready', JSON.stringify(result));
  if (result.outcome === 'ready') assert.equal(result.event.status, 'scheduled');
});

test('acceptance: gated online attendance needs review without public access information', async () => {
  const result = await resolveHtml(
    lumaPage({
      location_type: 'zoom',
      geo_address_info: null,
      virtual_info: { has_access: false },
    }),
  );
  assert.equal(result.outcome, 'needs_review');
  assert.ok(result.issues.some((issue) => issue.code === 'missing_virtual_access_info'));
});

test('acceptance: a location name alone cannot establish virtual attendance', async () => {
  const event = {
    '@type': 'Event',
    name: 'Workshop',
    startDate: '2026-12-01T04:00:00Z',
    organizer: { name: 'Example Community' },
    location: { name: 'Meetup Hall', url: 'https://example.com/hall' },
  };
  const result = await resolveHtml(
    `<script type="application/ld+json">${JSON.stringify(event)}</script>`,
  );
  assert.equal(result.outcome, 'needs_review');
});

test('acceptance: unsupported destinations are rejected before retrieval', async () => {
  for (const url of [
    'http://luma.com/a',
    'https://luma.com.evil.test/a',
    'https://u:p@luma.com/a',
    'https://www.facebook.com/profile.php?id=123',
    'https://127.0.0.1/events/123',
  ]) {
    let fetched = false;
    const result = await resolveUrl(url, {
      now,
      fetchPage: async () => {
        fetched = true;
        throw new Error('unexpected fetch');
      },
    });
    assert.equal(result.outcome, 'failed', url);
    assert.equal(fetched, false, url);
  }
});

test('acceptance: Facebook does not substitute a different embedded event', () => {
  const html = `<script>${JSON.stringify({ event: { id: '999999999999', name: 'Unrelated event', day_time_sentence: 'Tomorrow', start_timestamp: 1796112000, is_online: false } })}</script>`;
  const result = parseFacebook(html, 'https://www.facebook.com/events/111111111111/');
  assert.ok(
    result.eventCount === 0 || result.candidate.title !== 'Unrelated event',
    JSON.stringify(result),
  );
});

test('acceptance: a null Facebook venue alone cannot establish physical attendance', () => {
  const html = `<script>${JSON.stringify({ event: { id: '111111111111', name: 'Ambiguous event', day_time_sentence: 'Tomorrow', start_timestamp: 1796112000 }, event_place: null, event_hosts_that_can_view_guestlist: [{ name: 'Example Community' }] })}</script>`;
  const result = parseFacebook(html, 'https://www.facebook.com/events/111111111111/');
  assert.ok(
    !result.candidate.location || result.issues.some((issue) => issue.severity === 'blocking'),
    JSON.stringify(result),
  );
});

test('acceptance: JSON-LD cannot substitute an explicitly different Facebook event', () => {
  const html = `<script type="application/ld+json">${JSON.stringify({ '@type': 'Event', name: 'Different event', url: 'https://www.facebook.com/events/999999999999/' })}</script>`;
  assert.equal(parseFacebook(html, 'https://www.facebook.com/events/111111111111/').eventCount, 0);
});

test('acceptance: malformed Facebook epoch values return a failure without throwing', () => {
  const html = `<script>${JSON.stringify({ event: { id: '111111111111', name: 'Workshop', start_timestamp: 1e100 } })}</script>`;
  assert.equal(parseFacebook(html, 'https://www.facebook.com/events/111111111111/').eventCount, 0);
});

test('acceptance: redirects cannot change a selected Facebook occurrence', async () => {
  await assert.rejects(
    fetchSafePage('https://www.facebook.com/events/123/456/', {
      dnsLookup: async () => [{ address: '8.8.8.8', family: 4 }],
      requestHandler: async () => ({
        statusCode: 302,
        headers: { location: 'https://www.facebook.com/events/123/?event_time_id=789' },
        body: '',
      }),
    }),
    (error: any) => error.code === 'ERR_DISALLOWED_REDIRECT',
  );
});
