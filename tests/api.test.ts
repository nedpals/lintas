import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { validateSafe } from '@openajang/core';
import { parseAtomFeed } from '@openajang/feeds/pure';
import * as cheerio from 'cheerio';
import { createApp } from '../src/api/app.js';
import { matchSource } from '../src/discover/index.js';
import type { DiscoverFetch } from '../src/discover/types.js';
import { BridgeStore } from '../src/store.js';

const fixturesDir = path.resolve(import.meta.dirname, 'fixtures');
const fixture = (name: string) => fs.readFileSync(path.join(fixturesDir, name), 'utf-8');
const BASE = 'https://bridge.example';
const START = '2026-11-03T12:00:00.000Z';

type Route = { body: string; contentType?: string };

function router(
  routes: Map<string, Route | (() => Route)>,
  requests: string[] = [],
): DiscoverFetch {
  return async (url) => {
    requests.push(url);
    const entry = routes.get(url);
    if (!entry) throw new Error(`No fixture route for ${url}`);
    const route = typeof entry === 'function' ? entry() : entry;
    return {
      html: route.body,
      finalUrl: url,
      contentType: route.contentType ?? 'text/html; charset=utf-8',
    };
  };
}

function lumaRoutes(online = fixture('luma-realistic-online.html')) {
  return new Map<string, Route>([
    [
      'https://luma.com/citytech',
      {
        body: fixture('luma-multi-event.html').replace(
          '"featured_items": [',
          '"upcoming": {"entries": [], "has_more": false}, "featured_items": [',
        ),
      },
    ],
    ['https://luma.com/citytech-intro', { body: fixture('luma-realistic-offline.html') }],
    ['https://luma.com/citytech-advanced', { body: online }],
  ]);
}

function setup(
  options: {
    routes?: Map<string, Route | (() => Route)>;
    apiKeys?: string[];
    rateLimitMaxRequests?: number;
    rateLimitWindowMs?: number;
    publicBaseUrl?: string | null;
    trustProxy?: boolean;
  } = {},
) {
  const store = new BridgeStore(':memory:');
  let current = new Date(START);
  const requests: string[] = [];
  const routes = options.routes ?? lumaRoutes();
  const app = createApp({
    store,
    ...(options.publicBaseUrl === null ? {} : { publicBaseUrl: options.publicBaseUrl ?? BASE }),
    now: () => new Date(current.getTime()),
    fetchPage: router(routes, requests),
    apiKeys: options.apiKeys ?? [],
    trustProxy: options.trustProxy ?? false,
    rateLimitMaxRequests: options.rateLimitMaxRequests ?? 120,
    rateLimitWindowMs: options.rateLimitWindowMs ?? 60_000,
    cacheOptions: { ttlMs: 60_000 },
  });
  return {
    app,
    store,
    requests,
    routes,
    advance(ms: number) {
      current = new Date(current.getTime() + ms);
    },
  };
}

function get(
  app: ReturnType<typeof createApp>,
  pathname: string,
  headers: Record<string, string> = {},
) {
  return app.request(`${BASE}${pathname}`, { headers });
}

test('health check and landing page render without network access', async () => {
  const { app, requests } = setup();
  const health = await get(app, '/healthz');
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { status: 'ok' });

  const page = await get(app, '/');
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type') ?? '', /text\/html/);
  const html = await page.text();
  assert.match(html, /Turn an event listing into an OpenAjang Atom feed/);
  assert.match(html, /name="url"/);
  assert.match(html, /Preview feed/);
  assert.equal(requests.length, 0);
});

test('/feed redirects a source URL to its canonical feed URL', async () => {
  const { app, store } = setup();
  const ref = matchSource('https://lu.ma/citytech');
  const origin = 'https://reader.example';
  const response = await get(app, `/feed?source=${encodeURIComponent('https://lu.ma/citytech')}`, {
    Origin: origin,
  });
  assert.equal(response.status, 301);
  assert.equal(response.headers.get('access-control-allow-origin'), '*');
  assert.equal(response.headers.get('location'), `${BASE}/feeds/luma/${ref.sourceId}.atom`);
  const source = store.getSource('luma', ref.sourceId);
  assert.ok(source);
  assert.equal(source.sourceUrl, 'https://luma.com/citytech');

  const feed = await app.request(response.headers.get('location')!, {
    headers: { Origin: origin },
  });
  assert.equal(feed.status, 200);
  assert.equal(feed.headers.get('access-control-allow-origin'), '*');
  assert.match(feed.headers.get('content-type') ?? '', /application\/atom\+xml/);
});

test('/feed rejects missing and unsafe source URLs', async () => {
  const { app } = setup();
  const missing = await get(app, '/feed');
  assert.equal(missing.status, 400);
  assert.equal(
    ((await missing.json()) as { error: { code: string } }).error.code,
    'ERR_INVALID_REQUEST',
  );

  const unsafe = await get(app, `/feed?source=${encodeURIComponent('http://lu.ma/citytech')}`);
  assert.equal(unsafe.status, 400);

  const privateHost = await get(
    app,
    `/feed?source=${encodeURIComponent('https://127.0.0.1/events')}`,
  );
  assert.equal(privateHost.status, 422);
});

