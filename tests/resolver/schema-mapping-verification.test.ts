import assert from 'node:assert/strict';
import test from 'node:test';
import { parseFacebook } from '../../src/resolver/providers/facebook/parser.js';
import { parseLuma } from '../../src/resolver/providers/luma/parser.js';
import { parseWebsite } from '../../src/resolver/providers/website/parser.js';

const event = {
  '@type': 'Event',
  name: 'Workshop',
  startDate: '2026-12-01T10:00:00Z',
  organizer: { name: 'Community' },
  location: { '@type': 'Place', name: 'Hall' },
};
const html = (data: unknown) =>
  `<script type="application/ld+json">${JSON.stringify(data)}</script>`;

test('parent mapping: a singleton recurring occurrence is not rejected for having a parent ID', () => {
  const url = 'https://www.facebook.com/events/123/456/';
  const result = parseFacebook(html({ ...event, url }), url);
  assert.equal(result.eventCount, 1);
  assert.equal(result.candidate.url, url);
  assert.equal(result.candidate.starts_at, event.startDate);
});

test('parent mapping: explicit relative and conflicting occurrence claims cannot substitute an event', () => {
  for (const claim of [{ url: '/events/999/' }, { url: '/events/123/', '@id': '/events/999/' }]) {
    assert.equal(
      parseFacebook(html({ ...event, ...claim }), 'https://www.facebook.com/events/123/')
        .eventCount,
      0,
    );
  }
  const sibling = { ...event, url: 'https://www.facebook.com/events/123/456/' };
  assert.equal(parseFacebook(html(sibling), 'https://www.facebook.com/events/123/').eventCount, 0);
});

test('parent mapping: multiple occurrence selection accepts relative @id and excludes sibling times', () => {
  const selected = { ...event, '@id': '/events/123/456/', startDate: '2026-12-02T10:00:00Z' };
  const sibling = { ...event, '@id': '/events/123/789/' };
  const result = parseFacebook(
    html([sibling, selected]),
    'https://www.facebook.com/events/123/456/',
  );
  assert.equal(result.eventCount, 1);
  assert.equal(result.candidate.starts_at, selected.startDate);
});

test('parent mapping: missing virtual access information stays unresolved across providers', () => {
  const data = { ...event, location: { '@type': 'VirtualLocation', name: 'Zoom' } };
  for (const [parse, url] of [
    [parseFacebook, 'https://www.facebook.com/events/123/'],
    [parseLuma, 'https://luma.com/workshop'],
    [parseWebsite, 'https://events.example.org/workshop'],
  ] as const) {
    const result = parse(html(data), url);
    assert.ok(
      result.issues.some((issue) => issue.code === 'missing_virtual_access_info'),
      JSON.stringify(result),
    );
  }
});
