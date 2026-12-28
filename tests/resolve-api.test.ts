import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import type { OpenAjangEvent } from '@openajang/core';
import { createApp } from '../src/api/app.js';
import { EVENT_TTL_MS } from '../src/build.js';
import { MemoryCache } from '../src/cache.js';
import {
  collectLookupCandidates,
  decideSingleEventResolution,
  RESOLVE_CACHE_TTL_MS,
  resolveSingleEvent,
  type ResolveApiResponse,
} from '../src/resolve-api.js';
import type { ConversionResult } from '../src/resolver/types.js';
import { BridgeStore, type EventRow } from '../src/store.js';

const BASE = 'https://bridge.example';
const START = '2026-11-03T12:00:00.000Z';
const START_MS = Date.parse(START);

function makeEvent(overrides: Partial<OpenAjangEvent> = {}): OpenAjangEvent {
  return {
    openajang: '0.1',
    id: 'https://luma.com/event/evt-sample-1',
    title: 'Sample Tech Meetup',
    url: 'https://luma.com/sample-tech-meetup',
    status: 'scheduled',
    starts_at: '2026-11-10T10:00:00Z',
    timezone: 'UTC',
    attendance_mode: 'offline',
    location: { name: 'Main Hall' },
    updated_at: START,
    publisher: { name: 'lintas' },
    ...overrides,
  } as OpenAjangEvent;
}

function makeReadyResult(url: string, event = makeEvent()): ConversionResult {
  return {
    format: 'openajang-resolver-result',
    version: 1,
    outcome: 'ready',
    event,
    sources: [
      {
        suppliedUrl: url,
        finalUrl: event.url,
        platform: 'luma',
        kind: 'event',
        retrievedAt: START,
        outcome: 'retrieved',
      },
    ],
    evidence: [
      {
        path: '/title',
        sourceIndex: 0,
        locator: 'jsonld:name',
        excerpt: event.title,
        method: 'structured',
      },
    ],
    issues: [],
    modelRuns: [],
  };
}

function makeNeedsReviewResult(url: string): ConversionResult {
  return {
    format: 'openajang-resolver-result',
    version: 1,
    outcome: 'needs_review',
    candidate: { title: 'Incomplete Event', url },
    sources: [
      {
        suppliedUrl: url,
        finalUrl: url,
        platform: 'website',
        kind: 'event',
        retrievedAt: START,
        outcome: 'retrieved',
      },
    ],
    evidence: [
      {
        path: '/title',
        sourceIndex: 0,
        locator: 'meta:og:title',
        excerpt: 'Incomplete Event',
        method: 'structured',
      },
    ],
    issues: [
      {
        code: 'missing_start_time',
        path: '/starts_at',
        message: 'Start time is required.',
        severity: 'blocking',
      },
    ],
    modelRuns: [],
  };
}

function makeFailedResult(url: string): ConversionResult {
  return {
    format: 'openajang-resolver-result',
    version: 1,
    outcome: 'failed',
    error: { code: 'ERR_NO_EVENT_FOUND', message: 'No event identified at target URL' },
    sources: [
      {
        suppliedUrl: url,
        finalUrl: url,
        platform: 'website',
        kind: 'event',
        retrievedAt: START,
        outcome: 'failed',
      },
    ],
    evidence: [],
    issues: [
      {
        code: 'ERR_NO_EVENT_FOUND',
        path: '/url',
        message: 'No event identified at target URL',
        severity: 'blocking',
      },
    ],
    modelRuns: [],
  };
}