test('feed and JSON routes serve validators, 304s, and matching event IDs', async () => {
  const { app, store } = setup();
  const ref = matchSource('https://lu.ma/citytech');
  store.ensureSource(ref, START);
  const feedPath = `/feeds/luma/${ref.sourceId}.atom`;

  const feed = await get(app, feedPath);
  assert.equal(feed.status, 200);
  assert.equal(feed.headers.get('content-type'), 'application/atom+xml; charset=utf-8');
  const etag = feed.headers.get('etag');
  const lastModified = feed.headers.get('last-modified');
  assert.ok(etag && lastModified);
  const xml = await feed.text();
  const parsed = parseAtomFeed(xml, { feedUrl: `${BASE}${feedPath}` });
  assert.equal(parsed.entries.length, 2);

  const notModified = await get(app, feedPath, { 'If-None-Match': etag });
  assert.equal(notModified.status, 304);
  assert.equal(notModified.headers.get('etag'), etag);
  assert.equal(notModified.headers.get('last-modified'), lastModified);
  assert.equal(await notModified.text(), '');

  const notModifiedSince = await get(app, feedPath, { 'If-Modified-Since': lastModified });
  assert.equal(notModifiedSince.status, 304);

  const staleTag = await get(app, feedPath, { 'If-None-Match': '"stale"' });
  assert.equal(staleTag.status, 200);

  for (const entry of parsed.entries) {
    assert.ok(entry.documentUrl);
    const jsonResponse = await get(app, new URL(entry.documentUrl).pathname);
    assert.equal(jsonResponse.status, 200);
    assert.equal(
      jsonResponse.headers.get('content-type'),
      'application/vnd.openajang+json; charset=utf-8',
    );
    assert.ok(jsonResponse.headers.get('etag'));
    assert.ok(jsonResponse.headers.get('last-modified'));
    const doc = await jsonResponse.json();
    const validation = validateSafe(doc);
    assert.equal(validation.valid, true);
    const effective = validation.event!.id ?? validation.event!.url;
    assert.equal(effective, entry.id);

    const jsonAgain = await get(app, new URL(entry.documentUrl).pathname, {
      'If-None-Match': jsonResponse.headers.get('etag')!,
    });
    assert.equal(jsonAgain.status, 304);
    assert.equal(await jsonAgain.text(), '');
  }

  const head = await app.request(`${BASE}${feedPath}`, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');

  assert.ok(store.getEventsForSource('luma', ref.sourceId).length === 2);
});

test('cancelled events stay 200 in JSON and feed after a forced refresh', async () => {
  const routes = lumaRoutes();
  const { app, routes: liveRoutes, store } = setup({ routes, apiKeys: ['secret-key'] });
  const ref = matchSource('https://lu.ma/citytech');
  store.ensureSource(ref, START);
  const feedPath = `/feeds/luma/${ref.sourceId}.atom`;
  const first = await get(app, feedPath);
  assert.equal(first.status, 200);
  const parsedFirst = parseAtomFeed(await first.clone().text(), { feedUrl: `${BASE}${feedPath}` });
  const targetId = 'https://luma.com/event/evt-synthetic-online-02';
  const target = parsedFirst.entries.find((entry) => entry.id === targetId);
  assert.ok(target?.documentUrl);
  const jsonPath = new URL(target.documentUrl).pathname;

  liveRoutes.set('https://luma.com/citytech-advanced', {
    body: fixture('luma-realistic-online.html').replace(
      '"name": "Global Web Standards Forum",',
      '"name": "Global Web Standards Forum",\n              "is_canceled": true,',
    ),
  });
  const unauthorized = await app.request(`${BASE}/admin/refresh`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ source: 'https://lu.ma/citytech' }),
  });
  assert.equal(unauthorized.status, 401);
  assert.equal(unauthorized.headers.get('www-authenticate'), 'Bearer');

  const refreshed = await app.request(`${BASE}/admin/refresh`, {
    method: 'POST',
    headers: {
      authorization: 'Bearer secret-key',
      'content-type': 'application/json',
    },
    body: JSON.stringify({ source: 'https://lu.ma/citytech' }),
  });
  assert.equal(refreshed.status, 200);
  const summary = (await refreshed.json()) as {
    entryCount: number;
    entries: Array<{ id: string; status: string; title: string }>;
  };
  assert.equal(summary.entryCount, 2);
  const changed = summary.entries.find((entry) => entry.id === targetId);
  assert.equal(changed?.status, 'cancelled');
  assert.match(changed?.title ?? '', /^Cancelled: /);

  const feedAfter = await get(app, feedPath);
  assert.equal(feedAfter.status, 200);
  const parsedAfter = parseAtomFeed(await feedAfter.text(), { feedUrl: `${BASE}${feedPath}` });
  assert.equal(parsedAfter.entries.length, 2);
  const cancelledEntry = parsedAfter.entries.find((entry) => entry.id === targetId);
  assert.match(cancelledEntry?.title ?? '', /^Cancelled: /);

  const jsonAfter = await get(app, jsonPath);
  assert.equal(jsonAfter.status, 200);
  const doc = (await jsonAfter.json()) as { status: string; id: string };
  assert.equal(doc.status, 'cancelled');
  assert.equal(doc.id, targetId);

  // The admin source list stays behind bearer auth too.
  const unauthorizedSources = await get(app, '/admin/sources');
  assert.equal(unauthorizedSources.status, 401);
  const authorizedSources = await get(app, '/admin/sources', {
    authorization: 'Bearer secret-key',
  });
  assert.equal(authorizedSources.status, 200);
  const sources = (await authorizedSources.json()) as { sources: Array<{ eventCount: number }> };
  assert.equal(sources.sources.length, 1);
  assert.equal(sources.sources[0]?.eventCount, 2);
  assert.ok(store.getEventsForSource('luma', ref.sourceId).length === 2);
});

