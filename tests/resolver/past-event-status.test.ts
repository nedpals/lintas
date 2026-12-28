import assert from 'node:assert/strict';
import test from 'node:test';
import { createResolver } from '../../src/resolver/core.js';
import type { ResolverProvider } from '../../src/resolver/provider.js';
import type { Candidate } from '../../src/resolver/types.js';

const now = new Date('2026-11-03T12:00:00Z');
const url = 'https://events.example.org/e';

function stubProvider(fields: Partial<Candidate>): ResolverProvider {
  return {
    id: 'stub',
    match: (input) => ({ kind: 'event', canonicalUrl: input.href }),
    resolve: () => ({
      outcome: 'extracted',
      candidate: {
        title: 'Past Event',
        starts_at: '2026-01-10T09:00:00Z',
        time_zone: 'UTC',
        location: { type: 'virtual', virtual: { url: 'https://meet.example.org/x' } },
        organizer: { name: 'Org' },
        ...fields,
      },
      eventCount: 1,
      evidence: [],
      issues: [],
    }),
  };
}

async function resolve(fields: Partial<Candidate>) {
  return createResolver({
    providers: [stubProvider(fields)],
    now: () => now,
    fetchPage: async () => ({ html: '', finalUrl: url }),
  }).resolveUrl(url);
}

const warned = (result: Awaited<ReturnType<typeof resolve>>) =>
  result.issues.find((i) => i.code === 'past_event_status_unverified');

test('past scheduled event: warns, keeps status and outcome', async () => {
  const result = await resolve({ ends_at: '2026-01-10T11:00:00Z' });
  const issue = warned(result);
  assert.equal(issue?.severity, 'warning');
  assert.equal(issue?.path, '/status');
  assert.equal(result.outcome, 'ready');
  if (result.outcome === 'ready') assert.equal(result.event.status, 'scheduled');
});

test('past scheduled event with no end uses the start', async () => {
  assert.ok(warned(await resolve({})));
});

test('ends_at takes precedence over starts_at', async () => {
  const result = await resolve({
    starts_at: '2026-01-10T09:00:00Z',
    ends_at: '2026-12-01T09:00:00Z',
  });
  assert.equal(warned(result), undefined);
});

test('future scheduled event: no warning', async () => {
  const result = await resolve({
    starts_at: '2026-12-01T09:00:00Z',
    ends_at: '2026-12-01T11:00:00Z',
  });
  assert.equal(warned(result), undefined);
  assert.equal(result.outcome, 'ready');
});

test('cancelled and completed events: no warning', async () => {
  assert.equal(warned(await resolve({ status: 'cancelled' })), undefined);
  assert.equal(warned(await resolve({ status: 'completed' })), undefined);
});

test('offset values are compared as instants', async () => {
  // 11:00 at -10:00 is 21:00Z, still ahead of 12:00Z on the same day.
  const live = await resolve({
    starts_at: '2026-11-03T08:00:00-10:00',
    ends_at: '2026-11-03T11:00:00-10:00',
  });
  assert.equal(warned(live), undefined);
  const past = await resolve({
    starts_at: '2026-11-03T08:00:00+08:00',
    ends_at: '2026-11-03T11:00:00+08:00',
  });
  assert.ok(warned(past));
});

test('date-only end counts through the end of that day', async () => {
  assert.equal(
    warned(await resolve({ starts_at: '2026-11-03', ends_at: '2026-11-03' })),
    undefined,
  );
  assert.ok(warned(await resolve({ starts_at: '2026-11-02', ends_at: '2026-11-02' })));
});

test('unparsable date does not throw or warn', async () => {
  const result = await resolve({ starts_at: 'not-a-date', ends_at: 'also-not' });
  assert.equal(warned(result), undefined);
  assert.notEqual(result.outcome, 'failed');
});