function makeEventRow(overrides: Partial<EventRow> = {}): EventRow {
  const event = makeEvent();
  return {
    platform: 'luma',
    sourceId: 'citytech-12345678',
    key: 'eventkey1234567890123456',
    identity: 'https://luma.com/event/evt-sample-1',
    lookupUrl: 'https://luma.com/sample-tech-meetup',
    listingFingerprint: 'fp-1',
    documentJson: JSON.stringify(event),
    canonicalHash: 'hash-1',
    publishedAt: START,
    entryUpdatedAt: START,
    docUpdatedAt: START,
    lastResolvedAt: START,
    lastSeenAt: START,
    provenanceJson: JSON.stringify({
      suppliedUrl: 'https://luma.com/sample-tech-meetup',
      finalUrl: 'https://luma.com/sample-tech-meetup',
      documentUrl: `${BASE}/events/luma/eventkey1234567890123456.json`,
      sourceHost: 'luma.com',
      retrievedAt: START,
      platform: 'luma',
      kind: 'event',
      outcome: 'retrieved',
      redirectHistory: [],
      viaDiscovery: true,
      relationshipWarnings: [],
    }),
    retiredAt: null,
    createdAt: START,
    updatedAt: START,
    ...overrides,
  };
}

function makeTempStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lintas-resolve-'));
  const dbPath = path.join(dir, 'bridge.sqlite');
  const store = new BridgeStore(dbPath);
  return {
    store,
    dbPath,
    counts() {
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const sources = (
          db.prepare('SELECT COUNT(*) AS count FROM sources').get() as {
            count: number;
          }
        ).count;
        const events = (
          db.prepare('SELECT COUNT(*) AS count FROM events').get() as {
            count: number;
          }
        ).count;
        const lookups = (
          db.prepare('SELECT COUNT(*) AS count FROM event_lookups').get() as {
            count: number;
          }
        ).count;
        return { sources, events, lookups };
      } finally {
        db.close();
      }
    },
    indexes() {
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const rows = db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
          .all() as Array<{ name: string }>;
        return rows.map((row) => row.name);
      } finally {
        db.close();
      }
    },
    cleanup() {
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function setup(
  options: {
    resolve?: (url: string) => Promise<ConversionResult>;
    rateLimitMaxRequests?: number;
    resolveCache?: MemoryCache<ResolveApiResponse>;
  } = {},
) {
  const temp = makeTempStore();
  let current = new Date(START);
  const calls: string[] = [];
  const app = createApp({
    store: temp.store,
    publicBaseUrl: BASE,
    now: () => new Date(current.getTime()),
    resolve: async (url) => {
      calls.push(url);
      return options.resolve ? options.resolve(url) : makeReadyResult(url);
    },
    ...(options.resolveCache ? { resolveCache: options.resolveCache } : {}),
    rateLimitMaxRequests: options.rateLimitMaxRequests ?? 120,
    rateLimitWindowMs: 60_000,
  });
  return {
    app,
    store: temp.store,
    counts: temp.counts,
    indexes: temp.indexes,
    cleanup: temp.cleanup,
    calls,
    advance(ms: number) {
      current = new Date(current.getTime() + ms);
    },
  };
}

test('decideSingleEventResolution covers all state machine transitions', () => {
  const freshRow = makeEventRow({ lastResolvedAt: START });
  const staleRow = makeEventRow({
    lastResolvedAt: new Date(START_MS - EVENT_TTL_MS).toISOString(),
  });
  const unparseableRow = makeEventRow({ lastResolvedAt: 'not-a-date' });
  const cachedResponse: ResolveApiResponse = {
    ...makeReadyResult('https://example.org/event'),
    bridge: {
      source: 'live',
      cached: false,
      hostedDocumentUrl: null,
      feedUrl: null,
      platform: null,
      sourceId: null,
      lastResolvedAt: null,
    },
  };

  assert.deepEqual(
    decideSingleEventResolution({
      storedRow: freshRow,
      cachedResponse,
      fresh: false,
      nowMs: START_MS + EVENT_TTL_MS - 1,
    }),
    { kind: 'store_hit_fresh', row: freshRow },
  );

  assert.deepEqual(
    decideSingleEventResolution({
      storedRow: freshRow,
      cachedResponse,
      fresh: true,
      nowMs: START_MS + 1000,
    }),
    { kind: 'store_hit_stale', row: freshRow },
  );

  assert.deepEqual(
    decideSingleEventResolution({
      storedRow: staleRow,
      cachedResponse,
      fresh: false,
      nowMs: START_MS,
    }),
    { kind: 'store_hit_stale', row: staleRow },
  );

  assert.deepEqual(
    decideSingleEventResolution({
      storedRow: unparseableRow,
      fresh: false,
      nowMs: START_MS,
    }),
    { kind: 'store_hit_stale', row: unparseableRow },
  );

  assert.deepEqual(
    decideSingleEventResolution({
      storedRow: null,
      cachedResponse,
      fresh: false,
      nowMs: START_MS,
    }),
    { kind: 'memory_cache_hit', response: cachedResponse },
  );

  assert.deepEqual(
    decideSingleEventResolution({
      storedRow: null,
      cachedResponse,
      fresh: true,
      nowMs: START_MS,
    }),
    { kind: 'live_resolve', storedRow: null },
  );

  assert.deepEqual(
    decideSingleEventResolution({
      storedRow: null,
      fresh: false,
      nowMs: START_MS,
    }),
    { kind: 'live_resolve', storedRow: null },
  );
});

test('BridgeStore migrate creates read indexes and findEventByUrl resolves candidates read-only', () => {
  const temp = makeTempStore();
  try {
    const indexes = temp.indexes();
    assert.ok(indexes.includes('event_lookups_url'));
    assert.ok(indexes.includes('events_identity'));
    assert.ok(indexes.includes('events_lookup_url_only'));

    temp.store.ensureSource(
      {
        platform: 'luma',
        sourceId: 'citytech-12345678',
        sourceUrl: 'https://luma.com/citytech',
        redirectPolicy: 'any',
      },
      START,
    );
    const older = makeEventRow({
      key: 'older-key',
      identity: 'https://luma.com/event/evt-older',
      lookupUrl: 'https://luma.com/shared-slug',
      lastResolvedAt: '2026-11-01T12:00:00.000Z',
    });
    const newer = makeEventRow({
      key: 'newer-key',
      identity: 'https://luma.com/event/evt-newer',
      lookupUrl: 'https://luma.com/other-slug',
      lastResolvedAt: '2026-11-02T12:00:00.000Z',
    });
    temp.store.insertEvent(older);
    temp.store.insertEvent(newer);

    assert.equal(temp.store.findEventByUrl(['', '   ']), null);
    assert.equal(temp.store.findEventByUrl(['https://luma.com/shared-slug'])?.key, 'older-key');
    assert.equal(temp.store.findEventByUrl(['https://luma.com/event/evt-newer'])?.key, 'newer-key');
    assert.equal(
      temp.store.findEventByUrl(['https://luma.com/shared-slug', 'https://luma.com/other-slug'])
        ?.key,
      'newer-key',
    );

    // Clear lookup_url on newer; event_lookups alias should still resolve it.
    temp.store.updateEvent('luma', 'newer-key', 'citytech-12345678', { lookupUrl: null });
    assert.equal(temp.store.findEventByUrl(['https://luma.com/other-slug'])?.key, 'newer-key');

    const candidates = collectLookupCandidates('https://meetup.com/durianpy/events/123456');
    assert.ok(candidates.includes('https://meetup.com/durianpy/events/123456'));
    assert.ok(candidates.includes('https://www.meetup.com/durianpy/events/123456/'));
    assert.ok(candidates.includes('123456'));
  } finally {
    temp.cleanup();
  }
});

test('fresh SQLite hit returns store response with zero resolve calls and zero SQLite writes', async () => {
  const ctx = setup();
  try {
    ctx.store.ensureSource(
      {
        platform: 'meetup',
        sourceId: 'durianpy-12345678',
        sourceUrl: 'https://www.meetup.com/durianpy/',
        redirectPolicy: 'any',
      },
      START,
    );
    const row = makeEventRow({
      platform: 'meetup',
      sourceId: 'durianpy-12345678',
      identity: 'https://www.meetup.com/durianpy/events/123456/',
      lookupUrl: 'https://www.meetup.com/durianpy/events/123456/',
      documentJson: JSON.stringify(
        makeEvent({
          id: 'https://www.meetup.com/durianpy/events/123456/',
          url: 'https://www.meetup.com/durianpy/events/123456/',
        }),
      ),
      provenanceJson: JSON.stringify({
        suppliedUrl: 'https://www.meetup.com/durianpy/events/123456/',
        finalUrl: 'https://www.meetup.com/durianpy/events/123456/',
        documentUrl: `${BASE}/events/meetup/eventkey1234567890123456.json`,
        sourceHost: 'www.meetup.com',
        retrievedAt: START,
        platform: 'meetup',
        kind: 'event',
        outcome: 'retrieved',
        redirectHistory: [],
        viaDiscovery: true,
        sourceRelationship: 'source-linked',
        relationshipWarnings: [],
      }),
    });
    ctx.store.insertEvent(row);
    const before = ctx.counts();

    const response = await ctx.app.request(
      `${BASE}/api/resolve?url=${encodeURIComponent('https://meetup.com/durianpy/events/123456')}`,
    );
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('access-control-allow-origin'), '*');
    const body = (await response.json()) as ResolveApiResponse;
    assert.equal(body.format, 'openajang-resolver-result');
    assert.equal(body.version, 1);
    assert.equal(body.outcome, 'ready');
    assert.equal(body.sourceRelationship, 'source-linked');
    assert.deepEqual(body.evidence, []);
    assert.deepEqual(body.issues, []);
    assert.deepEqual(body.modelRuns, []);
    assert.equal(body.sources.length, 1);
    assert.equal(body.sources[0]?.platform, 'meetup');
    assert.equal(body.sources[0]?.suppliedUrl, 'https://www.meetup.com/durianpy/events/123456/');
    assert.equal(body.sources[0]?.outcome, 'retrieved');
    assert.deepEqual(body.bridge, {
      source: 'store',
      cached: true,
      hostedDocumentUrl: `${BASE}/events/meetup/${row.key}.json`,
      feedUrl: `${BASE}/feeds/meetup/${row.sourceId}.atom`,
      platform: 'meetup',
      sourceId: row.sourceId,
      lastResolvedAt: row.lastResolvedAt,
    });
    assert.equal(ctx.calls.length, 0);
    assert.deepEqual(ctx.counts(), before);
  } finally {
    ctx.cleanup();
  }
});