test('admin refresh also accepts a query source and validates authentication', async () => {
  const { app, requests } = setup({ apiKeys: ['key-one'] });
  const response = await app.request(
    `${BASE}/admin/refresh?source=${encodeURIComponent('https://lu.ma/citytech')}`,
    { method: 'POST', headers: { authorization: 'Bearer key-one' } },
  );
  assert.equal(response.status, 200);
  assert.equal(requests.length, 3);
  const wrong = await app.request(`${BASE}/admin/refresh`, {
    method: 'POST',
    headers: { authorization: 'Bearer nope', 'content-type': 'application/json' },
    body: JSON.stringify({ source: 'https://lu.ma/citytech' }),
  });
  assert.equal(wrong.status, 401);
});

test('preview page shows the feed URL, events, and a use-theirs notice', async () => {
  const routes = lumaRoutes();
  routes.set('https://events.example.org/events', { body: fixture('website-external-feed.html') });
  const { app, requests } = setup({ routes });
  const ref = matchSource('https://lu.ma/citytech');
  const preview = await get(
    app,
    `/ ?url=${encodeURIComponent('https://lu.ma/citytech')}`.replace(' ', ''),
  );
  assert.equal(preview.status, 200);
  const html = await preview.text();
  assert.match(html, /City Tech Community/);
  assert.match(html, /Unofficial third-party conversion/);
  assert.match(html, /\/events\.atom/);
  assert.match(html, new RegExp(`${BASE}/feeds/luma/${ref.sourceId}\\.atom`));
  assert.match(html, /Copy feed URL/);
  assert.match(html, /TypeScript Tech Meetup 2026/);
  assert.match(html, /2 events/);
  assert.match(html, /OpenAjang JSON/);

  // The preview and feed share the short-lived build cache.
  const feed = await get(app, `/feeds/luma/${ref.sourceId}.atom`);
  assert.equal(feed.status, 200);
  assert.equal(requests.length, 3);

  const pageWithNotice = await get(
    app,
    `/?url=${encodeURIComponent('https://events.example.org/events')}`,
  );
  assert.equal(pageWithNotice.status, 200);
  const noticeHtml = await pageWithNotice.text();
  assert.match(noticeHtml, /Use theirs instead/);
  assert.match(noticeHtml, /https:\/\/events\.example\.org\/events\.atom/);

  const redirect = await get(
    app,
    `/feed?source=${encodeURIComponent('https://events.example.org/events')}`,
  );
  assert.equal(redirect.status, 301);
  const feedLocation = new URL(redirect.headers.get('location')!);
  const theirRedirect = await get(app, feedLocation.pathname);
  assert.equal(theirRedirect.status, 302);
  assert.equal(theirRedirect.headers.get('location'), 'https://events.example.org/events.atom');
});

test('preview page reports errors and preserves the submitted URL', async () => {
  const { app } = setup();
  const response = await get(app, `/?url=${encodeURIComponent('http://example.org/events')}`);
  assert.equal(response.status, 400);
  const html = await response.text();
  assert.match(html, /Could not build a feed/);
  assert.match(html, /value="http:\/\/example\.org\/events"/);
});

