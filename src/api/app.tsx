import { MEDIA_TYPE } from '@openajang/core';
import { getConnInfo } from '@hono/node-server/conninfo';
import { Hono, type Context } from 'hono';
import { cors } from 'hono/cors';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { buildArchiveFeed } from '../archive.js';
import { buildFeed, eventJsonFor, type BuildFeedResult, type BuildFeedDeps } from '../build.js';
import { MemoryCache } from '../cache.js';
import { matchSource, platformFromString } from '../discover/index.js';
import type { DiscoverFetch, Discoverer } from '../discover/types.js';
import { asBridgeError, BridgeError } from '../errors.js';
import { listPublicFeeds, renderFeedsOpml, summarizeFeedResult } from '../feeds-api.js';
import { OPML_FILENAME, SERVICE_NAME, SERVICE_VERSION } from '../identity.js';
import type { MemoryCacheOptions } from '../cache.js';
import {
  RESOLVE_CACHE_TTL_MS,
  resolveSingleEvent,
  type ResolveApiResponse,
} from '../resolve-api.js';
import type { RetentionPolicy } from '../retention.js';
import { refreshStoredSources, type RefreshAllSummary } from '../scheduler.js';
import type { BridgeStore } from '../store.js';
import { BridgePage } from '../ui.js';
import { isAuthorized } from './auth.js';
import { OPENAPI_DOCUMENT } from './openapi.js';
import { normalizeBaseUrl } from '../util.js';
import type { ConversionResult } from '../resolver/types.js';

export interface BridgeAppOptions {
  store: BridgeStore;
  publicBaseUrl?: string;
  now?: () => Date;
  discoverers?: readonly Discoverer[];
  fetchPage?: DiscoverFetch;
  resolve?: (url: string) => Promise<ConversionResult>;
  cache?: MemoryCache<BuildFeedResult>;
  resolveCache?: MemoryCache<ResolveApiResponse>;
  cacheOptions?: MemoryCacheOptions;
  apiKeys?: readonly string[];
  rateLimitMaxRequests?: number;
  rateLimitWindowMs?: number;
  /** Honor X-Forwarded-For (rightmost entry) and X-Forwarded-Host/Proto behind a trusted proxy. */
  trustProxy?: boolean;
  /** Bounded per-source retention policy overrides. */
  retention?: Partial<RetentionPolicy>;
  /** Concurrency limit for POST /admin/refresh-all (clamped to 1..8, default 2). */
  refreshConcurrency?: number;
}

const SLUG_RE = /^[A-Za-z0-9_-]{1,120}$/;
const ARCHIVE_FILE_RE = /^([1-9]\d*)\.atom$/;

function parseFreshQueryParam(
  raw: string | undefined,
): { ok: true; value: boolean } | { ok: false } {
  if (raw === undefined) return { ok: true, value: false };
  if (raw === 'true') return { ok: true, value: true };
  if (raw === 'false') return { ok: true, value: false };
  return { ok: false };
}

function errorBody(code: string, message: string) {
  return { error: { code, message } };
}

function errorJson(
  c: Context,
  code: string,
  message: string,
  status: ContentfulStatusCode,
): Response {
  return c.json(errorBody(code, message), status);
}