test('stale SQLite hit and fresh=true bypass call resolve with zero SQLite writes and keep bridge links', async () => {
  const ctx = setup();
  try {
    ctx.store.ensureSource(
      {
        platform: 'luma',
        sourceId: 'citytech-12345678',
        sourceUrl: 'https://luma.com/citytech',
        redirectPolicy: 'any',
      },
      START,
    );
    const row = makeEventRow();
    ctx.store.insertEvent(row);
    const before = ctx.counts();

    // Bypass with fresh=true while stored row is still within TTL.
    const freshResponse = await ctx.app.request(`${BASE}/api/resolve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'https://luma.com/sample-tech-meetup', fresh: true }),
    });
    assert.equal(freshResponse.status, 200);
    const freshBody = (await freshResponse.json()) as ResolveApiResponse;
    assert.equal(freshBody.outcome, 'ready');
    assert.deepEqual(freshBody.bridge, {
      source: 'live',
      cached: false,
      hostedDocumentUrl: `${BASE}/events/luma/${row.key}.json`,
      feedUrl: `${BASE}/feeds/luma/${row.sourceId}.atom`,
      platform: 'luma',
      sourceId: row.sourceId,
      lastResolvedAt: row.lastResolvedAt,
    });
    assert.equal(ctx.calls.length, 1);
    assert.deepEqual(ctx.counts(), before);

    // Advance past EVENT_TTL_MS so the stored row becomes stale.
    ctx.advance(EVENT_TTL_MS + 1);
    const staleResponse = await ctx.app.request(
      `${BASE}/api/resolve?url=${encodeURIComponent('https://luma.com/sample-tech-meetup')}`,
    );
    assert.equal(staleResponse.status, 200);
    const staleBody = (await staleResponse.json()) as ResolveApiResponse;
    assert.equal(staleBody.bridge.source, 'live');
    assert.equal(staleBody.bridge.cached, false);
    assert.equal(staleBody.bridge.hostedDocumentUrl, `${BASE}/events/luma/${row.key}.json`);
    assert.equal(staleBody.bridge.feedUrl, `${BASE}/feeds/luma/${row.sourceId}.atom`);
    assert.equal(ctx.calls.length, 2);
    assert.deepEqual(ctx.counts(), before);
  } finally {
    ctx.cleanup();
  }
});

test('live misses (ready, needs_review, failed) perform zero SQLite writes and cache non-failed results for 60s', async () => {
  const readyUrl = 'https://events.example.org/ready';
  const reviewUrl = 'https://events.example.org/review';
  const failedUrl = 'https://events.example.org/failed';
  const ctx = setup({
    resolve: async (url) => {
      if (url === reviewUrl) return makeNeedsReviewResult(url);
      if (url === failedUrl) return makeFailedResult(url);
      return makeReadyResult(url);
    },
  });
  try {
    assert.deepEqual(ctx.counts(), { sources: 0, events: 0, lookups: 0 });

    const first = await ctx.app.request(`${BASE}/api/resolve?url=${encodeURIComponent(readyUrl)}`);
    assert.equal(first.status, 200);
    const firstBody = (await first.json()) as ResolveApiResponse;
    assert.equal(firstBody.outcome, 'ready');
    assert.deepEqual(firstBody.bridge, {
      source: 'live',
      cached: false,
      hostedDocumentUrl: null,
      feedUrl: null,
      platform: null,
      sourceId: null,
      lastResolvedAt: null,
    });
    assert.equal(ctx.calls.length, 1);
    assert.deepEqual(ctx.counts(), { sources: 0, events: 0, lookups: 0 });

    // Second request within 60s hits the in-memory cache.
    const second = await ctx.app.request(`${BASE}/api/resolve?url=${encodeURIComponent(readyUrl)}`);
    assert.equal(second.status, 200);
    const secondBody = (await second.json()) as ResolveApiResponse;
    assert.equal(secondBody.outcome, 'ready');
    assert.equal(secondBody.bridge.source, 'live');
    assert.equal(secondBody.bridge.cached, true);
    assert.equal(ctx.calls.length, 1);

    // Cache expires after 60s.
    ctx.advance(RESOLVE_CACHE_TTL_MS + 1);
    const afterExpiry = await ctx.app.request(
      `${BASE}/api/resolve?url=${encodeURIComponent(readyUrl)}`,
    );
    assert.equal(afterExpiry.status, 200);
    assert.equal(((await afterExpiry.json()) as ResolveApiResponse).bridge.cached, false);
    assert.equal(ctx.calls.length, 2);

    // needs_review returns 200 with blocking issues and evidence.
    const review = await ctx.app.request(
      `${BASE}/api/resolve?url=${encodeURIComponent(reviewUrl)}`,
    );
    assert.equal(review.status, 200);
    const reviewBody = (await review.json()) as ResolveApiResponse;
    assert.equal(reviewBody.outcome, 'needs_review');
    if (reviewBody.outcome === 'needs_review') {
      assert.equal(reviewBody.issues[0]?.severity, 'blocking');
      assert.equal(reviewBody.evidence.length, 1);
    }

    // failed returns 422 and is not cached.
    const failed1 = await ctx.app.request(
      `${BASE}/api/resolve?url=${encodeURIComponent(failedUrl)}`,
    );
    assert.equal(failed1.status, 422);
    const failedBody = (await failed1.json()) as ResolveApiResponse;
    assert.equal(failedBody.outcome, 'failed');
    assert.equal(failedBody.bridge.hostedDocumentUrl, null);
    const failed2 = await ctx.app.request(
      `${BASE}/api/resolve?url=${encodeURIComponent(failedUrl)}`,
    );
    assert.equal(failed2.status, 422);
    assert.equal(ctx.calls.filter((url) => url === failedUrl).length, 2);

    assert.deepEqual(ctx.counts(), { sources: 0, events: 0, lookups: 0 });
  } finally {
    ctx.cleanup();
  }
});

test('GET/POST validation, CORS preflight, rate limiting, /api index, and OpenAPI schema', async () => {
  const ctx = setup({ rateLimitMaxRequests: 10 });
  try {
    // Missing/empty GET url -> 400
    const missingGet = await ctx.app.request(`${BASE}/api/resolve`);
    assert.equal(missingGet.status, 400);
    assert.equal(
      ((await missingGet.json()) as { error: { code: string } }).error.code,
      'ERR_INVALID_REQUEST',
    );
    const emptyGet = await ctx.app.request(`${BASE}/api/resolve?url=`);
    assert.equal(emptyGet.status, 400);

    // Malformed / invalid POST bodies -> 400
    const badJson = await ctx.app.request(`${BASE}/api/resolve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{bad',
    });
    assert.equal(badJson.status, 400);
    assert.equal(
      ((await badJson.json()) as { error: { code: string } }).error.code,
      'ERR_INVALID_REQUEST',
    );

    const missingPostUrl = await ctx.app.request(`${BASE}/api/resolve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(missingPostUrl.status, 400);

    const badFresh = await ctx.app.request(`${BASE}/api/resolve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'https://events.example.org/x', fresh: 'yes' }),
    });
    assert.equal(badFresh.status, 400);

    // Direct resolveSingleEvent missing URL -> BridgeError 400
    await assert.rejects(
      () => resolveSingleEvent('   ', { store: ctx.store, publicBaseUrl: BASE }),
      (error: unknown) =>
        typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        error.code === 'ERR_INVALID_REQUEST',
    );

    // CORS preflight
    const preflight = await ctx.app.request(`${BASE}/api/resolve`, {
      method: 'OPTIONS',
      headers: {
        origin: 'https://client.example',
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'content-type',
      },
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-origin'), '*');
    assert.match(preflight.headers.get('access-control-allow-methods') ?? '', /POST/);

    // /api index exposes resolve endpoint
    const index = await ctx.app.request(`${BASE}/api`);
    assert.equal(index.status, 200);
    const indexBody = (await index.json()) as { endpoints: Record<string, string> };
    assert.equal(indexBody.endpoints.resolve, '/api/resolve');

    // OpenAPI includes /api/resolve and schemas
    const spec = await ctx.app.request(`${BASE}/api/openapi.json`);
    assert.equal(spec.status, 200);
    const document = (await spec.json()) as {
      paths: Record<string, { get?: unknown; post?: unknown }>;
      components: { schemas: Record<string, unknown> };
    };
    assert.ok(document.paths['/api/resolve']?.get);
    assert.ok(document.paths['/api/resolve']?.post);
    assert.ok(document.components.schemas.ResolveResponse);
    assert.ok(document.components.schemas.BridgeResolutionMeta);
  } finally {
    ctx.cleanup();
  }

  // Dedicated rate limit test
  const limitedCtx = setup({ rateLimitMaxRequests: 1 });
  try {
    const first = await limitedCtx.app.request(
      `${BASE}/api/resolve?url=${encodeURIComponent('https://events.example.org/a')}`,
    );
    assert.equal(first.status, 200);
    const second = await limitedCtx.app.request(
      `${BASE}/api/resolve?url=${encodeURIComponent('https://events.example.org/a')}`,
    );
    assert.equal(second.status, 429);
    assert.ok(Number(second.headers.get('retry-after')) >= 1);
    assert.equal(
      ((await second.json()) as { error: { code: string } }).error.code,
      'ERR_RATE_LIMITED',
    );
  } finally {
    limitedCtx.cleanup();
  }
});