test('rate limiting returns 429 with Retry-After and leaves health checks alone', async () => {
  const { app, store } = setup({ rateLimitMaxRequests: 2, rateLimitWindowMs: 60_000 });
  const ref = matchSource('https://lu.ma/citytech');
  store.ensureSource(ref, START);
  const feedPath = `/feeds/luma/${ref.sourceId}.atom`;
  assert.equal((await get(app, '/healthz')).status, 200);
  assert.equal((await get(app, feedPath)).status, 200);
  assert.equal((await get(app, feedPath)).status, 200);
  const limited = await get(app, feedPath);
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get('retry-after')) >= 1);
  assert.equal(
    ((await limited.json()) as { error: { code: string } }).error.code,
    'ERR_RATE_LIMITED',
  );
  assert.equal((await get(app, '/healthz')).status, 200);

  const limitedPreview = await get(app, `/?url=${encodeURIComponent('https://lu.ma/citytech')}`);
  assert.equal(limitedPreview.status, 429);
  assert.match(await limitedPreview.text(), /Too many requests/);
});

test('rate limiting ignores spoofed forwarding headers unless the proxy is trusted', async () => {
  const { app, store } = setup({ rateLimitMaxRequests: 1, trustProxy: false });
  const ref = matchSource('https://lu.ma/citytech');
  store.ensureSource(ref, START);
  const feedPath = `/feeds/luma/${ref.sourceId}.atom`;
  const first = await get(app, feedPath, { 'x-forwarded-for': '198.51.100.10' });
  assert.equal(first.status, 200);
  const second = await get(app, feedPath, { 'x-forwarded-for': '198.51.100.11' });
  assert.equal(second.status, 429);
});

test('a trusted proxy uses the rightmost forwarded IP and forwarded origin', async () => {
  const { app, store } = setup({
    rateLimitMaxRequests: 1,
    trustProxy: true,
    publicBaseUrl: null,
  });
  const ref = matchSource('https://lu.ma/citytech');
  store.ensureSource(ref, START);
  const feedPath = `/feeds/luma/${ref.sourceId}.atom`;

  const redirect = await get(app, `/feed?source=${encodeURIComponent('https://lu.ma/citytech')}`, {
    'x-forwarded-proto': 'http, https',
    'x-forwarded-host': 'evil.example, public.example',
    'x-forwarded-for': '198.51.100.10, 203.0.113.5',
  });
  assert.equal(redirect.status, 301);

  // A fresh bucket lets us check the origin from a request under the limit.
  const { app: originApp } = setup({ trustProxy: true, publicBaseUrl: null });
  const originResponse = await originApp.request(
    `https://internal.example/feed?source=${encodeURIComponent('https://lu.ma/citytech')}`,
    {
      headers: {
        'x-forwarded-proto': 'http, https',
        'x-forwarded-host': 'evil.example, public.example',
      },
    },
  );
  assert.equal(originResponse.status, 301);
  assert.ok(
    originResponse.headers.get('location')?.startsWith('https://public.example/feeds/luma/'),
  );

  const first = await get(app, feedPath, {
    'x-forwarded-for': '198.51.100.10, 203.0.113.5',
  });
  // The feed request is in the same bucket as the redirect above (same rightmost IP).
  assert.equal(first.status, 429);
  const otherClient = await get(app, feedPath, {
    'x-forwarded-for': '198.51.100.10, 203.0.113.6',
  });
  assert.equal(otherClient.status, 200);
});

test('forwarded host headers are ignored when the proxy is not trusted', async () => {
  const { app } = setup({ publicBaseUrl: null, trustProxy: false });
  const response = await app.request(
    `https://bridge.example/feed?source=${encodeURIComponent('https://lu.ma/citytech')}`,
    {
      headers: {
        'x-forwarded-proto': 'https',
        'x-forwarded-host': 'evil.example',
      },
    },
  );
  assert.equal(response.status, 301);
  assert.ok(response.headers.get('location')?.startsWith('https://bridge.example/feeds/luma/'));
});

test('unknown feeds, event documents, and malformed routes return 404', async () => {
  const { app } = setup();
  assert.equal((await get(app, '/feeds/luma/unknown-12345678.atom')).status, 404);
  assert.equal((await get(app, '/feeds/nope/unknown-12345678.atom')).status, 404);
  assert.equal((await get(app, '/feeds/luma/unknown.json')).status, 404);
  assert.equal((await get(app, '/events/luma/does-not-exist.json')).status, 404);
  assert.equal((await get(app, '/events/website/unknown.json')).status, 404);
  assert.equal((await get(app, '/nope')).status, 404);
});

test('API index and OpenAPI document describe the public endpoints', async () => {
  const { app } = setup();
  const index = await get(app, '/api');
  assert.equal(index.status, 200);
  const indexBody = (await index.json()) as Record<string, unknown>;
  assert.equal(indexBody.openapi, '/api/openapi.json');
  assert.deepEqual(indexBody.endpoints, {
    feeds: '/api/feeds',
    resolve: '/api/resolve',
    opml: '/feeds.opml',
    feedRedirect: '/feed?source=<url>',
    health: '/healthz',
  });

  const spec = await get(app, '/api/openapi.json');
  assert.equal(spec.status, 200);
  assert.match(spec.headers.get('cache-control') ?? '', /max-age=300/);
  const document = (await spec.json()) as {
    openapi: string;
    paths: Record<string, unknown>;
    components: { securitySchemes: { bearerAuth: unknown } };
  };
  assert.equal(document.openapi, '3.1.0');
  for (const path of [
    '/api/feeds',
    '/api/feeds/{platform}/{sourceId}',
    '/api/resolve',
    '/feed/{targetUrl}',
    '/feeds.opml',
    '/feed',
    '/events/{platform}/{key}.json',
    '/admin/refresh',
    '/admin/refresh-all',
  ]) {
    assert.ok(document.paths[path], `missing OpenAPI path ${path}`);
  }
  assert.ok(document.components.securitySchemes.bearerAuth);
});