function feedPathSourceUrl(rawUrl: string): string | null {
  let requestUrl: URL;
  try {
    requestUrl = new URL(rawUrl);
  } catch {
    return null;
  }
  const prefix = '/feed/';
  if (!requestUrl.pathname.startsWith(prefix)) return null;
  const raw = requestUrl.pathname.slice(prefix.length);
  if (!raw) return null;
  if (/^https?:\/\//i.test(raw)) return raw + requestUrl.search;
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return null;
  }
  if (!/^https?:\/\//i.test(decoded)) return null;
  return decoded + requestUrl.search;
}

function getPublicOrigin(c: Context, trustProxy: boolean): string {
  const url = new URL(c.req.raw.url);
  if (!trustProxy) return url.origin;
  const rawProto = c.req.header('x-forwarded-proto')?.split(',').at(-1)?.trim().toLowerCase();
  const proto = rawProto === 'https' || rawProto === 'http' ? `${rawProto}:` : url.protocol;
  const rawHost = c.req.header('x-forwarded-host')?.split(',').at(-1)?.trim();
  const host = rawHost || c.req.header('host')?.trim() || url.host;
  return `${proto}//${host}`;
}

function getClientIp(c: Context, trustProxy: boolean): string {
  if (trustProxy) {
    const forwarded = c.req.header('x-forwarded-for');
    if (forwarded) {
      const entries = forwarded
        .split(',')
        .map((entry) => entry.trim())
        .filter(Boolean);
      const rightmost = entries.at(-1);
      if (rightmost) return rightmost;
    }
    const realIp = c.req.header('x-real-ip')?.trim();
    if (realIp) return realIp;
  }
  try {
    const info = getConnInfo(c);
    if (info.remote.address) return info.remote.address;
  } catch {
    // app.request tests have no Node connection info.
  }
  return 'local';
}

function createSlidingWindowRateLimiter(maxRequests: number, windowMs: number, now: () => Date) {
  const buckets = new Map<string, number[]>();
  return function check(ip: string): { allowed: boolean; retryAfterSec: number } {
    const current = now().getTime();
    const cutoff = current - windowMs;
    const timestamps = (buckets.get(ip) ?? []).filter((timestamp) => timestamp > cutoff);
    if (timestamps.length >= maxRequests) {
      const oldest = timestamps[0] ?? current;
      const retryAfterSec = Math.max(1, Math.ceil((oldest + windowMs - current) / 1000));
      buckets.set(ip, timestamps);
      return { allowed: false, retryAfterSec };
    }
    timestamps.push(current);
    buckets.set(ip, timestamps);
    if (buckets.size > 1000) {
      for (const [key, list] of buckets.entries()) {
        if (list.every((timestamp) => timestamp <= cutoff)) buckets.delete(key);
      }
    }
    return { allowed: true, retryAfterSec: 0 };
  };
}

function normalizedEtag(value: string): string {
  return value.trim().replace(/^W\//, '');
}

function isNotModified(c: Context, etag: string, lastModified: string): boolean {
  const ifNoneMatch = c.req.header('if-none-match');
  if (ifNoneMatch !== undefined) {
    const tokens = ifNoneMatch.split(',').map((token) => token.trim());
    const target = normalizedEtag(etag);
    return tokens.some((token) => token === '*' || normalizedEtag(token) === target);
  }
  const ifModifiedSince = c.req.header('if-modified-since');
  if (ifModifiedSince) {
    const since = Date.parse(ifModifiedSince);
    const modified = Date.parse(lastModified);
    if (Number.isFinite(since) && Number.isFinite(modified)) {
      return modified <= since;
    }
  }
  return false;
}

function validatorsHeaders(etag: string, lastModified: string): Record<string, string> {
  return {
    ETag: etag,
    'Last-Modified': lastModified,
    'Cache-Control': 'public, max-age=300',
  };
}

function rateLimitResponse(
  c: Context,
  retryAfterSec: number,
  asHtml = false,
  inputUrl?: string,
): Response | Promise<Response> {
  c.header('Retry-After', String(retryAfterSec));
  if (asHtml) {
    return c.html(
      <BridgePage
        inputUrl={inputUrl}
        error={`Too many requests. Try again in ${retryAfterSec} second${retryAfterSec === 1 ? '' : 's'}.`}
      />,
      429,
    );
  }
  return errorJson(c, 'ERR_RATE_LIMITED', 'Too many requests. Try again later.', 429);
}

export function createApp(options: BridgeAppOptions) {
  const now = options.now ?? (() => new Date());
  const store = options.store;
  const discoverers = options.discoverers;
  const cache =
    options.cache ??
    new MemoryCache<BuildFeedResult>({
      ttlMs: 60_000,
      now,
      ...(options.cacheOptions ?? {}),
    });
  const resolveCache =
    options.resolveCache ??
    new MemoryCache<ResolveApiResponse>({
      ttlMs: RESOLVE_CACHE_TTL_MS,
      now,
      ...(options.cacheOptions?.maxEntries !== undefined
        ? { maxEntries: options.cacheOptions.maxEntries }
        : {}),
    });
  const fixedBaseUrl = options.publicBaseUrl ? normalizeBaseUrl(options.publicBaseUrl) : null;
  const apiKeys = options.apiKeys?.filter((key) => key !== '') ?? [];
  const trustProxy = options.trustProxy === true;
  const rateLimitMax = options.rateLimitMaxRequests ?? 120;
  const rateLimitWindow = options.rateLimitWindowMs ?? 60_000;
  const checkRateLimit = createSlidingWindowRateLimiter(rateLimitMax, rateLimitWindow, now);
  const app = new Hono();
  const publicCors = cors({
    origin: '*',
    allowMethods: ['GET', 'HEAD', 'POST', 'OPTIONS'],
    allowHeaders: ['Content-Type', 'Accept'],
    maxAge: 86_400,
  });
  for (const path of [
    '/api',
    '/api/*',
    '/feed',
    '/feed/*',
    '/feeds/*',
    '/feeds.opml',
    '/events/*',
    '/healthz',
  ]) {
    app.use(path, publicCors);
  }

  const baseFor = (c: Context): string =>
    fixedBaseUrl ?? normalizeBaseUrl(getPublicOrigin(c, trustProxy));

  const depsFor = (c: Context, force: boolean): BuildFeedDeps => ({
    store,
    publicBaseUrl: baseFor(c),
    now,
    ...(discoverers ? { discoverers } : {}),
    ...(options.fetchPage ? { fetchPage: options.fetchPage } : {}),
    ...(options.resolve ? { resolve: options.resolve } : {}),
    ...(options.retention ? { retention: options.retention } : {}),
    cache,
    force,
  });

  let activeRefreshAll: { force: boolean; promise: Promise<RefreshAllSummary> } | null = null;
  let pendingForcedRefreshAll: Promise<RefreshAllSummary> | null = null;

  const startRefreshAllSweep = (baseUrl: string, force: boolean): Promise<RefreshAllSummary> => {
    const run = refreshStoredSources({
      store,
      publicBaseUrl: baseUrl,
      now,
      ...(discoverers ? { discoverers } : {}),
      ...(options.fetchPage ? { fetchPage: options.fetchPage } : {}),
      ...(options.resolve ? { resolve: options.resolve } : {}),
      cache,
      ...(options.retention ? { retention: options.retention } : {}),
      ...(options.refreshConcurrency !== undefined
        ? { concurrency: options.refreshConcurrency }
        : {}),
      force,
    });
    const entry = { force, promise: run };
    activeRefreshAll = entry;
    const clearActive = () => {
      if (activeRefreshAll === entry) {
        activeRefreshAll = null;
      }
    };
    run.then(clearActive, clearActive);
    return run;
  };

  const enforceRate = (
    c: Context,
  ): { allowed: true } | { allowed: false; retryAfterSec: number } => {
    return checkRateLimit(getClientIp(c, trustProxy));
  };

  app.get('/healthz', (c) => c.json({ status: 'ok' }));

  const respondWithFeedJson = async (c: Context, sourceUrl: unknown): Promise<Response> => {
    const rate = enforceRate(c);
    if (!rate.allowed) return rateLimitResponse(c, rate.retryAfterSec);
    try {
      const result = await buildFeed(sourceUrl, depsFor(c, false));
      return c.json(summarizeFeedResult(result));
    } catch (error) {
      const bridgeError = asBridgeError(error, 'ERR_DISCOVERY_FAILED', 502);
      return errorJson(
        c,
        bridgeError.code,
        bridgeError.message,
        bridgeError.status as ContentfulStatusCode,
      );
    }
  };

  const respondWithResolveJson = async (
    c: Context,
    rawUrl: unknown,
    fresh: boolean,
  ): Promise<Response> => {
    const rate = enforceRate(c);
    if (!rate.allowed) return rateLimitResponse(c, rate.retryAfterSec);
    try {
      const result = await resolveSingleEvent(rawUrl, {
        store,
        publicBaseUrl: baseFor(c),
        now,
        cache: resolveCache,
        fresh,
        ...(options.fetchPage ? { fetchPage: options.fetchPage } : {}),
        ...(options.resolve ? { resolve: options.resolve } : {}),
      });
      const status: ContentfulStatusCode = result.outcome === 'failed' ? 422 : 200;
      return c.json(result, status);
    } catch (error) {
      const bridgeError = asBridgeError(error, 'ERR_DISCOVERY_FAILED', 502);
      return errorJson(
        c,
        bridgeError.code,
        bridgeError.message,
        bridgeError.status as ContentfulStatusCode,
      );
    }
  };

  app.get('/api', (c) =>
    c.json({
      name: SERVICE_NAME,
      version: SERVICE_VERSION,
      openapi: '/api/openapi.json',
      endpoints: {
        feeds: '/api/feeds',
        resolve: '/api/resolve',
        opml: '/feeds.opml',
        feedRedirect: '/feed?source=<url>',
        health: '/healthz',
      },
    }),
  );

  app.get('/api/resolve', async (c) => {
    const url = c.req.query('url');
    const parsedFresh = parseFreshQueryParam(c.req.query('fresh'));
    if (!parsedFresh.ok) {
      return errorJson(
        c,
        'ERR_INVALID_REQUEST',
        'Optional "fresh" query parameter must be "true" or "false".',
        400,
      );
    }
    return respondWithResolveJson(c, url, parsedFresh.value);
  });

  app.post('/api/resolve', async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return errorJson(c, 'ERR_INVALID_REQUEST', 'Request body must be JSON.', 400);
    }
    const record = body && typeof body === 'object' ? (body as Record<string, unknown>) : null;
    const url = record?.url;
    if (typeof url !== 'string' || url.trim() === '') {
      return errorJson(c, 'ERR_INVALID_REQUEST', 'A "url" string is required.', 400);
    }
    const fresh = record?.fresh;
    if (fresh !== undefined && typeof fresh !== 'boolean') {
      return errorJson(c, 'ERR_INVALID_REQUEST', 'Optional "fresh" must be a boolean.', 400);
    }
    return respondWithResolveJson(c, url, fresh === true);
  });

  app.get('/api/openapi.json', (c) => {
    c.header('Cache-Control', 'public, max-age=300');
    return c.json(OPENAPI_DOCUMENT);
  });

  app.get('/api/feeds', async (c) => {
    const source = c.req.query('source');
    if (source === undefined) {
      const feeds = listPublicFeeds(store, baseFor(c));
      return c.json({ feeds, count: feeds.length });
    }
    return respondWithFeedJson(c, source);
  });

  app.post('/api/feeds', async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return errorJson(c, 'ERR_INVALID_REQUEST', 'Request body must be JSON.', 400);
    }
    const sourceUrl =
      body && typeof body === 'object' ? (body as Record<string, unknown>).sourceUrl : undefined;
    if (typeof sourceUrl !== 'string' || sourceUrl.trim() === '') {
      return errorJson(c, 'ERR_INVALID_REQUEST', 'A "sourceUrl" string is required.', 400);
    }
    return respondWithFeedJson(c, sourceUrl);
  });

  app.get('/api/feeds/:platform/:sourceId', async (c) => {
    const platform = platformFromString(c.req.param('platform'));
    const sourceId = c.req.param('sourceId');
    if (!platform || !SLUG_RE.test(sourceId)) {
      return errorJson(c, 'ERR_NOT_FOUND', 'Feed not found.', 404);
    }
    const source = store.getSource(platform, sourceId);
    if (!source) return errorJson(c, 'ERR_NOT_FOUND', 'Feed not found.', 404);
    return respondWithFeedJson(c, source.sourceUrl);
  });

  app.get('/feeds.opml', (c) => {
    const feeds = listPublicFeeds(store, baseFor(c));
    const xml = renderFeedsOpml(feeds);
    return c.body(xml, 200, {
      'Content-Type': 'text/x-opml; charset=utf-8',
      'Content-Disposition': `attachment; filename="${OPML_FILENAME}"`,
      'Cache-Control': 'public, max-age=60',
    });
  });

  if (apiKeys.length > 0) {
    app.use('/admin/*', async (c, next) => {
      if (!isAuthorized(c.req.header('Authorization'), apiKeys)) {
        c.header('WWW-Authenticate', 'Bearer');
        return errorJson(c, 'ERR_UNAUTHORIZED', 'A valid bearer API key is required.', 401);
      }
      await next();
    });
  }

  app.get('/', async (c) => {
    const inputUrl = c.req.query('url') ?? '';
    if (!inputUrl.trim()) {
      return c.html(<BridgePage />);
    }
    const rate = enforceRate(c);
    if (!rate.allowed) return rateLimitResponse(c, rate.retryAfterSec, true, inputUrl);
    try {
      const result = await buildFeed(inputUrl, depsFor(c, false));
      return c.html(<BridgePage inputUrl={inputUrl} result={result} />);
    } catch (error) {
      const bridgeError = asBridgeError(error, 'ERR_INTERNAL', 500);
      return c.html(
        <BridgePage inputUrl={inputUrl} error={bridgeError.message} />,
        bridgeError.status as ContentfulStatusCode,
      );
    }
  });

  app.get('/feed', (c) => {
    const rate = enforceRate(c);
    if (!rate.allowed) return rateLimitResponse(c, rate.retryAfterSec);
    try {
      const ref = matchSource(c.req.query('source'), discoverers);
      store.ensureSource(ref, now().toISOString());
      const location = `${baseFor(c)}/feeds/${ref.platform}/${ref.sourceId}.atom`;
      return c.redirect(location, 301);
    } catch (error) {
      const bridgeError = asBridgeError(error, 'ERR_INVALID_REQUEST', 400);
      return errorJson(
        c,
        bridgeError.code,
        bridgeError.message,
        bridgeError.status as ContentfulStatusCode,
      );
    }
  });

  app.on(['GET', 'HEAD'], '/feeds/:platform/:sourceId/archive/:file', (c) => {
    const platform = platformFromString(c.req.param('platform'));
    const sourceId = c.req.param('sourceId');
    const file = c.req.param('file');
    const match = ARCHIVE_FILE_RE.exec(file);
    const seq = match ? Number(match[1]) : Number.NaN;
    if (!platform || !SLUG_RE.test(sourceId) || !Number.isSafeInteger(seq) || seq < 1) {
      return errorJson(c, 'ERR_NOT_FOUND', 'Archive feed not found.', 404);
    }
    const rate = enforceRate(c);
    if (!rate.allowed) return rateLimitResponse(c, rate.retryAfterSec);
    const archive = buildArchiveFeed(store, platform, sourceId, seq, baseFor(c), options.retention);
    if (archive.kind === 'not_found') {
      return errorJson(c, 'ERR_NOT_FOUND', 'Archive feed not found.', 404);
    }
    if (isNotModified(c, archive.etag, archive.lastModified)) {
      return c.body(null, 304, validatorsHeaders(archive.etag, archive.lastModified));
    }
    const headers = {
      'Content-Type': 'application/atom+xml; charset=utf-8',
      ...validatorsHeaders(archive.etag, archive.lastModified),
    };
    if (c.req.method === 'HEAD') return c.body(null, 200, headers);
    return c.body(archive.xml, 200, headers);
  });

  app.on(['GET', 'HEAD'], '/feeds/:platform/:file', async (c) => {
    const platform = platformFromString(c.req.param('platform'));
    const file = c.req.param('file');
    if (!platform || !file.endsWith('.atom')) {
      return errorJson(c, 'ERR_NOT_FOUND', 'Feed not found.', 404);
    }
    const sourceId = file.slice(0, -'.atom'.length);
    if (!SLUG_RE.test(sourceId)) return errorJson(c, 'ERR_NOT_FOUND', 'Feed not found.', 404);
    const rate = enforceRate(c);
    if (!rate.allowed) return rateLimitResponse(c, rate.retryAfterSec);
    const source = store.getSource(platform, sourceId);
    if (!source) return errorJson(c, 'ERR_NOT_FOUND', 'Feed not found.', 404);

    let result: BuildFeedResult;
    try {
      result = await buildFeed(source.sourceUrl, depsFor(c, false));
    } catch (error) {
      const bridgeError = asBridgeError(error, 'ERR_DISCOVERY_FAILED', 502);
      return errorJson(
        c,
        bridgeError.code,
        bridgeError.message,
        bridgeError.status as ContentfulStatusCode,
      );
    }
    if (result.kind === 'external-feed') {
      return c.redirect(result.feedUrl, 302);
    }
    if (isNotModified(c, result.etag, result.lastModified)) {
      return c.body(null, 304, validatorsHeaders(result.etag, result.lastModified));
    }
    const headers = {
      'Content-Type': 'application/atom+xml; charset=utf-8',
      ...validatorsHeaders(result.etag, result.lastModified),
    };
    if (c.req.method === 'HEAD') return c.body(null, 200, headers);
    return c.body(result.xml, 200, headers);
  });

  app.on(['GET', 'HEAD'], '/events/:platform/:file', (c) => {
    const platform = platformFromString(c.req.param('platform'));
    const file = c.req.param('file');
    if (!platform || !file.endsWith('.json')) {
      return errorJson(c, 'ERR_NOT_FOUND', 'Event document not found.', 404);
    }
    const key = file.slice(0, -'.json'.length);
    if (!SLUG_RE.test(key)) return errorJson(c, 'ERR_NOT_FOUND', 'Event document not found.', 404);
    const rate = enforceRate(c);
    if (!rate.allowed) return rateLimitResponse(c, rate.retryAfterSec);
    const event = eventJsonFor(store, platform, key);
    if (event.kind === 'not_found') {
      return errorJson(c, 'ERR_NOT_FOUND', 'Event document not found.', 404);
    }
    if (event.kind === 'gone') {
      if (c.req.method === 'HEAD') return c.body(null, 410);
      return errorJson(
        c,
        'ERR_EVENT_GONE',
        'This event document has been retired and superseded by a newer identity.',
        410,
      );
    }
    if (isNotModified(c, event.etag, event.lastModified)) {
      return c.body(null, 304, validatorsHeaders(event.etag, event.lastModified));
    }
    const headers = {
      'Content-Type': `${MEDIA_TYPE}; charset=utf-8`,
      ...validatorsHeaders(event.etag, event.lastModified),
    };
    if (c.req.method === 'HEAD') return c.body(null, 200, headers);
    return c.body(event.documentJson, 200, headers);
  });

  app.get('/admin/sources', (c) => {
    return c.json({
      sources: store.listSources().map((source) => ({
        platform: source.platform,
        sourceId: source.sourceId,
        sourceUrl: source.sourceUrl,
        title: source.title,
        htmlUrl: source.htmlUrl,
        listingCheckedAt: source.listingCheckedAt,
        feedUpdatedAt: source.feedUpdatedAt,
        externalFeedUrl: source.externalFeedUrl,
        lastError: source.lastError,
        eventCount: store.getEventsForSource(source.platform, source.sourceId).length,
        archiveCount: store.listArchivesForSource(source.platform, source.sourceId).length,
      })),
    });
  });

  app.post('/admin/refresh', async (c) => {
    let source: unknown = c.req.query('source') ?? c.req.query('url');
    if (typeof source !== 'string' || source.trim() === '') {
      let body: unknown;
      try {
        body = await c.req.json();
      } catch {
        return errorJson(
          c,
          'ERR_INVALID_REQUEST',
          'Provide a "source" URL in the query string or a JSON body.',
          400,
        );
      }
      if (body && typeof body === 'object') {
        const record = body as Record<string, unknown>;
        source = record.sourceUrl ?? record.source ?? record.url;
      }
    }
    if (typeof source !== 'string' || source.trim() === '') {
      return errorJson(c, 'ERR_INVALID_REQUEST', 'A "source" URL string is required.', 400);
    }
    try {
      const result = await buildFeed(source, depsFor(c, true));
      return c.json(summarizeFeedResult(result));
    } catch (error) {
      const bridgeError = asBridgeError(error, 'ERR_DISCOVERY_FAILED', 502);
      return errorJson(
        c,
        bridgeError.code,
        bridgeError.message,
        bridgeError.status as ContentfulStatusCode,
      );
    }
  });

  app.post('/admin/refresh-all', async (c) => {
    const rawQueryForce = c.req.query('force');
    let queryForce: boolean | undefined;
    if (rawQueryForce !== undefined) {
      const parsed = parseFreshQueryParam(rawQueryForce);
      if (!parsed.ok) {
        return errorJson(
          c,
          'ERR_INVALID_REQUEST',
          'Optional "force" query parameter must be "true" or "false".',
          400,
        );
      }
      queryForce = parsed.value;
    }

    let bodyForce: boolean | undefined;
    const rawBody = await c.req.text();
    if (rawBody.trim() !== '') {
      let body: unknown;
      try {
        body = JSON.parse(rawBody);
      } catch {
        return errorJson(c, 'ERR_INVALID_REQUEST', 'Request body must be JSON.', 400);
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return errorJson(c, 'ERR_INVALID_REQUEST', 'Request body must be a JSON object.', 400);
      }
      const record = body as Record<string, unknown>;
      if (record.force !== undefined && typeof record.force !== 'boolean') {
        return errorJson(c, 'ERR_INVALID_REQUEST', 'Optional "force" must be a boolean.', 400);
      }
      bodyForce = record.force;
    }

    const force = bodyForce ?? queryForce ?? false;
    let run: Promise<RefreshAllSummary>;
    if (activeRefreshAll) {
      if (!force || activeRefreshAll.force) {
        run = activeRefreshAll.promise;
      } else {
        if (!pendingForcedRefreshAll) {
          const waitFor = activeRefreshAll.promise;
          const queued = waitFor
            .then(
              () => undefined,
              () => undefined,
            )
            .then(() => {
              if (pendingForcedRefreshAll === queued) {
                pendingForcedRefreshAll = null;
              }
              return startRefreshAllSweep(baseFor(c), true);
            });
          pendingForcedRefreshAll = queued;
        }
        run = pendingForcedRefreshAll;
      }
    } else {
      run = startRefreshAllSweep(baseFor(c), force);
    }
    try {
      const summary = await run;
      return c.json(summary);
    } catch (error) {
      const bridgeError = asBridgeError(error, 'ERR_DISCOVERY_FAILED', 502);
      return errorJson(
        c,
        bridgeError.code,
        bridgeError.message,
        bridgeError.status as ContentfulStatusCode,
      );
    }
  });

  app.get('/feed/*', (c) => {
    const target = feedPathSourceUrl(c.req.url);
    if (!target) return c.notFound();
    const rate = enforceRate(c);
    if (!rate.allowed) return rateLimitResponse(c, rate.retryAfterSec);
    try {
      const ref = matchSource(target, discoverers);
      store.ensureSource(ref, now().toISOString());
      const location = `${baseFor(c)}/feeds/${ref.platform}/${ref.sourceId}.atom`;
      return c.redirect(location, 301);
    } catch (error) {
      const bridgeError = asBridgeError(error, 'ERR_INVALID_REQUEST', 400);
      return errorJson(
        c,
        bridgeError.code,
        bridgeError.message,
        bridgeError.status as ContentfulStatusCode,
      );
    }
  });

  app.notFound((c) => errorJson(c, 'ERR_NOT_FOUND', 'Not found.', 404));
  app.onError((error, c) => {
    if (error instanceof BridgeError) {
      return errorJson(c, error.code, error.message, error.status as ContentfulStatusCode);
    }
    return errorJson(c, 'ERR_INTERNAL', 'Internal server error.', 500);
  });

  return app;
}