test('Luma host and trailing-slash variants share store lookup and memory cache key', async () => {
  const ctx = setup();
  try {
    ctx.store.ensureSource(
      {
        platform: 'luma',
        sourceId: 'citytech-12345678',
        sourceUrl: 'https://luma.com/citytech',
        redirectPolicy: 'any',
      },
      START,
    );
    const row = makeEventRow({
      lookupUrl: 'https://luma.com/sample-tech-meetup',
      identity: 'https://luma.com/event/evt-sample-1',
    });
    ctx.store.insertEvent(row);

    const candidates = collectLookupCandidates('https://lu.ma/sample-tech-meetup/');
    assert.ok(candidates.includes('https://luma.com/sample-tech-meetup'));
    assert.ok(candidates.includes('https://lu.ma/sample-tech-meetup'));

    const hit = await ctx.app.request(
      `${BASE}/api/resolve?url=${encodeURIComponent('https://lu.ma/sample-tech-meetup/')}`,
    );
    assert.equal(hit.status, 200);
    const hitBody = (await hit.json()) as ResolveApiResponse;
    assert.equal(hitBody.bridge.source, 'store');
    assert.equal(hitBody.bridge.cached, true);
    assert.equal(hitBody.bridge.hostedDocumentUrl, `${BASE}/events/luma/${row.key}.json`);
    assert.equal(ctx.calls.length, 0);

    // Unstored Luma event shares one memory cache entry across lu.ma and luma.com + trailing slash.
    const live1 = await ctx.app.request(
      `${BASE}/api/resolve?url=${encodeURIComponent('https://lu.ma/unstored-event/')}`,
    );
    assert.equal(live1.status, 200);
    assert.equal(((await live1.json()) as ResolveApiResponse).bridge.cached, false);

    const live2 = await ctx.app.request(
      `${BASE}/api/resolve?url=${encodeURIComponent('https://luma.com/unstored-event')}`,
    );
    assert.equal(live2.status, 200);
    assert.equal(((await live2.json()) as ResolveApiResponse).bridge.cached, true);
    assert.equal(ctx.calls.length, 1);
  } finally {
    ctx.cleanup();
  }
});