test('API feed listing, JSON build, and OPML export share one public contract', async () => {
  const { app, store } = setup();
  const ref = matchSource('https://lu.ma/citytech');

  const emptyList = await get(app, '/api/feeds');
  assert.equal(emptyList.status, 200);
  assert.equal(emptyList.headers.get('access-control-allow-origin'), '*');
  assert.deepEqual(await emptyList.json(), { feeds: [], count: 0 });

  const built = await get(app, `/api/feeds?source=${encodeURIComponent('https://lu.ma/citytech')}`);
  assert.equal(built.status, 200);
  const body = (await built.json()) as {
    kind: string;
    source: { platform: string; sourceId: string; title: string; feedUrl: string };
    feedUrl: string;
    role: string;
    unofficial: boolean;
    converter: string;
    etag: string;
    lastModified: string;
    entryCount: number;
    entries: Array<Record<string, unknown>>;
    warnings: string[];
  };
  assert.equal(body.kind, 'feed');
  assert.equal(body.source.platform, 'luma');
  assert.equal(body.source.sourceId, ref.sourceId);
  assert.equal(body.source.title, 'City Tech Community');
  assert.equal(body.feedUrl, `${BASE}/feeds/luma/${ref.sourceId}.atom`);
  assert.equal(body.role, 'converter');
  assert.equal(body.unofficial, true);
  assert.equal(body.converter, 'lintas');
  assert.equal(body.entryCount, 2);
  assert.equal(body.entries.length, 2);
  assert.equal(body.entries[0]?.document, undefined);
  assert.equal(typeof body.entries[0]?.documentUrl, 'string');
  assert.match(body.etag, /^"[0-9a-f]{64}"$/);
  assert.ok(Array.isArray(body.warnings));

  const listed = await get(app, '/api/feeds');
  assert.equal(listed.status, 200);
  const listBody = (await listed.json()) as {
    count: number;
    feeds: Array<Record<string, unknown>>;
  };
  assert.equal(listBody.count, 1);
  assert.equal(listBody.feeds[0]?.id, `luma/${ref.sourceId}`);
  assert.equal(listBody.feeds[0]?.title, 'City Tech Community');
  assert.equal(listBody.feeds[0]?.websiteUrl, 'https://luma.com/citytech');
  assert.equal(listBody.feeds[0]?.sourceUrl, 'https://luma.com/citytech');
  assert.equal(listBody.feeds[0]?.feedUrl, `${BASE}/feeds/luma/${ref.sourceId}.atom`);
  assert.equal(listBody.feeds[0]?.role, 'converter');
  assert.equal(listBody.feeds[0]?.unofficial, true);
  assert.equal(listBody.feeds[0]?.converter, 'lintas');
  assert.equal(listBody.feeds[0]?.entryCount, 2);

  const stored = await get(app, `/api/feeds/luma/${ref.sourceId}`);
  assert.equal(stored.status, 200);
  assert.equal(((await stored.json()) as { feedUrl: string }).feedUrl, body.feedUrl);

  const posted = await app.request(`${BASE}/api/feeds`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sourceUrl: 'https://lu.ma/citytech' }),
  });
  assert.equal(posted.status, 200);
  assert.equal(((await posted.json()) as { feedUrl: string }).feedUrl, body.feedUrl);

  store.updateSource('luma', ref.sourceId, {
    title: 'City & Tech',
    updatedAt: START,
  });
  const opml = await get(app, '/feeds.opml');
  assert.equal(opml.status, 200);
  assert.equal(opml.headers.get('content-type'), 'text/x-opml; charset=utf-8');
  assert.match(
    opml.headers.get('content-disposition') ?? '',
    /attachment; filename="lintas-feeds\.opml"/,
  );
  const xml = await opml.text();
  const $ = cheerio.load(xml, { xmlMode: true });
  assert.equal($.root().children().first().prop('tagName')?.toString().toLowerCase(), 'opml');
  const outlines = $('opml > body > outline').toArray();
  assert.equal(outlines.length, 1);
  assert.equal($(outlines[0]).attr('text'), 'City & Tech');
  assert.equal($(outlines[0]).attr('title'), 'City & Tech');
  assert.equal($(outlines[0]).attr('type'), 'rss');
  assert.equal($(outlines[0]).attr('xmlUrl'), body.feedUrl);
  assert.equal($(outlines[0]).attr('htmlUrl'), 'https://luma.com/citytech');
});

test('source URLs appended under /feed/ redirect to their canonical Atom feeds', async () => {
  const { app, store } = setup();
  const ref = matchSource('https://lu.ma/citytech');
  const expected = `${BASE}/feeds/luma/${ref.sourceId}.atom`;

  const raw = await app.request('https://bridge.example/feed/https://luma.com/user/webdavao');
  assert.equal(raw.status, 301);
  assert.equal(raw.headers.get('access-control-allow-origin'), '*');
  const userRef = matchSource('https://luma.com/user/webdavao');
  assert.equal(raw.headers.get('location'), `${BASE}/feeds/luma/${userRef.sourceId}.atom`);
  assert.ok(store.getSource('luma', userRef.sourceId));

  // A source previously stored under the wrong platform is reclassified cleanly.
  store.ensureSource(
    {
      platform: 'website',
      sourceId: ref.sourceId,
      sourceUrl: ref.sourceUrl,
      redirectPolicy: 'any',
    },
    START,
  );
  const rawLuma = await app.request('https://bridge.example/feed/https://lu.ma/citytech');
  assert.equal(rawLuma.status, 301);
  assert.equal(rawLuma.headers.get('location'), expected);
  assert.equal(store.getSource('website', ref.sourceId), null);
  assert.ok(store.getSource('luma', ref.sourceId));

  const encoded = await app.request(
    `https://bridge.example/feed/${encodeURIComponent('https://lu.ma/citytech')}`,
  );
  assert.equal(encoded.status, 301);
  assert.equal(encoded.headers.get('location'), expected);

  const withQuery = await app.request(
    'https://bridge.example/feed/https://events.example.org/events?view=list',
  );
  assert.equal(withQuery.status, 301);
  const queryRef = matchSource('https://events.example.org/events?view=list');
  assert.equal(
    withQuery.headers.get('location'),
    `${BASE}/feeds/website/${queryRef.sourceId}.atom`,
  );

  const blocked = await app.request('https://bridge.example/feed/https://127.0.0.1/feed');
  assert.equal(blocked.status, 422);

  const removedRootPrefix = await app.request('https://bridge.example/https://lu.ma/citytech');
  assert.equal(removedRootPrefix.status, 404);
});