test('corrupt stored JSON falls back cleanly, store_hit_stale skips dead cache writes, and GET fresh is validated strictly', async () => {
  const resolveCache = new MemoryCache<ResolveApiResponse>({ ttlMs: RESOLVE_CACHE_TTL_MS });
  const ctx = setup({ resolveCache });
  try {
    ctx.store.ensureSource(
      {
        platform: 'luma',
        sourceId: 'citytech-12345678',
        sourceUrl: 'https://luma.com/citytech',
        redirectPolicy: 'any',
      },
      START,
    );

    // Corrupt documentJson on a fresh row falls back to live resolve without writing to SQLite or polluting cache.
    const corruptDocRow = makeEventRow({
      key: 'corrupt-doc-key',
      identity: 'https://luma.com/event/evt-corrupt-doc',
      lookupUrl: 'https://luma.com/corrupt-doc',
      documentJson: '{not-json',
    });
    ctx.store.insertEvent(corruptDocRow);

    // Corrupt provenanceJson on a fresh row still serves from store using row fallback fields.
    const corruptProvRow = makeEventRow({
      key: 'corrupt-prov-key',
      identity: 'https://luma.com/event/evt-corrupt-prov',
      lookupUrl: 'https://luma.com/corrupt-prov',
      provenanceJson: '{bad-prov',
    });
    ctx.store.insertEvent(corruptProvRow);

    // Stale row does not write an unreadable entry to resolveCache.
    const staleRow = makeEventRow({
      key: 'stale-row-key',
      identity: 'https://luma.com/event/evt-stale-row',
      lookupUrl: 'https://luma.com/stale-row',
      lastResolvedAt: new Date(START_MS - EVENT_TTL_MS - 1000).toISOString(),
    });
    ctx.store.insertEvent(staleRow);
    const before = ctx.counts();

    const corruptDocRes = await ctx.app.request(
      `${BASE}/api/resolve?url=${encodeURIComponent('https://luma.com/corrupt-doc')}`,
    );
    assert.equal(corruptDocRes.status, 200);
    const corruptDocBody = (await corruptDocRes.json()) as ResolveApiResponse;
    assert.equal(corruptDocBody.bridge.source, 'live');
    assert.equal(
      corruptDocBody.bridge.hostedDocumentUrl,
      `${BASE}/events/luma/corrupt-doc-key.json`,
    );
    assert.equal(resolveCache.get(`${BASE}|https://luma.com/corrupt-doc`), undefined);

    const corruptProvRes = await ctx.app.request(
      `${BASE}/api/resolve?url=${encodeURIComponent('https://luma.com/corrupt-prov')}`,
    );
    assert.equal(corruptProvRes.status, 200);
    const corruptProvBody = (await corruptProvRes.json()) as ResolveApiResponse;
    assert.equal(corruptProvBody.bridge.source, 'store');
    assert.equal(corruptProvBody.sources[0]?.suppliedUrl, 'https://luma.com/corrupt-prov');
    assert.equal(corruptProvBody.sources[0]?.platform, 'luma');

    const staleRes = await ctx.app.request(
      `${BASE}/api/resolve?url=${encodeURIComponent('https://luma.com/stale-row')}`,
    );
    assert.equal(staleRes.status, 200);
    assert.equal(((await staleRes.json()) as ResolveApiResponse).bridge.source, 'live');
    assert.equal(resolveCache.get(`${BASE}|https://luma.com/stale-row`), undefined);
    assert.deepEqual(ctx.counts(), before);

    // GET fresh accepts explicit true/false and rejects non-boolean strings with 400.
    const freshFalse = await ctx.app.request(
      `${BASE}/api/resolve?url=${encodeURIComponent('https://luma.com/corrupt-prov')}&fresh=false`,
    );
    assert.equal(freshFalse.status, 200);
    assert.equal(((await freshFalse.json()) as ResolveApiResponse).bridge.source, 'store');

    const freshTrue = await ctx.app.request(
      `${BASE}/api/resolve?url=${encodeURIComponent('https://luma.com/corrupt-prov')}&fresh=true`,
    );
    assert.equal(freshTrue.status, 200);
    assert.equal(((await freshTrue.json()) as ResolveApiResponse).bridge.source, 'live');

    for (const bad of ['yes', '1', 'TRUE', '']) {
      const invalid = await ctx.app.request(
        `${BASE}/api/resolve?url=${encodeURIComponent('https://luma.com/corrupt-prov')}&fresh=${encodeURIComponent(bad)}`,
      );
      assert.equal(invalid.status, 400);
      assert.equal(
        ((await invalid.json()) as { error: { code: string } }).error.code,
        'ERR_INVALID_REQUEST',
      );
    }

    // Mutating a returned live_resolve object in-process does not corrupt the cached entry.
    const firstDirect = await resolveSingleEvent('https://events.example.org/immutable', {
      store: ctx.store,
      publicBaseUrl: BASE,
      cache: resolveCache,
      resolve: async (url) => makeReadyResult(url),
    });
    assert.equal(firstDirect.bridge.cached, false);
    firstDirect.bridge.cached = true;
    assert.equal(
      resolveCache.get(`${BASE}|https://events.example.org/immutable`)?.bridge.cached,
      false,
    );
  } finally {
    ctx.cleanup();
  }
});