test('API feed creation validates input and supports CORS preflight', async () => {
  const { app } = setup();
  const missingSource = await get(app, '/api/feeds?source=');
  assert.equal(missingSource.status, 400);

  const badJson = await app.request(`${BASE}/api/feeds`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{nope',
  });
  assert.equal(badJson.status, 400);

  const missingBody = await app.request(`${BASE}/api/feeds`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(missingBody.status, 400);

  const preflight = await app.request(`${BASE}/api/feeds`, {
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

  assert.equal((await get(app, '/api/feeds/luma/missing-source')).status, 404);
  assert.equal((await get(app, '/api/feeds/nope/whatever')).status, 404);
});

test('Meetup feed redirect routes normalize to the same canonical feed URL and OpenAPI includes meetup', async () => {
  const { app } = setup();
  const ref = matchSource('https://www.meetup.com/durianpy');
  assert.equal(ref.platform, 'meetup');
  const expected = `${BASE}/feeds/meetup/${ref.sourceId}.atom`;

  const fromIcal = await app.request(`${BASE}/feed/https://www.meetup.com/durianpy/events/ical/`);
  assert.equal(fromIcal.status, 301);
  assert.equal(fromIcal.headers.get('location'), expected);

  const fromQuery = await get(
    app,
    `/feed?source=${encodeURIComponent('https://meetup.com/durianpy')}`,
  );
  assert.equal(fromQuery.status, 301);
  assert.equal(fromQuery.headers.get('location'), expected);

  const spec = await get(app, '/api/openapi.json');
  assert.equal(spec.status, 200);
  const specText = await spec.text();
  assert.match(specText, /"meetup"/);
  const specJson = JSON.parse(specText) as {
    paths: Record<
      string,
      { get?: { parameters?: Array<{ name?: string; schema?: { enum?: string[] } }> } }
    >;
  };
  const platformParam = specJson.paths['/api/feeds/{platform}/{sourceId}']?.get?.parameters?.find(
    (param) => param.name === 'platform',
  );
  assert.ok(platformParam?.schema?.enum?.includes('meetup'));
});

test('POST /admin/refresh-all enforces auth, refreshes due sources by default, supports force, and validates input', async () => {
  const routes = lumaRoutes();
  routes.set('https://example.org/fresh.ics', {
    body: [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//Test//Fresh//EN',
      'X-WR-CALNAME:Fresh Calendar',
      'BEGIN:VEVENT',
      'UID:fresh-1@example.org',
      'DTSTAMP:20261103T120000Z',
      'DTSTART:20261215T100000Z',
      'DTEND:20261215T120000Z',
      'SUMMARY:Fresh Event',
      'LOCATION:Hall A, Davao City, PH',
      'ORGANIZER;CN=Community:mailto:org@example.org',
      'URL:https://example.org/events/fresh-1',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n'),
    contentType: 'text/calendar',
  });
  routes.set('https://example.org/due.ics', {
    body: [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//Test//Due//EN',
      'X-WR-CALNAME:Due Calendar',
      'BEGIN:VEVENT',
      'UID:due-1@example.org',
      'DTSTAMP:20261103T120000Z',
      'DTSTART:20261216T100000Z',
      'DTEND:20261216T120000Z',
      'SUMMARY:Due Event',
      'LOCATION:Hall B, Davao City, PH',
      'ORGANIZER;CN=Community:mailto:org@example.org',
      'URL:https://example.org/events/due-1',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n'),
    contentType: 'text/calendar',
  });

  const { app, store, requests } = setup({ routes, apiKeys: ['batch-secret'] });
  const freshRef = matchSource('https://example.org/fresh.ics');
  const dueRef = matchSource('https://example.org/due.ics');
  store.ensureSource(freshRef, START);
  store.ensureSource(dueRef, START);
  store.updateSource(freshRef.platform, freshRef.sourceId, {
    listingCheckedAt: new Date(Date.parse(START) - 60_000).toISOString(),
    updatedAt: START,
  });
  store.updateSource(dueRef.platform, dueRef.sourceId, {
    listingCheckedAt: new Date(Date.parse(START) - 20 * 60_000).toISOString(),
    updatedAt: START,
  });

  const unauthorized = await app.request(`${BASE}/admin/refresh-all`, { method: 'POST' });
  assert.equal(unauthorized.status, 401);
  assert.equal(unauthorized.headers.get('www-authenticate'), 'Bearer');

  const invalidQuery = await app.request(`${BASE}/admin/refresh-all?force=yes`, {
    method: 'POST',
    headers: { authorization: 'Bearer batch-secret' },
  });
  assert.equal(invalidQuery.status, 400);
  assert.equal(
    ((await invalidQuery.json()) as { error: { code: string } }).error.code,
    'ERR_INVALID_REQUEST',
  );

  const invalidBody = await app.request(`${BASE}/admin/refresh-all`, {
    method: 'POST',
    headers: {
      authorization: 'Bearer batch-secret',
      'content-type': 'application/json',
    },
    body: JSON.stringify({ force: 'yes' }),
  });
  assert.equal(invalidBody.status, 400);
  assert.equal(
    ((await invalidBody.json()) as { error: { code: string } }).error.code,
    'ERR_INVALID_REQUEST',
  );

  const invalidJson = await app.request(`${BASE}/admin/refresh-all`, {
    method: 'POST',
    headers: {
      authorization: 'Bearer batch-secret',
      'content-type': 'application/json',
    },
    body: '{bad',
  });
  assert.equal(invalidJson.status, 400);

  // Default empty body refreshes only due sources.
  const dueOnly = await app.request(`${BASE}/admin/refresh-all`, {
    method: 'POST',
    headers: { authorization: 'Bearer batch-secret' },
  });
  assert.equal(dueOnly.status, 200);
  const dueSummary = (await dueOnly.json()) as {
    forced: boolean;
    total: number;
    refreshed: number;
    skipped: number;
    failed: number;
  };
  assert.equal(dueSummary.forced, false);
  assert.equal(dueSummary.total, 2);
  assert.equal(dueSummary.refreshed, 1);
  assert.equal(dueSummary.skipped, 1);
  assert.equal(dueSummary.failed, 0);
  assert.deepEqual(requests, ['https://example.org/due.ics']);

  // force=true via query param refreshes both.
  requests.length = 0;
  const forcedQuery = await app.request(`${BASE}/admin/refresh-all?force=true`, {
    method: 'POST',
    headers: { authorization: 'Bearer batch-secret' },
  });
  assert.equal(forcedQuery.status, 200);
  const forcedQuerySummary = (await forcedQuery.json()) as {
    forced: boolean;
    refreshed: number;
    skipped: number;
  };
  assert.equal(forcedQuerySummary.forced, true);
  assert.equal(forcedQuerySummary.refreshed, 2);
  assert.equal(forcedQuerySummary.skipped, 0);
  assert.equal(requests.length, 2);

  // force: true via JSON body refreshes both.
  requests.length = 0;
  const forcedBody = await app.request(`${BASE}/admin/refresh-all`, {
    method: 'POST',
    headers: {
      authorization: 'Bearer batch-secret',
      'content-type': 'application/json',
    },
    body: JSON.stringify({ force: true }),
  });
  assert.equal(forcedBody.status, 200);
  const forcedBodySummary = (await forcedBody.json()) as {
    forced: boolean;
    refreshed: number;
    skipped: number;
  };
  assert.equal(forcedBodySummary.forced, true);
  assert.equal(forcedBodySummary.refreshed, 2);
  assert.equal(forcedBodySummary.skipped, 0);
  assert.equal(requests.length, 2);
});

test('POST /admin/refresh-all queues force=true behind an active non-forced sweep and coalesces concurrent forced requests', async () => {
  const store = new BridgeStore(':memory:');
  try {
    const freshRef = matchSource('https://example.org/fresh.ics');
    const dueRef = matchSource('https://example.org/due.ics');
    store.ensureSource(freshRef, START);
    store.ensureSource(dueRef, START);
    store.updateSource(freshRef.platform, freshRef.sourceId, {
      listingCheckedAt: new Date(Date.parse(START) - 60_000).toISOString(),
      updatedAt: START,
    });
    store.updateSource(dueRef.platform, dueRef.sourceId, {
      listingCheckedAt: new Date(Date.parse(START) - 20 * 60_000).toISOString(),
      updatedAt: START,
    });

    const requested: string[] = [];
    let releaseFirstSweep: (() => void) | null = null;
    let blockFirstDueFetch = true;
    let activeFetches = 0;
    let maxActiveFetches = 0;

    const app = createApp({
      store,
      publicBaseUrl: BASE,
      now: () => new Date(START),
      apiKeys: ['batch-secret'],
      refreshConcurrency: 1,
      fetchPage: async (url) => {
        requested.push(url);
        activeFetches += 1;
        maxActiveFetches = Math.max(maxActiveFetches, activeFetches);
        try {
          if (blockFirstDueFetch && url === 'https://example.org/due.ics') {
            blockFirstDueFetch = false;
            await new Promise<void>((resolve) => {
              releaseFirstSweep = resolve;
            });
          }
          return {
            html: [
              'BEGIN:VCALENDAR',
              'VERSION:2.0',
              'PRODID:-//Test//Coalesce//EN',
              `X-WR-CALNAME:${url}`,
              'BEGIN:VEVENT',
              `UID:${url}`,
              'DTSTAMP:20261103T120000Z',
              'DTSTART:20261216T100000Z',
              'DTEND:20261216T120000Z',
              'SUMMARY:Coalesce Event',
              'LOCATION:Hall B, Davao City, PH',
              'ORGANIZER;CN=Community:mailto:org@example.org',
              `URL:${url.replace('.ics', '')}`,
              'END:VEVENT',
              'END:VCALENDAR',
            ].join('\r\n'),
            finalUrl: url,
            contentType: 'text/calendar',
          };
        } finally {
          activeFetches -= 1;
        }
      },
    });

    // Start a non-forced sweep that blocks mid-flight.
    const nonForcedPromise = app.request(`${BASE}/admin/refresh-all`, {
      method: 'POST',
      headers: { authorization: 'Bearer batch-secret' },
    });
    // Wait a tick so the first fetch is in flight.
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(requested, ['https://example.org/due.ics']);

    // Queue two concurrent force=true requests behind the active non-forced sweep.
    const forcedPromise1 = app.request(`${BASE}/admin/refresh-all?force=true`, {
      method: 'POST',
      headers: { authorization: 'Bearer batch-secret' },
    });
    const forcedPromise2 = app.request(`${BASE}/admin/refresh-all`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer batch-secret',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ force: true }),
    });

    releaseFirstSweep?.();
    const [nonForcedRes, forcedRes1, forcedRes2] = await Promise.all([
      nonForcedPromise,
      forcedPromise1,
      forcedPromise2,
    ]);

    assert.equal(nonForcedRes.status, 200);
    assert.equal(forcedRes1.status, 200);
    assert.equal(forcedRes2.status, 200);

    const nonForcedSummary = (await nonForcedRes.json()) as {
      forced: boolean;
      refreshed: number;
      skipped: number;
    };
    const forcedSummary1 = (await forcedRes1.json()) as {
      forced: boolean;
      refreshed: number;
      skipped: number;
    };
    const forcedSummary2 = (await forcedRes2.json()) as {
      forced: boolean;
      refreshed: number;
      skipped: number;
    };

    assert.equal(nonForcedSummary.forced, false);
    assert.equal(nonForcedSummary.refreshed, 1);
    assert.equal(nonForcedSummary.skipped, 1);
    assert.equal(forcedSummary1.forced, true);
    assert.equal(forcedSummary1.refreshed, 2);
    assert.equal(forcedSummary1.skipped, 0);
    assert.equal(forcedSummary2.forced, true);
    assert.equal(forcedSummary2.refreshed, 2);
    assert.equal(forcedSummary2.skipped, 0);
    assert.equal(maxActiveFetches, 1);
    // 1 due fetch from non-forced sweep + 2 fetches from the single coalesced forced sweep.
    assert.equal(requested.length, 3);
  } finally {
    store.close();
  }
});
